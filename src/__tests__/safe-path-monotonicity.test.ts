/**
 * ED-SVGER-2026-03 PR-G2B — geometry-equivalence correctness (monotonic
 * coalescing).
 *
 * Minimal counterexample: `M0 0H10H5` reaches x=10 and returns to x=5. The
 * pre-fix optimizer rewrote it to `M0 0H5` and the pre-fix equivalence gate
 * *accepted* that rewrite — a geometry-equivalence FALSE POSITIVE produced by
 * two independent mechanisms:
 *
 *   1. `simplifySegments` pass 3 (candidate generation) dropped every element of
 *      a same-axis run except the last, ignoring direction of travel; and
 *   2. `coalesceLines` (the gate) did the same, so the validator repeated the
 *      candidate generator's unsafe assumption instead of catching it.
 *
 * Every regression below therefore exercises BOTH surfaces:
 *   - `optimizePathData` — the production optimization path; and
 *   - `pathsEquivalent` — the exported gate, fed a hand-written (invalid)
 *     candidate so candidate generation cannot mask a gate regression.
 *
 * The independent oracle (`monotoneSignature`) models ordered traversal rather
 * than the gate's coalesced-op comparison, so a shared assumption cannot make
 * both agree on a wrong answer.
 */
import { describe, it, expect } from '@jest/globals';
import {
  optimizePathData,
  pathsEquivalent,
  parsePathData,
  toAbsoluteSegments,
  formatNumber,
} from '../optimizers/safe-path-optimizer.js';
import { optimizePathsInSVG } from '../optimizers/safe-path-stage.js';

const parse = (d: string) => {
  const p = parsePathData(d);
  if (!p) throw new Error(`unparseable test path: ${d}`);
  return p;
};

/** The production gate budget at a given rounding precision (see optimizePathData). */
const gateTolerance = (precision: number): number =>
  2 * (0.5 * Math.pow(10, -precision)) + 1e-9;

/** Tight tolerances a correct gate must be sound at. */
const TIGHT = [1e-9, 1e-6, 0.001];

/**
 * Independent geometry oracle (independent of `pathsEquivalent`).
 *
 * `monotoneSignature` records the sequence the ideal optimizer must preserve:
 * the *ordered* traversal of a polyline. Consecutive duplicate points are
 * collapsed (zero-length segments draw nothing) but a reversal is always kept
 * because its vertex is an extremum of the traversal. Curves/arcs are recorded
 * as opaque break markers with their endpoints, so this oracle only judges
 * straight-run structure — which is exactly the property under test.
 */
function monotoneSignature(d: string): Array<string> {
  const segs = toAbsoluteSegments(parse(d));
  const out: string[] = [];
  let x = 0;
  let y = 0;
  let sx = 0;
  let sy = 0;
  const push = (nx: number, ny: number): void => {
    if (nx === x && ny === y) return;
    x = nx;
    y = ny;
    out.push(`${x},${y}`);
  };
  for (const s of segs) {
    const v = s.values;
    switch (s.type) {
      case 'M':
        x = v[0];
        y = v[1];
        sx = x;
        sy = y;
        out.push(`M${x},${y}`);
        break;
      case 'L':
        push(v[0], v[1]);
        break;
      case 'H':
        push(v[0], y);
        break;
      case 'V':
        push(x, v[0]);
        break;
      case 'C':
      case 'S':
        out.push(`C${v[4]},${v[5]}`);
        x = v[4];
        y = v[5];
        break;
      case 'Q':
      case 'T':
        out.push(`Q${v[2]},${v[3]}`);
        x = v[2];
        y = v[3];
        break;
      case 'A':
        out.push(`A${v[5]},${v[6]}`);
        x = v[5];
        y = v[6];
        break;
      case 'Z':
        out.push('Z');
        x = sx;
        y = sy;
        break;
    }
  }
  return out;
}

/** Does the oracle agree the two paths trace the same straight-run traversal? */
const sameTraversal = (a: string, b: string): boolean =>
  monotoneSignature(a).join('|') === monotoneSignature(b).join('|');

/** Ground truth for the reversal cases: a path must still *reach* x=10. */
function maxAbsX(d: string): number {
  let max = 0;
  for (const p of monotoneSignature(d)) {
    if (/^[MCQAZ]/.test(p)) continue;
    max = Math.max(max, Math.abs(Number(p.split(',')[0])));
  }
  return max;
}

describe('PR-G2B: monotonicity regressions — production + gate', () => {
  // The mandatory regression matrix, verbatim (ED-SVGER-2026-03).
  const mustReject = [
    'M0 0H10H5',
    'M0 0V10V5',
    'M0 0H-10H-5',
    'M0 0h10h-5',
  ];
  const mustPreserveOrCoalesceSafely = [
    // Preserve the excursion: the run reaches x=10 and comes back to 0.
    { d: 'M0 0H10H0', expected: ['M0 0H10H0', 'M0 0H10H0Z'] },
    // Safe ascending coalescing: intermediate vertices are not extrema.
    { d: 'M0 0H5H10', expected: ['M0 0H10'] },
    { d: 'M0 0H-5H-10', expected: ['M0 0H-10'] },
  ];

  describe('required matrix — production path (optimizePathData)', () => {
    it.each(mustReject)('never collapses the reversal %s', d => {
      for (const precision of [0, 1, 2, 3]) {
        const res = optimizePathData(d, { precision });
        // Whatever it emits must still visit the far end of the run.
        expect(maxAbsX(res.data)).toBe(maxAbsX(d));
        expect(sameTraversal(d, res.data)).toBe(true);
      }
      // The exact invalid replacement from the defect report is never produced.
      const collapsed = d.replace(/10/, '5');
      expect(optimizePathData(d).data).not.toBe(collapsed);
    });

    it.each(mustPreserveOrCoalesceSafely)(
      'keeps $d geometrically exact',
      ({ d, expected }) => {
        const res = optimizePathData(d, { precision: 2 });
        expect(expected).toContain(res.data);
        expect(maxAbsX(res.data)).toBe(maxAbsX(d));
        expect(sameTraversal(d, res.data)).toBe(true);
      }
    );

    it('covers L/l spellings of the reversal', () => {
      for (const d of [
        'M0 0L10 0L5 0',
        'M0 0l10 0l-5 0',
        'M0 0L10 0l-5 0',
        'M0 0l10 0L5 0',
        'M0 0L1 0L2 0L3 0L2 0',
      ]) {
        const res = optimizePathData(d, { precision: 2 });
        expect(maxAbsX(res.data)).toBe(maxAbsX(d));
        expect(sameTraversal(d, res.data)).toBe(true);
      }
    });

    it('covers multiple parameter groups and mixed commands', () => {
      // `M0 0 H10 5` is one H with two groups (x=10 then x=5).
      for (const d of [
        'M0 0H10 5',
        'M0 0H10 20 5',
        'M0 0H10V0H5',
        'M0 0 V10 5',
        'M0 0h10-5',
      ]) {
        const res = optimizePathData(d, { precision: 2 });
        expect(maxAbsX(res.data)).toBe(maxAbsX(d));
        expect(sameTraversal(d, res.data)).toBe(true);
      }
    });

    it('preserves reversals that follow curves and arcs', () => {
      for (const d of [
        'M0 0Q5 10 10 0H5',
        'M0 0C3 2 7 2 10 0H5',
        'M0 0A5 5 0 0 1 10 0H5',
        'M0 0A5 5 0 0 1 10 0H15H5',
      ]) {
        const res = optimizePathData(d, { precision: 2 });
        expect(maxAbsX(res.data)).toBe(maxAbsX(d));
        expect(sameTraversal(d, res.data)).toBe(true);
      }
    });

    it('preserves reversals across multiple subpaths', () => {
      const d = 'M0 0H10H5M20 20H30H25';
      const res = optimizePathData(d, { precision: 2 });
      expect(sameTraversal(d, res.data)).toBe(true);
    });

    it('preserves reversals after Z/z (pen restored to subpath origin)', () => {
      for (const d of [
        'M0 0H10H5Z',
        'M0 0H10H5zM20 20H30H25z',
        'M0 0H10V10H0Z M0 0H10H5',
        'M5 5H15H10Z H20H15',
      ]) {
        const res = optimizePathData(d, { precision: 2 });
        expect(maxAbsX(res.data)).toBe(maxAbsX(d));
        expect(sameTraversal(d, res.data)).toBe(true);
      }
    });
  });

  describe('required matrix — exported gate (pathsEquivalent)', () => {
    it.each(mustReject)('rejects 10→5 for %s with a hand-built candidate', d => {
      const candidate = d.replace(/10/, '5');
      for (const tol of TIGHT) {
        expect(pathsEquivalent(parse(d), parse(candidate), tol)).toBe(false);
      }
    });

    it('rejects the equivalent-collapse for every listed safe case', () => {
      // Reversals/overshoots are rejected even when the final endpoint agrees.
      const pairs: Array<[string, string]> = [
        ['M0 0H10H5', 'M0 0H5'],
        ['M0 0V10V5', 'M0 0V5'],
        ['M0 0H-10H-5', 'M0 0H-5'],
        ['M0 0h10h-5', 'M0 0H5'],
        ['M0 0H10H0', 'M0 0H0'],
        ['M0 0V10V0', 'M0 0V0'],
        ['M0 0H10H5Z', 'M0 0H5Z'],
        ['M0 0L5 0L10 0L5 0', 'M0 0L10 0L5 0'],
        ['M0 0H10M5 0H15', 'M0 0H10M5 0H15'.replace('H10M', 'M').replace('H15', 'H10')],
      ];
      for (const [a, b] of pairs) {
        for (const tol of TIGHT) {
          expect(pathsEquivalent(parse(a), parse(b), tol)).toBe(false);
        }
      }
    });

    it('still accepts representation-only and safe-monotone rewrites', () => {
      const equivalentPairs: Array<[string, string]> = [
        ['M0 0H10', 'M0 0L10 0'],
        ['M0 0L5 0L10 0', 'M0 0L10 0'],
        ['M0 0H5H10', 'M0 0H10'],
        ['M0 0H-5H-10', 'M0 0H-10'],
        ['M0 0h10', 'M0 0H10'],
        ['M0 0H10V10L0 0Z', 'M0 0H10V10Z'],
        ['M0 0H10H5', 'M0 0h10h-5'], // same reversal, different spelling
        ['M0 0l1 0l1 0', 'M0 0l2 0'], // ascending run split differently
      ];
      for (const [a, b] of equivalentPairs) {
        expect(pathsEquivalent(parse(a), parse(b), 1e-9)).toBe(true);
      }
    });

    it('does not accept a reversal through the implied-close path', () => {
      // `H5Z` in the candidate is length-4; the reference's H5 is not a closing
      // line in its own right — the reversal must not be silently skipped.
      expect(
        pathsEquivalent(parse('M0 0H10H5Z'), parse('M0 0H5Z'), 1e-9)
      ).toBe(false);
      expect(
        pathsEquivalent(parse('M10 0H20H15Z'), parse('M10 0H15Z'), 1e-9)
      ).toBe(false);
    });
  });
});

describe('PR-G2B: production stage (optimizePathsInSVG) with real documents', () => {
  const NS = 'xmlns="http://www.w3.org/2000/svg"';

  it('never rewrites a backtracking stroke across all optimization levels', () => {
    const svg =
      `<svg ${NS} viewBox="0 0 40 40">` +
      `<path fill="none" stroke="#000" stroke-width="2" d="M0 0H10H5"/>` +
      `<path fill="none" stroke="#000" stroke-width="2" d="M0 10V20V15"/>` +
      `<path fill="none" stroke="#000" stroke-width="2" d="M0 20h10h-5"/>` +
      `</svg>`;
    for (const precision of [1, 2, 3]) {
      const res = optimizePathsInSVG(svg, { precision });
      expect(res.svg).toContain('M0 0H10H5');
      expect(res.svg).toContain('M0 10V20V15');
      expect(res.svg).toContain('M0 20h10h-5');
    }
  });

  it('still optimizes monotonically-ascending runs in documents', () => {
    const svg =
      `<svg ${NS} viewBox="0 0 40 40">` +
      `<path d="M0 0 H 5 H 10 H 20"/>` +
      `</svg>`;
    const res = optimizePathsInSVG(svg, { precision: 2 });
    expect(res.changed).toBe(true);
    expect(res.svg).toContain('d="M0 0H20"');
  });
});

describe('PR-G2B: near-collinear, drift, extremes and idempotence', () => {
  it('preserves a small reversal nested inside a long ascending run', () => {
    // The reversal (10.5 → 11) must survive; only the ascending prefix may
    // coalesce. Precision rounding must not turn the 0.5-wide excursion into
    // a different shape either.
    const d = 'M0 0H10H10.5H11H20';
    const res = optimizePathData(d, { precision: 1 });
    expect(maxAbsX(res.data)).toBe(maxAbsX(d));
    expect(sameTraversal(d, res.data)).toBe(true);
    // and the gate agrees it is not equivalent to the monotone collapse
    expect(
      pathsEquivalent(parse(d), parse('M0 0H20'), gateTolerance(1))
    ).toBe(false);
  });

  it('preserves an excursion when each leg is at the rounding threshold', () => {
    for (const d of [
      'M0 0H10H10.001H0',
      'M0 0H10H10.0049H12',
      'M0 0V10V10.0049V-3',
    ]) {
      const res = optimizePathData(d, { precision: 2 });
      expect(sameTraversal(d, res.data)).toBe(true);
    }
  });

  it('rejects long runs of individually sub-tolerance back-and-forth steps', () => {
    // Each step is < 1e-6, but 3000 of them add to 0.003 of net travel and —
    // crucially — to 1500 discarded extrema. Tolerating each step would accept
    // a collapse that removes all of them.
    const steps = Array.from({ length: 3000 }, () => 'h-0.000001h0.000002');
    const d = `M0 0${steps.join('')}`;
    const candidate = 'M0 0H0.003';
    expect(pathsEquivalent(parse(d), parse(candidate), 1e-6)).toBe(false);
    expect(pathsEquivalent(parse(d), parse('M0 0'), 1e-6)).toBe(false);
  });

  it('handles zero-length segments adjacent to reversals', () => {
    for (const d of ['M0 0H0H10H5', 'M0 0H10H10H5', 'M0 0H10H5H5H0']) {
      const res = optimizePathData(d, { precision: 2 });
      expect(maxAbsX(res.data)).toBe(maxAbsX(d));
      expect(sameTraversal(d, res.data)).toBe(true);
    }
  });

  it('handles very small and very large coordinates', () => {
    const cases = [
      'M0.0001 0.0001H0.0002H0.00015',
      'M1e-7 0H2e-7H1.5e-7',
      'M1000000 0H1000010H1000005',
      'M-1000000 0H-1000010H-1000005',
    ];
    for (const d of cases) {
      const res = optimizePathData(d, { preservePrecision: true });
      expect(maxAbsX(res.data)).toBe(maxAbsX(d));
    }
  });

  it('is idempotent: re-optimizing the output is a fixed point', () => {
    const inputs = [
      'M0 0H10H5',
      'M0 0H5H10',
      'M0 0H10 H11 H20',
      'M0 0H10V0H5',
      'M0 0H10H5Z',
      'M14.5806 3.62891H22V20.2741L14.5806 3.62891Z',
      'M0 0A5 5 0 0 1 10 0H5',
    ];
    for (const d of inputs) {
      for (const precision of [1, 2]) {
        const once = optimizePathData(d, { precision });
        const twice = optimizePathData(once.data, { precision });
        expect(twice.data).toBe(once.data);
        expect(sameTraversal(d, once.data)).toBe(true);
      }
    }
  });

  it('randomized direction changes: emitted geometry always keeps every reversal', () => {
    // Deterministic LCG — no dependency on Math.random for reproducibility.
    let seed = 0x5eed;
    const rnd = (): number => {
      seed = (seed * 1103515245 + 12345) % 0x80000000;
      return seed / 0x80000000;
    };
    for (let trial = 0; trial < 150; trial++) {
      let x = 0;
      let y = 0;
      let d = 'M0 0';
      for (let i = 0; i < 12; i++) {
        const step = Math.round((rnd() * 20 - 10) * 4) / 4;
        if (rnd() < 0.5) {
          d += `H${formatNumber(x + step, 4)}`;
          x += step;
        } else {
          d += `V${formatNumber(y + step, 4)}`;
          y += step;
        }
      }
      for (const precision of [1, 2]) {
        const res = optimizePathData(d, { precision });
        expect(sameTraversal(d, res.data)).toBe(true);
      }
    }
  });
});
