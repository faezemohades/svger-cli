/**
 * ED-SVGER-2026-03 Phase C (PR-C): geometry-safe path optimizer qualification.
 *
 * Unlike `path-qualification.test.ts` (which pins defects in the legacy
 * `path-parser`/`path-shortener`), this suite validates the NEW, self-contained
 * `safe-path-optimizer` that the production stage will use. Every optimisation
 * it emits must be geometrically equivalent to the input within a stated
 * tolerance — that equivalence is asserted here with an independent checker.
 */
import { describe, it, expect } from '@jest/globals';
import {
  parsePathData,
  serializePathData,
  formatNumber,
  toAbsoluteSegments,
  pathsEquivalent,
  optimizePathData,
} from '../optimizers/safe-path-optimizer.js';

describe('safe-path-optimizer: tokenizer/parser', () => {
  it('parses all command letters and implicit repeated sets', () => {
    const cmds = parsePathData(
      'M1 2 3 4 L5 6 7 8 H9 V10 C1 1 2 2 3 3 4 4 5 5 6 6 S1 1 2 2 Q1 1 2 2 T3 3 A5 5 0 1 0 9 9 z'
    )!;
    expect(cmds).not.toBeNull();
    const types = cmds.map(c => c.type);
    for (const t of ['M', 'L', 'H', 'V', 'C', 'S', 'Q', 'T', 'A', 'z']) {
      expect(types).toContain(t);
    }
  });

  it('parses dot-separated decimals (M1.5.5 => x=1.5,y=.5)', () => {
    expect(parsePathData('M1.5.5')![0].groups[0]).toEqual([1.5, 0.5]);
  });

  it('parses adjacent negatives and scientific notation', () => {
    expect(parsePathData('M10-20')![0].groups[0]).toEqual([10, -20]);
    expect(parsePathData('M1e3 2e-2')![0].groups[0]).toEqual([1000, 0.02]);
  });

  it('preserves close-path Z/z', () => {
    const cmds = parsePathData('M0 0L10 10Z')!;
    expect(cmds.map(c => c.type)).toEqual(['M', 'L', 'Z']);
  });

  it('advances past z followed by a number (regression: old DoS loop)', () => {
    // Previously caused an infinite loop / OOM. The key guarantee is that it
    // TERMINATES (either rejects as malformed, or parses) — never hangs.
    // Numbers after a close-path are invalid SVG, so null (reject) is correct.
    const start = Date.now();
    const cmds = parsePathData('M0 0z97 64');
    expect(Date.now() - start).toBeLessThan(1000);
    expect(cmds).toBeNull();
  });

  it('rejects arc flags that are not 0/1', () => {
    expect(parsePathData('M0 0A5 5 0 2 0 9 9')).toBeNull();
  });

  it('rejects malformed input and non-moveto starts', () => {
    expect(parsePathData('')).toBeNull();
    expect(parsePathData('L10 10')).toBeNull();
    expect(parsePathData('M10')).toBeNull();
  });

  it('enforces a token budget (path bomb guard)', () => {
    const bomb = 'M0 0' + 'L1 1'.repeat(50_000);
    expect(parsePathData(bomb, { maxTokens: 1000 })).toBeNull();
    expect(parsePathData(bomb)).not.toBeNull();
  });
});

describe('safe-path-optimizer: number formatting', () => {
  it('preserves integer trailing zeros (the legacy D1 defect)', () => {
    expect(formatNumber(10, 3)).toBe('10');
    expect(formatNumber(100, 3)).toBe('100');
    expect(formatNumber(1000, 3)).toBe('1000');
    expect(formatNumber(-10, 3)).toBe('-10');
  });

  it('trims redundant fractional zeros only', () => {
    expect(formatNumber(0.5, 3)).toBe('0.5');
    expect(formatNumber(0.25, 3)).toBe('0.25');
    expect(formatNumber(1.0, 3)).toBe('1');
  });

  it('never emits -0 or non-finite values', () => {
    expect(formatNumber(-0.0001, 2)).toBe('0');
    expect(formatNumber(NaN, 2)).toBe('0');
    expect(formatNumber(Infinity, 2)).toBe('0');
  });
});

describe('safe-path-optimizer: serializer round-trip', () => {
  const roundTrips = (d: string, precision = 4): boolean => {
    const p = parsePathData(d);
    if (!p) return false;
    const s = serializePathData(p, precision);
    const p2 = parsePathData(s);
    if (!p2) return false;
    return pathsEquivalent(p, p2, 1e-3);
  };

  it('round-trips integers at multiples of ten (legacy D1)', () => {
    expect(roundTrips('M10 20L30 40')).toBe(true);
    expect(roundTrips('M100 200')).toBe(true);
    expect(roundTrips('M1000 2000')).toBe(true);
    expect(roundTrips('M-10-20L-30-40')).toBe(true);
  });

  it('round-trips elliptical arcs without corrupting flags/rotation (legacy D2)', () => {
    expect(roundTrips('M0 0A5 5 0 1 0 9 9')).toBe(true);
  });

  it('round-trips dot-separated decimals (legacy D3)', () => {
    expect(roundTrips('M1.5.5')).toBe(true);
  });

  it('round-trips close-path (legacy D4)', () => {
    const p = parsePathData('M0 0L10 10Z')!;
    expect(serializePathData(p, 4)).toContain('Z');
    expect(roundTrips('M0 0L10 10Z')).toBe(true);
  });
});

describe('safe-path-optimizer: geometry preservation', () => {
  it('toAbsoluteSegments resolves relative commands to absolute points', () => {
    const segs = toAbsoluteSegments(parsePathData('M10 10l20 30')!);
    expect(segs[1].type).toBe('L');
    expect(segs[1].values).toEqual([30, 40]);
  });

  it('resolves smooth-curve reflections correctly (S after C)', () => {
    const segs = toAbsoluteSegments(
      parsePathData('M0 0C10 0 20 10 30 10S50 20 60 20')!
    );
    const s = segs[2];
    expect(s.type).toBe('S');
    expect(s.values[0]).toBe(40);
    expect(s.values[1]).toBe(10);
  });
});

describe('safe-path-optimizer: optimization output', () => {
  it('produces a shorter but equivalent path for a verbose input', () => {
    const input =
      'M 10 10 L 20 10 L 30 10 L 40 10 L 50 10 L 60 10 L 70 10 L 80 10';
    const res = optimizePathData(input, { precision: 2 });
    expect(res.changed).toBe(true);
    expect(res.data.length).toBeLessThan(input.length);
    expect(
      pathsEquivalent(parsePathData(input)!, parsePathData(res.data)!, 0.01)
    ).toBe(true);
  });

  it('converts absolute-only to relative where shorter', () => {
    const input = 'M100 100L200 100L300 100L400 100';
    const res = optimizePathData(input, { precision: 2 });
    expect(
      pathsEquivalent(parsePathData(input)!, parsePathData(res.data)!, 0.01)
    ).toBe(true);
    expect(res.data.length).toBeLessThanOrEqual(input.length);
  });

  it('never returns a longer or non-equivalent path', () => {
    const samples = [
      'M0 0L10 10Z',
      'M1 2A5 5 0 1 0 9 9',
      'M10-20l30 40h5v5',
      'M0 0C1 1 2 2 3 3',
    ];
    for (const s of samples) {
      const res = optimizePathData(s, { precision: 2 });
      expect(res.data.length).toBeLessThanOrEqual(s.length);
      if (res.changed) {
        expect(
          pathsEquivalent(parsePathData(s)!, parsePathData(res.data)!, 0.02)
        ).toBe(true);
      }
    }
  });

  it('returns the original on malformed input (no throw)', () => {
    const res = optimizePathData('not a path');
    expect(res.changed).toBe(false);
    expect(res.data).toBe('not a path');
  });

  it('is deterministic across repeated runs', () => {
    const input = 'M10 10L20 10L30 10L40 10';
    expect(optimizePathData(input, { precision: 2 }).data).toBe(
      optimizePathData(input, { precision: 2 }).data
    );
  });

  it('does not corrupt arcs: flags stay exact after optimization', () => {
    const input = 'M0 0 A 5 5 0 1 0 9 9 A 5 5 0 0 1 18 18';
    const res = optimizePathData(input, { precision: 2 });
    const opt = parsePathData(res.data);
    expect(opt).not.toBeNull();
    const arcs = toAbsoluteSegments(opt!).filter(s => s.type === 'A');
    expect(arcs.length).toBe(2);
    expect(arcs[0].values[3]).toBe(1);
    expect(arcs[0].values[4]).toBe(0);
    expect(arcs[1].values[3]).toBe(0);
    expect(arcs[1].values[4]).toBe(1);
  });
});

/**
 * PR-D: geometry-preserving path deepening. These assert the *observable*
 * effects of the simplification pass (H/V conversion, zero-length removal,
 * implied-closing-line removal, collinear coalescing) through `optimizePathData`,
 * and that the equivalence gate judges representation-only changes as equal.
 */
describe('safe-path-optimizer: geometry-preserving deepening (PR-D)', () => {
  const opt = (d: string, precision = 2) =>
    optimizePathData(d, { precision }).data;

  it('collapses a straight left-to-right run into a single H', () => {
    // Four collinear horizontal Ls → one H to the last x.
    expect(opt('M10 10L20 10L30 10L40 10')).toBe('M10 10H40');
  });

  it('uses V for vertical runs and H/V for axis-aligned Ls', () => {
    // Rectangle with axis-aligned Ls → H/V box.
    expect(opt('M0 0L10 0L10 10L0 10L0 0Z')).toBe('M0 0H10V10H0Z');
  });

  it('drops an explicit closing line that returns to the subpath start', () => {
    // The trailing L0 0 == start is implied by Z and must vanish.
    const out = opt('M0 0L10 0L10 10L0 0Z');
    expect(out).toBe('M0 0H10V10Z');
  });

  it('drops zero-length straight segments', () => {
    const out = opt('M5 5L5 5L15 5L15 5L15 15');
    expect(out).toBe('M5 5H15V15');
  });

  it('still rounds coordinates at the requested precision', () => {
    expect(opt('M1.234567 2.987654L20.111111 2.987654', 1)).toBe('M1.2 3H20.1');
  });

  it('representation-only rewrites are judged equivalent by the gate', () => {
    const tol = 0.02;
    // H form vs equivalent L form.
    expect(
      pathsEquivalent(
        parsePathData('M0 0H10')!,
        parsePathData('M0 0L10 0')!,
        tol
      )
    ).toBe(true);
    // Split collinear run vs a single segment.
    expect(
      pathsEquivalent(
        parsePathData('M0 0L5 0L10 0')!,
        parsePathData('M0 0L10 0')!,
        tol
      )
    ).toBe(true);
    // Spelled-out closing line vs implied Z.
    expect(
      pathsEquivalent(
        parsePathData('M0 0H10V10L0 0Z')!,
        parsePathData('M0 0H10V10Z')!,
        tol
      )
    ).toBe(true);
  });

  it('does NOT judge genuinely different geometry equivalent', () => {
    const tol = 0.02;
    // Same commands, different endpoint.
    expect(
      pathsEquivalent(
        parsePathData('M0 0L10 0')!,
        parsePathData('M0 0L10 1')!,
        tol
      )
    ).toBe(false);
    // Different arc sweep flag.
    expect(
      pathsEquivalent(
        parsePathData('M0 0A5 5 0 1 0 9 9')!,
        parsePathData('M0 0A5 5 0 1 1 9 9')!,
        tol
      )
    ).toBe(false);
  });

  it('every emitted optimization is equivalent and not longer (mixed corpus)', () => {
    const samples = [
      'M10 10L20 10L30 10L40 10',
      'M0 0L10 0L10 10L0 10L0 0Z',
      'M14.5806 3.62891H22V20.2741L14.5806 3.62891Z',
      'M3.41165 15.7708V10.557H2.04122V15.7708H3.41165Z',
      'M0 0C1.11111 1.11111 2.22222 2.22222 3.33333 3.33333',
      'M1 2A5 5 0 1 0 9 9A5 5 0 0 1 18 18Z',
    ];
    for (const s of samples) {
      for (const precision of [1, 2]) {
        const res = optimizePathData(s, { precision });
        expect(res.data.length).toBeLessThanOrEqual(s.length);
        const tol = 0.5 * Math.pow(10, -precision) + 1e-9;
        expect(
          pathsEquivalent(parsePathData(s)!, parsePathData(res.data)!, tol * 2)
        ).toBe(true);
      }
    }
  });
});

/**
 * ED-SVGER-2026-03 PR-F: the equivalence gate measures deviation with a
 * *Euclidean* point budget, not a per-axis budget. A per-axis test would admit
 * a point that moved the full budget on both axes at once (up to `sqrt(2)` times
 * the budget). These tests pin the Euclidean semantics and pin the emitted
 * geometry against an independent dense-polyline (Hausdorff-style) checker.
 */
describe('safe-path-optimizer: Euclidean geometry budget (PR-F)', () => {
  /** Densely sample a path to a polyline (curves flattened). */
  function samplePolyline(d: string, segments = 24): Array<[number, number]> {
    const segs = toAbsoluteSegments(parsePathData(d)!);
    const pts: Array<[number, number]> = [];
    let x = 0;
    let y = 0;
    let sx = 0;
    let sy = 0;
    const push = (px: number, py: number): void => {
      pts.push([px, py]);
    };
    for (const s of segs) {
      const v = s.values;
      if (s.type === 'M') {
        x = v[0];
        y = v[1];
        sx = x;
        sy = y;
        push(x, y);
      } else if (s.type === 'L') {
        x = v[0];
        y = v[1];
        push(x, y);
      } else if (s.type === 'H') {
        x = v[0];
        push(x, y);
      } else if (s.type === 'V') {
        y = v[0];
        push(x, y);
      } else if (s.type === 'C' || s.type === 'S') {
        const [x1, y1, x2, y2, nx, ny] = v;
        for (let k = 1; k <= segments; k++) {
          const u = k / segments;
          const a = (1 - u) ** 3;
          const b = 3 * (1 - u) ** 2 * u;
          const c = 3 * (1 - u) * u * u;
          const dd = u ** 3;
          push(
            a * x + b * x1 + c * x2 + dd * nx,
            a * y + b * y1 + c * y2 + dd * ny
          );
        }
        x = nx;
        y = ny;
      } else if (s.type === 'Q' || s.type === 'T') {
        const [x1, y1, nx, ny] = v;
        for (let k = 1; k <= segments; k++) {
          const u = k / segments;
          const a = (1 - u) ** 2;
          const b = 2 * (1 - u) * u;
          const c = u * u;
          push(a * x + b * x1 + c * nx, a * y + b * y1 + c * ny);
        }
        x = nx;
        y = ny;
      } else if (s.type === 'A') {
        x = v[5];
        y = v[6];
        push(x, y);
      } else if (s.type === 'Z') {
        x = sx;
        y = sy;
        push(x, y);
      }
    }
    return pts;
  }

  function pointSegDist(
    p: [number, number],
    a: [number, number],
    b: [number, number]
  ): number {
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len2 = dx * dx + dy * dy;
    let t = len2 > 0 ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
  }

  function directedHausdorff(
    A: Array<[number, number]>,
    B: Array<[number, number]>
  ): number {
    let max = 0;
    for (const p of A) {
      let min = Infinity;
      for (let i = 0; i < B.length - 1; i++) {
        min = Math.min(min, pointSegDist(p, B[i], B[i + 1]));
      }
      max = Math.max(max, min);
    }
    return max;
  }

  function hausdorff(a: string, b: string): number {
    const A = samplePolyline(a);
    const B = samplePolyline(b);
    return Math.max(directedHausdorff(A, B), directedHausdorff(B, A));
  }

  it('rejects a candidate that exceeds the budget on the diagonal', () => {
    // Per-axis each delta is within tol, but the Euclidean displacement
    // sqrt(tol^2+tol^2) > tol, so the Euclidean gate must reject it.
    const tol = 0.1;
    expect(
      pathsEquivalent(
        parsePathData('M0 0L10 10')!,
        parsePathData('M0 0L10.1 10.1')!,
        tol
      )
    ).toBe(false);
    // Within budget on the diagonal (<= tol Euclidean) is accepted.
    expect(
      pathsEquivalent(
        parsePathData('M0 0L10 10')!,
        parsePathData('M0 0L10.05 10.05')!,
        tol
      )
    ).toBe(true);
  });

  it('admits a correctly-rounded candidate (rounding is within budget)', () => {
    // A point whose rounded position lies within sqrt(2)*roundingEps must pass.
    const rE = 0.005; // precision 2
    const budget = 2 * rE + 1e-9;
    const res = optimizePathData('M12.003 13.1211L12.6083 12.8321H11.6591Z', {
      precision: 2,
      tolerance: budget,
    });
    // Either it changes (and stays within budget) or it is left as-is; it must
    // never emit geometry beyond the budget.
    if (res.changed) {
      expect(
        hausdorff('M12.003 13.1211L12.6083 12.8321H11.6591Z', res.data)
      ).toBeLessThanOrEqual(budget + 1e-6);
    }
  });

  it('never emits geometry beyond the stated budget (dense polyline check)', () => {
    const corpus = [
      'M6.44446 7.41309L15.6584 16.5866H6.76946L2 11.8381L6.44446 7.41309Z',
      'M12 22.461C17.523 22.461 22 17.984 22 12.461C22 6.938 17.523 2.461 12 2.461C6.477 2.461 2 6.938 2 12.461C2 17.984 6.477 22.461 12 22.461Z',
      'M10 10L20 10L30 10L40 10',
      'M0 0C1.11111 1.11111 2.22222 2.22222 3.33333 3.33333',
      'M1 2A5 5 0 1 0 9 9A5 5 0 0 1 18 18Z',
      'M3.41165 15.7708V10.557H2.04122V15.7708H3.41165Z',
    ];
    for (const d of corpus) {
      for (const precision of [1, 2]) {
        const budget = 2 * 0.5 * Math.pow(10, -precision) + 1e-9;
        const res = optimizePathData(d, { precision, tolerance: budget });
        if (res.changed) {
          expect(hausdorff(d, res.data)).toBeLessThanOrEqual(budget + 1e-6);
        }
      }
    }
  });

  it('does not accumulate rounding error along a long relative run', () => {
    // A long zig-zag where naive relative-delta rounding would drift far away
    // from the true vertices. Pre-rounding absolute coordinates keeps every
    // emitted vertex within the budget of the original.
    let d = 'M0 0';
    for (let i = 0; i < 200; i++) {
      const x = (i % 2 === 0 ? 1 : 0) + i * 0.1111;
      const y = 5 + i * 0.0137;
      d += `L${x.toFixed(4)} ${y.toFixed(4)}`;
    }
    const precision = 1;
    const budget = 2 * 0.5 * Math.pow(10, -precision) + 1e-9;
    const res = optimizePathData(d, { precision, tolerance: budget });
    expect(res.changed).toBe(true);
    // The far end must not have drifted by hundreds of accumulated steps.
    expect(hausdorff(d, res.data)).toBeLessThanOrEqual(budget + 1e-6);
  });
});
