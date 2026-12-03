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

/**
 * Independent point-to-segment / polyline oracle (independent of the gate).
 * Returns the maximum symmetric deviation between two polylines given as
 * ordered vertex lists, sampling only their vertices (adequate for the short
 * straight-run cases used here).
 */
function polylineDeviation(
  a: Array<[number, number]>,
  b: Array<[number, number]>
): number {
  const segDist = (
    px: number,
    py: number,
    s: [number, number],
    e: [number, number]
  ): number => {
    const dx = e[0] - s[0];
    const dy = e[1] - s[1];
    const len2 = dx * dx + dy * dy;
    if (len2 === 0) return Math.hypot(px - s[0], py - s[1]);
    let t = ((px - s[0]) * dx + (py - s[1]) * dy) / len2;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(px - (s[0] + t * dx), py - (s[1] + t * dy));
  };
  const polyDist = (
    px: number,
    py: number,
    P: Array<[number, number]>
  ): number => {
    if (P.length === 0) return Infinity;
    if (P.length === 1) return Math.hypot(px - P[0][0], py - P[0][1]);
    let best = Infinity;
    for (let i = 0; i + 1 < P.length; i++) {
      best = Math.min(best, segDist(px, py, P[i], P[i + 1]));
    }
    return best;
  };
  let m = 0;
  for (const p of a) m = Math.max(m, polyDist(p[0], p[1], b));
  for (const p of b) m = Math.max(m, polyDist(p[0], p[1], a));
  return m;
}

/** Ordered vertices of a path (straight runs only; curves treat endpoint only). */
function pathVertices(d: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let x = 0;
  let y = 0;
  let sx = 0;
  let sy = 0;
  for (const s of toAbsoluteSegments(parse(d))) {
    const v = s.values;
    switch (s.type) {
      case 'M':
        x = sx = v[0];
        y = sy = v[1];
        out.push([x, y]);
        break;
      case 'L':
        x = v[0];
        y = v[1];
        out.push([x, y]);
        break;
      case 'H':
        x = v[0];
        out.push([x, y]);
        break;
      case 'V':
        y = v[0];
        out.push([x, y]);
        break;
      case 'C':
      case 'S':
        x = v[4];
        y = v[5];
        out.push([x, y]);
        break;
      case 'Q':
      case 'T':
        x = v[2];
        y = v[3];
        out.push([x, y]);
        break;
      case 'A':
        x = v[5];
        y = v[6];
        out.push([x, y]);
        break;
      case 'Z':
        x = sx;
        y = sy;
        break;
    }
  }
  return out;
}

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

/**
 * Does the oracle agree the two paths trace the same straight-run traversal?
 *
 * Two outcomes are acceptable:
 *   1. identical signatures (no reshape, or a pure re-spelling); or
 *   2. a *monotone* reshape: `isMonotoneReshapeOf` proves every source extremum
 *      (reversal turning point) still survives and no emitted vertex leaves the
 *      source polyline.
 * A reversal removed on one side can satisfy neither (its extremum is gone).
 *
 * `tolerance` bounds how far a legitimate re-rounded vertex may drift from the
 * source; pass the gate budget (`gateTolerance(precision)`) so the oracle judges
 * *structure*, not bit-exactness. Coordinate drift from rounding is expected.
 */
const sameTraversal = (a: string, b: string, tolerance = 1e-9): boolean =>
  monotoneSignature(a).join('|') === monotoneSignature(b).join('|') ||
  isMonotoneReshapeOf(a, b, tolerance);

/** Interior single-axis turning points (local extrema) of an ordered polyline. */
function turningPoints(P: Array<[number, number]>): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (let i = 1; i + 1 < P.length; i++) {
    for (const axis of [0, 1] as const) {
      const dIn = P[i][axis] - P[i - 1][axis];
      const dOut = P[i + 1][axis] - P[i][axis];
      // A reversal on this axis: strictly opposite travel, and the two legs are
      // collinear on the other axis (both interior vertices share that coord).
      const other = (axis === 0 ? 1 : 0) as 0 | 1;
      const collinear =
        Math.abs(P[i][other] - P[i - 1][other]) === 0 &&
        Math.abs(P[i + 1][other] - P[i][other]) === 0;
      const opposite = (dIn > 0 && dOut < 0) || (dIn < 0 && dOut > 0);
      if (collinear && opposite) {
        out.push(P[i]);
        break;
      }
    }
  }
  return out;
}

/**
 * Is `emitted` a monotone reshape of `source`, within `tolerance`?
 *
 *   1. Its endpoints match the source endpoints within `tolerance`.
 *   2. Every emitted vertex lies within `tolerance` of the source polyline.
 *   3. Every source turning point (local extremum / reversal) is *reached* by
 *      the emitted traversal within `tolerance`.
 *
 * Rules 1–3 are necessary for a monotone coalesce of straight runs and are
 * sufficient to forbid collapsing a reversal. This does not use the production
 * gate; it operates on the ordered `monotoneSignature` traversal.
 */
function isMonotoneReshapeOf(
  source: string,
  emitted: string,
  tolerance: number
): boolean {
  // Treat each `M x,y` as a vertex of the polyline (it is the subpath start),
  // so the first/last point of a subpath is never filtered away. Curves/arcs
  // are dropped: this oracle judges straight-run structure only. `Z` closes the
  // subpath; an explicit straight segment immediately before a `Z` that returns
  // to the subpath start is *implied* by that `Z` (identical picture), so it is
  // dropped — otherwise a spelled-out closing line versus `Z` would falsely
  // appear as different endpoints.
  const toPts = (d: string): Array<[number, number]> => {
    const sig = monotoneSignature(d);
    const pts: Array<[number, number]> = [];
    let subStart: [number, number] | null = null;
    const parsePt = (p: string): [number, number] => {
      const xy = p.startsWith('M') ? p.slice(1) : p;
      return [Number(xy.split(',')[0]), Number(xy.split(',')[1])];
    };
    for (let i = 0; i < sig.length; i++) {
      const tok = sig[i];
      if (tok === 'Z') {
        const last = pts[pts.length - 1];
        if (
          last &&
          subStart &&
          Math.abs(last[0] - subStart[0]) < 1e-12 &&
          Math.abs(last[1] - subStart[1]) < 1e-12
        ) {
          pts.pop();
        }
        continue;
      }
      if (/^[CQA]/.test(tok)) continue;
      const pt = parsePt(tok);
      if (tok.startsWith('M')) subStart = pt;
      pts.push(pt);
    }
    return pts;
  };
  const S = toPts(source);
  const O = toPts(emitted);
  if (S.length === 0) return O.length === 0;
  if (O.length === 0) return false;
  const tol = tolerance + 1e-9;

  // (1) Endpoints coincide.
  const near = (p: [number, number], q: [number, number]): boolean =>
    Math.hypot(p[0] - q[0], p[1] - q[1]) <= tol;
  if (!near(S[0], O[0])) return false;
  if (!near(S[S.length - 1], O[O.length - 1])) return false;

  // (2) Every emitted vertex lies on the source polyline (within tolerance).
  const pointSegDist = (
    p: [number, number],
    a: [number, number],
    b: [number, number]
  ): number => {
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len2 = dx * dx + dy * dy;
    if (len2 === 0) return Math.hypot(p[0] - a[0], p[1] - a[1]);
    let t = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
    return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
  };
  for (const p of O) {
    let best = Infinity;
    if (S.length === 1) best = Math.hypot(p[0] - S[0][0], p[1] - S[0][1]);
    for (let i = 0; i + 1 < S.length; i++) {
      best = Math.min(best, pointSegDist(p, S[i], S[i + 1]));
    }
    if (best > tol) return false;
  }

  // (3) Every source turning point is reached by the emitted traversal.
  for (const E of turningPoints(S)) {
    if (!O.some(p => near(p, E))) return false;
  }
  return true;
}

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
  const mustReject = ['M0 0H10H5', 'M0 0V10V5', 'M0 0H-10H-5', 'M0 0h10h-5'];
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
    it.each(mustReject)(
      'rejects 10→5 for %s with a hand-built candidate',
      d => {
        const candidate = d.replace(/10/, '5');
        for (const tol of TIGHT) {
          expect(pathsEquivalent(parse(d), parse(candidate), tol)).toBe(false);
        }
      }
    );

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
        ['M0 0L5 0L10 0L5 0', 'M0 0L5 0L10 0'],
      ];
      for (const [a, b] of pairs) {
        for (const tol of TIGHT) {
          expect(pathsEquivalent(parse(a), parse(b), tol)).toBe(false);
        }
      }

      // Long sub-tolerance back-and-forth run: each step (≤2e-6) is below the
      // tolerances the run must be rejected at, and there are 3000 of them, but
      // the run's *excursion* from its own chord is only 2e-6. Flattening it to
      // the chord moves the drawn shape by at most that excursion, so it is only
      // non-equivalent for tolerances strictly below the excursion. This pins
      // the gate to the *geometric* deviation (not the count of discarded
      // vertices): reject at 1e-9 and 1e-6 (excursion ≥ tol), but a correctly
      // small tolerance such as 1e-5 admits it because the shape really does
      // stay within 2e-6 of the chord.
      const longRun = `M0 0${Array.from(
        { length: 3000 },
        () => 'h-0.000001h0.000002'
      ).join('')}`;
      expect(pathsEquivalent(parse(longRun), parse('M0 0H0.003'), 1e-9)).toBe(
        false
      );
      expect(pathsEquivalent(parse(longRun), parse('M0 0H0.003'), 1e-6)).toBe(
        false
      );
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
      expect(pathsEquivalent(parse('M0 0H10H5Z'), parse('M0 0H5Z'), 1e-9)).toBe(
        false
      );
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
      // The reversal vertex must survive at every level. A pure re-spelling
      // (relative `h10h-5` → absolute `H10H5`) is fine; a collapse to `H5` is
      // not, so match the "reaches 10 then returns" shape in either case.
      expect(res.svg).toMatch(/M0 0[Hh]10[Hh]5/);
      expect(res.svg).toMatch(/M0 10[Vv]20[Vv]15/);
      expect(res.svg).toMatch(/M0 20[Hh]10[Hh]?[-\s]?5/);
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
    // A genuine small reversal: the run climbs to 10.5, retreats to 10, then
    // continues to 20. The extremum at 10.5 is a turning point that must
    // survive; only the surrounding ascending pieces may coalesce.
    const d = 'M0 0H10H10.5H10H20';
    const res = optimizePathData(d, { precision: 2 });
    expect(maxAbsX(res.data)).toBe(maxAbsX(d));
    expect(sameTraversal(d, res.data)).toBe(true);
    // The 0.5-wide excursion is larger than the budget at precision 1 (0.2), so
    // the gate must reject a flattening to `H20` there.
    expect(pathsEquivalent(parse(d), parse('M0 0H20'), gateTolerance(1))).toBe(
      false
    );
    // Even at precision 2 the excursion straddles x=10.5 with both legs longer
    // than the budget, so no single-point comparison substitutes for it either.
    expect(pathsEquivalent(parse(d), parse('M0 0H20'), gateTolerance(2))).toBe(
      false
    );
  });

  it('preserves an excursion when each leg is at the rounding threshold', () => {
    for (const d of [
      'M0 0H10H10.001H0',
      'M0 0H10H10.0049H12',
      'M0 0V10V10.0049V-3',
    ]) {
      const res = optimizePathData(d, { precision: 2 });
      expect(sameTraversal(d, res.data, gateTolerance(2))).toBe(true);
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

  it('preserves a dip-then-recover reversal whose net travel stays forward', () => {
    // `H4.25 H2.75 H7.25`: the run first retreats below its start (4.25 → 2.75)
    // then climbs past it (→ 7.25). The running net from the base is positive at
    // every point, so a contract that compares each step against that *net*
    // wrongly treats this as monotone and erases the extremum 2.75. Direction
    // must be latched from the first step; the reversal at 2.75 must survive.
    const d = 'M0 0H1.75V-9H4.25H2.75H7.25V-17H9.75H11.5V-16.5H5.75H7.5H-1.5';
    const res = optimizePathData(d, { precision: 2 });
    // The fix must not be over-conservative: the pure ascending H9.75 H11.5 may
    // still coalesce, so the output stays strictly shorter than the input.
    expect(res.changed).toBe(true);
    expect(res.data.length).toBeLessThan(d.length);
    expect(sameTraversal(d, res.data, gateTolerance(2))).toBe(true);
    // The dip extremum at x = 2.75 must still be reached.
    const xs = monotoneSignature(res.data).map(p => Number(p.split(',')[0]));
    expect(xs).toContain(2.75);
    // …and the gate must reject an attempt to drop the 2.75 extremum.
    expect(
      pathsEquivalent(
        parse(d),
        parse('M0 0H1.75V-9H4.25H7.25V-17H11.5V-16.5H5.75H-1.5'),
        gateTolerance(2)
      )
    ).toBe(false);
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
        expect(sameTraversal(d, once.data, gateTolerance(precision))).toBe(
          true
        );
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
        expect(sameTraversal(d, res.data, gateTolerance(precision))).toBe(true);
      }
    }
  });
});

describe('PR-G2B Defect 2: vertex-consuming markers preserve every vertex', () => {
  const NS = 'xmlns="http://www.w3.org/2000/svg"';

  // Extract the `d` attribute value of the first `<path>` in an SVG string.
  const firstPathD = (svg: string): string => {
    const m = svg.match(/<path[^>]*\sd="([^"]*)"/);
    if (!m) throw new Error(`no path d in: ${svg}`);
    return m[1];
  };

  // Ordered traversal of a `d` string as vertices, INCLUDING the `M` start and
  // any explicit closing vertex before `Z`. Unlike `monotoneSignature`, this
  // does **not** collapse the closing line: a marker can render on the explicit
  // vertex before `Z`, so its presence must be observable.
  const vertices = (d: string): Array<[number, number]> => {
    const out: Array<[number, number]> = [];
    let x = 0;
    let y = 0;
    let sx = 0;
    let sy = 0;
    for (const s of toAbsoluteSegments(parse(d))) {
      const v = s.values;
      switch (s.type) {
        case 'M':
          x = sx = v[0];
          y = sy = v[1];
          out.push([x, y]);
          break;
        case 'L':
          x = v[0];
          y = v[1];
          out.push([x, y]);
          break;
        case 'H':
          x = v[0];
          out.push([x, y]);
          break;
        case 'V':
          y = v[0];
          out.push([x, y]);
          break;
        case 'C':
        case 'S':
          x = v[4];
          y = v[5];
          out.push([x, y]);
          break;
        case 'Q':
        case 'T':
          x = v[2];
          y = v[3];
          out.push([x, y]);
          break;
        case 'A':
          x = v[5];
          y = v[6];
          out.push([x, y]);
          break;
        case 'Z':
          x = sx;
          y = sy;
          break;
      }
    }
    return out;
  };

  // A monotone ascending run that the *non-marker* optimizer legitimately
  // coalesces to its endpoint. With a marker it must keep each vertex.
  const ASCENDING = 'M0 0H5H10H15H20';

  it('keeps every vertex of a marker-mid path (no coalescing)', () => {
    const d = ASCENDING;
    const res = optimizePathData(d, { precision: 2, preserveVertices: true });
    // Geometry is unchanged (same vertices), and every intermediate x survives.
    expect(vertices(res.data)).toEqual(vertices(d));
    // If anything changed, it must be a strict reduction that still keeps all
    // four endpoint/intermediate vertices (5, 10, 15, 20 all present).
    const xs = vertices(res.data).map(p => p[0]);
    expect(xs).toEqual([0, 5, 10, 15, 20]);
  });

  it('still lets a non-marker path coalesce the same run', () => {
    const res = optimizePathData(ASCENDING, { precision: 2 });
    expect(res.changed).toBe(true);
    // Coalesced to a single line to the endpoint.
    expect(vertices(res.data)).toEqual([
      [0, 0],
      [20, 0],
    ]);
  });

  it('preserveVertices still applies representation-only savings', () => {
    // Absolute → relative re-spelling shrinks an `L` run even without
    // coalescing, so a marker path is not forced to be byte-identical.
    const d = 'M0 0 L5 0 L10 0 L15 0';
    const res = optimizePathData(d, { precision: 2, preserveVertices: true });
    expect(vertices(res.data)).toEqual(vertices(d));
    expect(res.data.length).toBeLessThan(d.length);
  });

  it('keeps an explicit closing vertex before Z on a marker path', () => {
    // `M0 0H5H10H0` returns to the start; the final vertex (0,0) is a marker
    // anchor that a monotone coalesce could otherwise fold away.
    const d = 'M0 0H5H10H0';
    const res = optimizePathData(d, { precision: 2, preserveVertices: true });
    expect(vertices(res.data)).toEqual(vertices(d));
  });

  it('detects marker-start / marker-mid / marker-end presentation attributes', () => {
    const paths = [
      `<path marker-start="url(#a)" d="${ASCENDING}"/>`,
      `<path marker-mid="url(#a)" d="${ASCENDING}"/>`,
      `<path marker-end="url(#a)" d="${ASCENDING}"/>`,
    ];
    for (const path of paths) {
      const svg = `<svg ${NS} viewBox="0 0 40 40">${path}</svg>`;
      const res = optimizePathsInSVG(svg, { precision: 2 });
      // The `ASCENDING` run is coalesced for a plain path, so a change here
      // must be representation-only: every vertex (incl. intermediates) kept.
      expect(res.changed).toBe(true);
      expect(vertices(firstPathD(res.svg))).toEqual(vertices(ASCENDING));
    }
  });

  it('detects a marker set through inline style', () => {
    const svg =
      `<svg ${NS} viewBox="0 0 40 40">` +
      `<path style="stroke:#000;marker-mid:url(#a)" d="${ASCENDING}"/>` +
      `</svg>`;
    const res = optimizePathsInSVG(svg, { precision: 2 });
    expect(res.changed).toBe(true);
    expect(vertices(firstPathD(res.svg))).toEqual(vertices(ASCENDING));
  });

  it('treats every path as marker-bearing when the document defines a <marker>', () => {
    // The path carries no marker attribute, but a `<marker>`/`<style>` in the
    // document could assign one via the cascade, so vertices are preserved.
    const svg =
      `<svg ${NS} viewBox="0 0 40 40">` +
      `<defs><marker id="a" markerWidth="4" markerHeight="4"><circle r="2"/></marker></defs>` +
      `<path class="m" d="${ASCENDING}"/>` +
      `</svg>`;
    const res = optimizePathsInSVG(svg, { precision: 2 });
    expect(res.changed).toBe(true);
    expect(vertices(firstPathD(res.svg))).toEqual(vertices(ASCENDING));
  });

  it('does not leak marker preservation to plain documents', () => {
    // A document with no marker attribute, <marker> or <style> coalesces the
    // ascending run exactly as the non-marker optimizer always has (behaviour
    // for non-marker documents is unchanged).
    const svg =
      `<svg ${NS} viewBox="0 0 40 40">` +
      `<path d="M0 0 H 5 H 10 H 20"/>` +
      `</svg>`;
    const res = optimizePathsInSVG(svg, { precision: 2 });
    expect(res.changed).toBe(true);
    expect(res.svg).toContain('d="M0 0H20"');
  });

  it('ignores marker="none" (does not over-preserve)', () => {
    const svg =
      `<svg ${NS} viewBox="0 0 40 40">` +
      `<path marker-mid="none" d="M0 0 H 5 H 10 H 20"/>` +
      `</svg>`;
    const res = optimizePathsInSVG(svg, { precision: 2 });
    expect(res.changed).toBe(true);
    expect(res.svg).toContain('d="M0 0H20"');
  });

  it('can be disabled for callers that opt out', () => {
    const svg =
      `<svg ${NS} viewBox="0 0 40 40">` +
      `<path marker-mid="url(#a)" d="M0 0 H 5 H 10 H 20"/>` +
      `</svg>`;
    const res = optimizePathsInSVG(svg, {
      precision: 2,
      preserveMarkerVertices: false,
    });
    // With preservation off, the monotone run coalesces like a plain path.
    expect(res.changed).toBe(true);
    expect(res.svg).toContain('d="M0 0H20"');
  });
});

/**
 * PR-G2B.1 — invariant completion.
 *
 * The passing PR-G2B suite above exercised `preserveVertices` only on inputs
 * whose dropped vertices were *interior* to an ascending run. It missed that
 * `preserveVertices` used to short-circuit **only** the monotone-coalescing
 * pass (Pass 3), leaving two earlier vertex-dropping passes live:
 *
 *   - Pass 1 drops exact zero-length `L`/`H`/`V` segments, and
 *   - Pass 2 drops the straight segment immediately before a `Z` that returns
 *     to the subpath start (the implied closing line).
 *
 * Both are legitimate *geometry* simplifications (the drawn stroke is
 * identical), but a marker can anchor at either of those vertices, so on a
 * marker path they must be kept too. The regressions below are inputs where the
 * old behaviour produced a *different* vertex list (`M0 0H10H0Z` → `M0 0H10Z`).
 */
describe('PR-G2B.1 §2: preserveVertices keeps every vertex-dropping pass off', () => {
  const NS = 'xmlns="http://www.w3.org/2000/svg"';
  const firstPathD = (svg: string): string => {
    const m = svg.match(/<path[^>]*\sd="([^"]*)"/);
    if (!m) throw new Error(`no path d in: ${svg}`);
    return m[1];
  };

  // Genuine failing cases: each had a vertex removed pre-fix under
  // `preserveVertices`. Compared against the counterfactual (preserve off) to
  // prove the case is meaningful — i.e. the non-marker optimizer really does
  // drop the vertex, so the marker oracle below is not trivially satisfied.
  const FAILING = [
    'M0 0H10H0Z', // Pass 2: drops the explicit closing vertex (0,0)
    'M0 0L10 0L10 0L20 0', // Pass 1: drops the exact zero-length vertex (10,0)
    'M0 0L10 0L0 0Z', // Pass 2: explicit straight close dropped, losing (0,0)
  ];

  it.each(FAILING)(
    'keeps the exact vertex list for %s when preserveVertices is set',
    d => {
      const res = optimizePathData(d, { precision: 3, preserveVertices: true });
      // Vertex list (count + order + positions) is preserved exactly.
      expect(pathVertices(res.data)).toEqual(pathVertices(d));
    }
  );

  it('the cases are non-trivial: preserveVertices off really drops a vertex', () => {
    for (const d of FAILING) {
      const off = optimizePathData(d, { precision: 3 });
      expect(pathVertices(off.data)).not.toEqual(pathVertices(d));
    }
  });

  it('still allows representation-only savings on a marker path', () => {
    // A marker path is not frozen to byte-identical output: abs→rel, separator
    // compaction, leading-zero elision still apply.
    const d = 'M0 0 L5 0 L10 0 L15 0';
    const res = optimizePathData(d, { precision: 2, preserveVertices: true });
    expect(pathVertices(res.data)).toEqual(pathVertices(d));
    expect(res.data.length).toBeLessThan(d.length);
  });

  it('preserves vertices through the production stage for marker attributes', () => {
    for (const d of FAILING) {
      const svg = `<svg ${NS} viewBox="-5 -5 40 40"><path marker-start="url(#m)" marker-mid="url(#m)" marker-end="url(#m)" d="${d}"/></svg>`;
      const res = optimizePathsInSVG(svg, { precision: 3 });
      expect(pathVertices(firstPathD(res.svg))).toEqual(pathVertices(d));
    }
  });

  it('non-marker documents still simplify (implicit close + zero-length dropped)', () => {
    const svg = `<svg ${NS} viewBox="-5 -5 40 40"><path d="M0 0L10 0L10 0L20 0"/></svg>`;
    const res = optimizePathsInSVG(svg, { precision: 2 });
    // No marker anywhere → the zero-length vertex is legitimately dropped.
    expect(pathVertices(firstPathD(res.svg))).not.toEqual(
      pathVertices('M0 0L10 0L10 0L20 0')
    );
  });
});

/**
 * PR-G2B.1 §3 — near-collinear coalescing must honour its deviation budget.
 *
 * `coalesceLines` merges an axis-aligned *run* (`axis` = the movement axis)
 * when the run's cumulative perpendicular *drift* from its line stays within
 * `tolerance` and each interior vertex is removable within budget
 * (`vertexRemovable`). The pre-fix code had two defects:
 *
 *   1. `runDriftWithinBudget` was called with the run line's *movement*
 *      coordinate (`span[0][axis]`) instead of its *perpendicular* coordinate
 *      (`span[0][cross]`). For a vertical run that meant comparing each point's
 *      x (always 0) against the start point's y, so after any span restart the
 *      drift term was ~the y extent — always over budget. The gate then rejected
 *      *valid* long monotone runs, and the reference/candidate coalescing
 *      disagreed, forcing the optimizer to drop a legitimate merge
 *      (a false `not-equivalent`).
 *   2. It examined `span.slice(2)`, skipping the first interior vertex.
 *
 * And in `vertexRemovable`, the perpendicular cap was applied only when the two
 * legs were equal length ("strict ⇒ collinear"), which is false for an
 * axis-aligned run: a vertex can be strictly monotone along the axis while
 * drifting perpendicular to it.
 *
 * The regressions below pin the observable consequences: long monotone pure
 * `H`/`V` runs must now coalesce (they did NOT pre-fix), while a run whose
 * interior vertex exceeds the perpendicular budget is still rejected and
 * production output never strays beyond the gate budget (independent oracle).
 *
 * Known, pre-existing limitation (out of scope for this focused fix): when a
 * multi-vertex zig-zag is folded by `coalesceLines` into re-anchored sub-spans
 * *before* the gate inspects geometry, an excursion that is within budget of a
 * sub-span but exceeds it relative to the whole run's chord can be accepted.
 * That behaviour is identical before and after this change; these tests cover
 * the single-run budget, not that pre-coalescing fidelity gap.
 */
describe('PR-G2B.1 §3: near-collinear run gate honours its deviation budget', () => {
  // A single axis-aligned run with one interior vertex whose perpendicular
  // offset EXCEEDS the tolerance. The gate must reject flattening it.
  const rejectCases: Array<{ ref: string; flat: string; tol: number }> = [
    // Horizontal run; interior vertex offset 0.13 perpendicular > 0.1.
    { ref: 'M0 0L10 0.13L30 0', flat: 'M0 0L30 0', tol: 0.1 },
    // Horizontal run; interior offset 0.12 > 0.1.
    { ref: 'M0 0L10 0.12L30 0', flat: 'M0 0L30 0', tol: 0.1 },
    // Vertical run: interior vertex x=0.06 perpendicular > 0.05.
    { ref: 'M0 0L0.06 10L0 30', flat: 'M0 0L0 30', tol: 0.05 },
  ];

  it.each(rejectCases)(
    'rejects flattening a run beyond budget: $ref',
    ({ ref, flat, tol }) => {
      // Oracle confirms the deviation really exceeds the budget first.
      expect(
        polylineDeviation(pathVertices(ref), pathVertices(flat))
      ).toBeGreaterThan(tol);
      expect(pathsEquivalent(parse(ref), parse(flat), tol)).toBe(false);
    }
  );

  it('still accepts a genuine near-collinear flatten within budget', () => {
    // Interior offset 0.08 < 0.1: within budget, must be accepted.
    expect(
      pathsEquivalent(parse('M0 0L10 0.08L30 0'), parse('M0 0L30 0'), 0.1)
    ).toBe(true);
  });

  it('coalesces long monotone pure H/V runs (wrong-axis drift regression)', () => {
    // Pre-fix the wrong-axis drift term made the gate reject these valid
    // collinear merges for runs of >= 5 points, so the optimizer left them
    // unmerged at every precision. Post-fix they coalesce to the endpoint, and
    // the result stays exactly on the same line (zero deviation).
    const runs = [
      'M0 0V14.469V21.342V28.752V43.206V49.903',
      'M0 0H13.25H19.501H25.105H32.109H42.845H48.282',
    ];
    for (const d of runs) {
      for (const precision of [0, 1, 2, 3]) {
        const res = optimizePathData(d, { precision });
        // Merged: exactly two vertices (M + final endpoint), not six.
        expect(pathVertices(res.data).length).toBe(2);
        // And the merge is geometrically exact (well within the gate budget).
        expect(
          polylineDeviation(pathVertices(d), pathVertices(res.data))
        ).toBeLessThanOrEqual(gateTolerance(precision));
      }
    }
  });

  it('production optimization never emits a run flattening beyond budget', () => {
    // Independent oracle (vertex-to-segment) over production output at each
    // precision: whatever is emitted must stay within the gate budget.
    for (const precision of [0, 1, 2]) {
      const tol = gateTolerance(precision);
      for (const d of [
        'M0 0L10 0.13L30 0',
        'M0 0L10 0.06L20 0.12L30 0.06L40 0',
        'M0 0L10 0.4L20 0.9L30 0.4L40 0',
      ]) {
        const res = optimizePathData(d, { precision });
        expect(
          polylineDeviation(pathVertices(d), pathVertices(res.data))
        ).toBeLessThanOrEqual(tol + 1e-9);
      }
    }
  });
});

/**
 * PR-G2B.1 §4 — close-path pen tracking.
 *
 * After `Z`, the current point returns to the subpath origin. A following
 * implicit/relative line or `H`/`V` must be measured from that origin. These
 * guards pin the pen bookkeeping used both by candidate re-encoding (relative
 * `h`/`v` deltas) and by Pass 2's implied-close test, so a change that
 * mis-tracks the pen after a close is caught. (Production output was verified
 * correct pre-fix; these lock the invariant in.)
 */
describe('PR-G2B.1 §4: pen restores to subpath origin after close', () => {
  const cases: Array<{ d: string; expectAfterClose: [number, number] }> = [
    { d: 'M0 0H10Z H20', expectAfterClose: [20, 0] },
    { d: 'M5 5H15V15H5Z V20', expectAfterClose: [5, 20] },
    { d: 'M0 0H10V10H0Z L8 0', expectAfterClose: [8, 0] },
    { d: 'M100 100l5 0z l3 0', expectAfterClose: [103, 100] },
  ];

  it.each(cases)(
    'keeps the last vertex after close for $d',
    ({ d, expectAfterClose }) => {
      for (const preserveVertices of [false, true]) {
        const res = optimizePathData(d, { precision: 3, preserveVertices });
        const verts = pathVertices(res.data);
        expect(verts[verts.length - 1]).toEqual(expectAfterClose);
        // And the whole traversal is unchanged (close-path pen is exact).
        expect(polylineDeviation(pathVertices(d), verts)).toBeLessThanOrEqual(
          1e-9
        );
      }
    }
  );
});

/**
 * PR-G2B.2 §2 — end-to-end equivalence counterexample + regression matrix.
 *
 * The PR-G2B.1 gate was built on a Fréchet/Hausdorff traversal-distance
 * criterion. Probing showed no distance metric can satisfy the full invariant:
 *
 *   - A *reversal* on a straight line has **zero** perpendicular deviation, so
 *     its continuous Fréchet distance to the trivially-collapsed path is 0 — a
 *     distance gate accepts it.
 *   - An *overshoot* (past the endpoint then back) likewise has 0 Fréchet.
 *   - Meanwhile a legitimate *collinear re-split* must be accepted, which a
 *     vertex-DP Fréchet rejects (it compares ordered vertices, not geometry).
 *
 * The current gate therefore uses two independent certificates:
 *
 *   (1) a **structural turning signature** — each maximal straight run is
 *       reduced to its start, every reversal vertex, and its end; this is the
 *       only signal that distinguishes a merge from a backtrack; and
 *   (2) a **symmetric Hausdorff** certificate — catches perpendicular
 *       excursions beyond the budget even when the structure matches.
 *
 * This matrix pins the behaviour of that two-certificate gate on the exact
 * cases that motivated the redesign, at the tolerances a correct gate must be
 * sound at, and cross-checks each case against the independent oracle.
 */
describe('PR-G2B.2 §2: equivalence counterexample matrix (both certificates)', () => {
  // Mismatched pairs the gate MUST reject (`false`). Each is a rewrite that a
  // naive distance/vertex gate wrongly accepts.
  const mustReject: Array<{ ref: string; cand: string; why: string }> = [
    // Reversal: zero perpendicular deviation, 0 continuous Fréchet.
    { ref: 'M0 0H10H5', cand: 'M0 0H5', why: 'reversal H10H5→H5' },
    { ref: 'M0 0V10V5', cand: 'M0 0V5', why: 'reversal V10V5→V5' },
    // Overshoot past the endpoint then back: also 0 Fréchet.
    { ref: 'M0 0H10H10.5H10H20', cand: 'M0 0H20', why: 'overshoot H10.5' },
    // Backtrack to start then out again.
    { ref: 'M0 0H10H0H7', cand: 'M0 0H7', why: 'backtrack to start' },
    // Interior dip whose net travel stays forward.
    { ref: 'M0 0H4.25H2.75H7.25', cand: 'M0 0H7.25', why: 'dip-then-recover' },
    // Trailing backtrack (alignment bug: ref ends at 10, cand ends at 10 but
    // the ref has an extra reversal + return that must not be dropped).
    {
      ref: 'M0 0L5 0L10 0L5 0',
      cand: 'M0 0L5 0L10 0',
      why: 'trailing backtrack 10→5',
    },
    // Perpendicular excursion beyond budget (structure matches; Hausdorff
    // certificate rejects). tol 0.1:
    { ref: 'M0 0L10 0.13L30 0', cand: 'M0 0L30 0', why: 'perp 0.13 > 0.1' },
    { ref: 'M0 0L10 0.12L30 0', cand: 'M0 0L30 0', why: 'perp 0.12 > 0.1' },
  ];

  // Pairs the gate MUST accept (`true`): representation-only, collinear
  // re-splits, and monotone merges. These are what a vertex-DP gate rejects.
  const mustAccept: Array<{ a: string; b: string; why: string }> = [
    { a: 'M0 0H10', b: 'M0 0L10 0', why: 'H vs L re-spelling' },
    { a: 'M0 0L5 0L10 0', b: 'M0 0L10 0', why: 'collinear re-split 5,10→10' },
    { a: 'M0 0H5H10', b: 'M0 0H10', why: 'ascending merge' },
    { a: 'M0 0l1 0l1 0', b: 'M0 0l2 0', why: 'ascending relative split' },
    { a: 'M0 0h10', b: 'M0 0H10', why: 'relative vs absolute' },
    { a: 'M0 0H10V10L0 0Z', b: 'M0 0H10V10Z', why: 'implied close' },
    { a: 'M0 0H10H5', b: 'M0 0h10h-5', why: 'same reversal, re-spelled' },
    { a: 'M0 0L10 0.08L30 0', b: 'M0 0L30 0', why: 'perp 0.08 ≤ tol' },
  ];

  // Angle 0 in radians (radians are dimensionless); tolerance the near-collinear
  // accept cases are evaluated at.
  const PERP_TOL = 0.1;

  it.each(mustReject)(
    'rejects $why (both certificates fire or one does)',
    ({ ref, cand, why }) => {
      for (const tol of TIGHT) {
        expect([why, pathsEquivalent(parse(ref), parse(cand), tol)]).toEqual([
          why,
          false,
        ]);
      }
    }
  );

  it.each(mustAccept)('accepts $why', ({ a, b, why }) => {
    const tol = why.startsWith('perp 0.08') ? PERP_TOL : 1e-9;
    expect([why, pathsEquivalent(parse(a), parse(b), tol)]).toEqual([
      why,
      true,
    ]);
  });

  it('is symmetric: greedy order does not change the verdict', () => {
    // The gate must be a symmetric relation; swapping the arguments must never
    // flip the verdict.
    for (const { ref, cand } of mustReject) {
      for (const tol of TIGHT) {
        expect(pathsEquivalent(parse(ref), parse(cand), tol)).toBe(
          pathsEquivalent(parse(cand), parse(ref), tol)
        );
      }
    }
    for (const { a, b } of mustAccept) {
      expect(pathsEquivalent(parse(a), parse(b), PERP_TOL)).toBe(
        pathsEquivalent(parse(b), parse(a), PERP_TOL)
      );
    }
  });

  it('agrees with the independent oracle on every reject case', () => {
    // Each rejected candidate either fails structure (oracle: not a monotone
    // reshape) or fails geometry (oracle deviation > budget). Never both-oracle-
    // accept, which would mean the gate is unsound relative to the oracle.
    for (const { ref, cand } of mustReject) {
      for (const tol of TIGHT) {
        if (pathVertices(ref).length < 2) continue;
        const structural = isMonotoneReshapeOf(ref, cand, tol);
        const geom =
          polylineDeviation(pathVertices(ref), pathVertices(cand)) <= tol;
        // If the oracle would call it equivalent on BOTH axes, the case is not
        // a real counterexample — guard against a stale matrix entry.
        expect(structural && geom).toBe(false);
      }
    }
  });

  it('production never emits any rejected candidate across precisions', () => {
    // optimizePathData must never produce a candidate the matrix marks unsafe.
    for (const { ref, cand } of mustReject) {
      for (const precision of [0, 1, 2, 3]) {
        const out = optimizePathData(ref, { precision }).data;
        // The dangerous rewrite is never the chosen output.
        expect(out).not.toBe(cand);
        // The output is still equivalent to the source at the gate budget for
        // this precision (rounding may move coordinates within that budget).
        expect(
          pathsEquivalent(parse(ref), parse(out), gateTolerance(precision))
        ).toBe(true);
      }
    }
  });
});

/**
 * PR-G2B.2 §5 — the equivalence gate is bounded (no O(n²) blow-up).
 *
 * The gate is EXACT (no sampling): straight runs are reduced to their
 * turning-vertex chains, and two chains are compared by (i) reversal-vertex
 * coincidence and (ii) an exact point-to-polyline Hausdorff. The exact Hausdorff
 * is worst-case quadratic, so the whole comparison is charged against a
 * deterministic work budget (`GATE_WORK_FACTOR`); exceeding it fails closed
 * (`false`, keep the original). On representative inputs one side reduces to a
 * short chain so the check is linear; an adversarial pair of two long
 * turning-vertex polylines exhausts the budget and is rejected rather than run
 * unbounded. This pins both the bound and that the exact gate is still sound on
 * the structural cases.
 */
describe('PR-G2B.2 §5: the gate is bounded and stays sound on large inputs', () => {
  // Many collinear vertices that merge into one straight run (structural match)
  // but with a tiny interior wiggle, so the geometric certificate actually runs
  // over a long traversal.
  const wiggle = (n: number, amp: number): string => {
    let d = 'M0 0';
    let x = 0;
    for (let i = 0; i < n; i++) {
      x += 1;
      d += `L${x} ${i % 2 ? amp : 0}`;
    }
    return d;
  };

  it('evaluates a very long traversal without quadratic blow-up', () => {
    // 40k segments would be ~1.6 billion point-segment ops without the cap and
    // is deliberately below the parser token budget. The bounded gate must
    // complete quickly (assert generously to avoid CI flakiness).
    const a = wiggle(40_000, 0);
    const b = wiggle(40_000, 0.0005);
    const start = Date.now();
    const result = pathsEquivalent(parse(a), parse(b), 2e-3);
    const elapsed = Date.now() - start;
    // Within-budget wiggle → equivalent under the exact gate (one side reduces
    // to a short chain, so the bounded comparison is linear).
    expect(result).toBe(true);
    // Bounded work: a generous ceiling that the unbounded O(n²) path exceeds.
    expect(elapsed).toBeLessThan(5_000);
  });

  it('still rejects a large reversal exactly (exact, not sampled)', () => {
    // 5k ascending steps then a full backtrack: the reversal-vertex
    // coincidence certificate catches this exactly regardless of size.
    const ascending = Array.from({ length: 5_000 }, (_, i) => `H${i + 1}`);
    const ref = `M0 0${ascending.join('')}H0`;
    const cand = 'M0 0H0';
    expect(pathsEquivalent(parse(ref), parse(cand), 1e-6)).toBe(false);
  });
});

/**
 * PR-G2B.2 §6 — regression tests for the exact gate revisions.
 *
 * These pin the fixes made in response to independent review of PR #41:
 *   - a deviation located *between* what a subsampled gate would sample is
 *     caught exactly (the §1 counterexample);
 *   - a real interior dip whose extent lies inside its own chord (zero
 *     set-Hausdorff) is still rejected via reversal-vertex coincidence;
 *   - tolerance-scale rounding artifacts (which can create/destroy apparent
 *     collinear reversals) do NOT false-reject a legitimate merge;
 *   - long relative-run rounding does not drift beyond budget (the zig-zag).
 */
describe('PR-G2B.2 §6: exact-gate regression tests (review response)', () => {
  it('catches a spike of exactly the tolerance between sample points', () => {
    // A single excursion of height 1.0 inside a 5000-vertex collinear run. A
    // 1200-point subsample could step over the spike; the exact gate must
    // reject every tolerance below 1.0 and admit tol ≥ 1.0 (deviation == 1.0).
    const N = 5000;
    let ref = 'M0 0';
    for (let i = 1; i <= N; i++) {
      const x = i * 0.01;
      ref += i === N / 2 ? `L${x} 1` : `L${x} 0`;
    }
    const cand = `M0 0L${N * 0.01} 0`;
    for (const tol of [0.01, 0.1, 0.5, 0.999]) {
      expect(pathsEquivalent(parse(ref), parse(cand), tol)).toBe(false);
    }
    for (const tol of [1, 2, 5]) {
      expect(pathsEquivalent(parse(ref), parse(cand), tol)).toBe(true);
    }
  });

  it('rejects an interior dip whose extent lies inside its own chord', () => {
    // 0→4.25→2.75→7.25 flattened to 0→7.25: every source vertex lies ON the
    // chord (zero set-Hausdorff), so only reversal-vertex coincidence can see
    // that the traversal (and the painted pixels' order) differs.
    expect(
      pathsEquivalent(parse('M0 0H4.25H2.75H7.25'), parse('M0 0H7.25'), 1e-9)
    ).toBe(false);
    // Symmetric verdict.
    expect(
      pathsEquivalent(parse('M0 0H7.25'), parse('M0 0H4.25H2.75H7.25'), 1e-9)
    ).toBe(false);
  });

  it('does not false-reject a merge whose rounding creates collinear reversals', () => {
    // The zig-zag alternates in x while y climbs monotonically; rounding y to
    // one decimal can make consecutive y equal, turning genuine corners into
    // apparent horizontal backtracks. Those artifacts lie on the reference, so
    // reversal-vertex coincidence tolerates them and the merge is accepted.
    let d = 'M0 0';
    const pts: Array<[number, number]> = [[0, 0]];
    for (let i = 0; i < 200; i++) {
      const x = (i % 2 === 0 ? 1 : 0) + i * 0.1111;
      const y = 5 + i * 0.0137;
      d += `L${x.toFixed(4)} ${y.toFixed(4)}`;
      pts.push([x, y]);
    }
    const r1 = (v: number): number => {
      const r = Math.round(v * 10) / 10;
      return Object.is(r, -0) ? 0 : r;
    };
    const cand = `M0 0${pts
      .slice(1)
      .map(([x, y]) => `L${r1(x)} ${r1(y)}`)
      .join('')}`;
    // Equal reduced lengths → exact per-vertex Hausdorff; every vertex is within
    // budget (one decimal step ⇒ ≤ √2·0.05 < 0.1).
    expect(pathsEquivalent(parse(d), parse(cand), 0.1 + 1e-9)).toBe(true);
  });

  it('production keeps a long relative run within budget (no drift)', () => {
    let d = 'M0 0';
    for (let i = 0; i < 200; i++) {
      const x = (i % 2 === 0 ? 1 : 0) + i * 0.1111;
      const y = 5 + i * 0.0137;
      d += `L${x.toFixed(4)} ${y.toFixed(4)}`;
    }
    const precision = 1;
    const budget = 2 * 0.5 * Math.pow(10, -precision) + 1e-9;
    const res = optimizePathData(d, { precision, tolerance: budget });
    // Without pre-rounding of absolute coordinates the relative candidate
    // accumulates one error per segment and drifts far beyond budget; with the
    // fix the candidate is accepted.
    expect(res.changed).toBe(true);
    expect(
      polylineDeviation(pathVertices(d), pathVertices(res.data))
    ).toBeLessThanOrEqual(budget + 1e-6);
  });
});

/**
 * SEC-INC-001 Finding 1 — traversal-ORDER containment.
 *
 * The set-based certificates (reversal-vertex coincidence + symmetric
 * Hausdorff) bound the *set* of covered points but not the *order* in which the
 * pen visits them. A straight run retraced by a different route over the same
 * point set therefore passed the gate even though the drawn stroke differs in
 * traversal. The minimal counterexample is a square traced clockwise vs a
 * diagonal-first route over the same four corners:
 *
 *   ref = M0 0 L10 0 L10 10 L0 10          (clockwise square)
 *   bad = M0 0 L10 10 L10 0 L0 0 L0 10     (diagonal-first, same point set)
 *
 * After `reduceLineRun` the chains are unequal length (4 vs 5), neither has a
 * reversal vertex, and every vertex of each lies on the other's polyline — so
 * the pre-fix gate returned `true`. The ordered-subsequence certificate rejects
 * it (the shorter chain is not an in-order subset of the longer).
 */
describe('SEC-INC-001 Finding 1: traversal-order containment', () => {
  const REF = 'M0 0L10 0L10 10L0 10';
  const BAD = 'M0 0L10 10L10 0L0 0L0 10';

  it('rejects the diagonal-first square traversal (set-equal, order-different)', () => {
    for (const tol of [1e-9, 1e-6, 0.1]) {
      expect(pathsEquivalent(parse(REF), parse(BAD), tol)).toBe(false);
      // Symmetric verdict: argument order does not matter.
      expect(pathsEquivalent(parse(BAD), parse(REF), tol)).toBe(false);
    }
  });

  it('still accepts a legitimate merge/re-split that keeps the traversal order', () => {
    // Re-splitting a straight edge into two collinear pieces (more vertices) is
    // an ordered-subsequence relation and must be accepted.
    expect(
      pathsEquivalent(parse('M0 0L10 0'), parse('M0 0L5 0L10 0'), 1e-9)
    ).toBe(true);
    // Merging mono-collinear interior vertices of an ascending run (fewer
    // vertices) is also an ordered subsequence and must be accepted.
    expect(
      pathsEquivalent(
        parse('M0 0L5 0L10 0L10 10'),
        parse('M0 0L10 0L10 10'),
        1e-9
      )
    ).toBe(true);
    // The same *closed* square route expressed differently (absolute vs
    // relative) stays accepted: every corner is preserved in the same order.
    expect(
      pathsEquivalent(parse(`${REF}Z`), parse('M0 0h10v10h-10z'), 1e-9)
    ).toBe(true);
  });

  it('production keeps the original square (does not emit the reordered route)', () => {
    for (const precision of [0, 1, 2, 3]) {
      const out = optimizePathData(REF, { precision }).data;
      // Whatever is emitted must remain trail-order-equivalent to the source,
      // and never the reordered route.
      expect(out).not.toBe(BAD);
      expect(
        pathsEquivalent(parse(REF), parse(out), gateTolerance(precision))
      ).toBe(true);
    }
  });
});
