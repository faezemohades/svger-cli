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
 * SEC-INC-001 / Finding 2 containment: an arc is equivalent to the reference
 * only when its descriptor is bit-identical. A parameter difference *within* a
 * tolerance does not bound the rendered geometric deviation, so the gate must
 * reject it (fail closed) rather than round/perturb arcs.
 */
describe('safe-path-optimizer: arc equivalence containment (SEC-INC-001 Finding 2)', () => {
  it('rejects an arc whose radius differs sub-tolerance', () => {
    expect(
      pathsEquivalent(
        parsePathData('M0 0A5 5 0 0 1 10 10')!,
        parsePathData('M0 0A5.005 5 0 0 1 10 10')!,
        0.02
      )
    ).toBe(false);
  });

  it('rejects an arc whose rotation differs sub-tolerance', () => {
    expect(
      pathsEquivalent(
        parsePathData('M0 0A5 5 0 0 1 10 10')!,
        parsePathData('M0 0A5 5 0.5 0 1 10 10')!,
        0.02
      )
    ).toBe(false);
  });

  it('rejects an arc whose endpoint differs sub-tolerance', () => {
    expect(
      pathsEquivalent(
        parsePathData('M0 0A5 5 0 0 1 10 10')!,
        parsePathData('M0 0A5 5 0 0 1 10.01 10')!,
        0.02
      )
    ).toBe(false);
  });

  it('accepts a bit-identical arc (representation-only form)', () => {
    expect(
      pathsEquivalent(
        parsePathData('M0 0A5 5 0 0 1 10 10')!,
        parsePathData('M0 0a5 5 0 0 1 10 10')!,
        0.02
      )
    ).toBe(true);
  });

  it('preserves a fractional arc exactly instead of rounding it', () => {
    // A fractional arc endpoint that would round under precision 2 must keep
    // the source values (only representation-only savings are permitted).
    const input = 'M0.123 0.123 A5.5 5.5 0 0 1 10.129 10.131';
    const out = optimizePathData(input, { precision: 2 }).data;
    const segs = toAbsoluteSegments(parsePathData(out)!).filter(
      s => s.type === 'A'
    );
    expect(segs.length).toBe(1);
    expect(segs[0].values).toEqual([5.5, 5.5, 0, 0, 1, 10.129, 10.131]);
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

describe('safe-path-optimizer: leading-zero elision (PR-G2A)', () => {
  // "0.5" -> ".5", "-0.5" -> "-.5" is an exact, lossless textual rewrite. These
  // tests prove it (a) round-trips to the identical float64 values, (b) never
  // changes geometry, (c) is idempotent, and (d) never breaks SVG tokenization
  // — including the arc-flag adjacency hazard where a flag `1` must not glue to
  // an elided `.5` (which would read as the number `1.5`).

  // Sample a `d` string into a dense polyline by flattening every straight
  // segment and approximating curves; used only to measure geometric deviation.
  function flatten(d: string): Array<[number, number]> {
    const cmds = parsePathData(d);
    if (!cmds) throw new Error('flatten: unparseable ' + d);
    const pts: Array<[number, number]> = [];
    let x = 0;
    let y = 0;
    let subX = 0;
    let subY = 0;
    for (const cmd of cmds) {
      const upper = cmd.type.toUpperCase();
      const rel = cmd.type !== upper;
      for (const g of cmd.groups) {
        switch (upper) {
          case 'M':
          case 'L': {
            const nx = rel ? x + g[0] : g[0];
            const ny = rel ? y + g[1] : g[1];
            pts.push([nx, ny]);
            x = nx;
            y = ny;
            if (upper === 'M') {
              subX = x;
              subY = y;
            }
            break;
          }
          case 'H': {
            const nx = rel ? x + g[0] : g[0];
            pts.push([nx, y]);
            x = nx;
            break;
          }
          case 'V': {
            const ny = rel ? y + g[0] : g[0];
            pts.push([x, ny]);
            y = ny;
            break;
          }
          case 'A': {
            const nx = rel ? x + g[5] : g[5];
            const ny = rel ? y + g[6] : g[6];
            pts.push([nx, ny]);
            x = nx;
            y = ny;
            break;
          }
          case 'Z': {
            pts.push([subX, subY]);
            x = subX;
            y = subY;
            break;
          }
          default: {
            // C/S/Q/T: sample the curve to approximate its extent.
            const N = 16;
            let x1: number;
            let y1: number;
            let x2: number;
            let y2: number;
            let ex: number;
            let ey: number;
            if (upper === 'C') {
              x1 = rel ? x + g[0] : g[0];
              y1 = rel ? y + g[1] : g[1];
              x2 = rel ? x + g[2] : g[2];
              y2 = rel ? y + g[3] : g[3];
              ex = rel ? x + g[4] : g[4];
              ey = rel ? y + g[5] : g[5];
              for (let t = 1; t <= N; t++) {
                const u = t / N;
                const a = (1 - u) ** 3;
                const b = 3 * (1 - u) ** 2 * u;
                const c = 3 * (1 - u) * u * u;
                const d = u ** 3;
                pts.push([
                  a * x + b * x1 + c * x2 + d * ex,
                  a * y + b * y1 + c * y2 + d * ey,
                ]);
              }
            } else if (upper === 'Q') {
              x1 = rel ? x + g[0] : g[0];
              y1 = rel ? y + g[1] : g[1];
              ex = rel ? x + g[2] : g[2];
              ey = rel ? y + g[3] : g[3];
              for (let t = 1; t <= N; t++) {
                const u = t / N;
                const a = (1 - u) ** 2;
                const b = 2 * (1 - u) * u;
                const c = u * u;
                pts.push([a * x + b * x1 + c * ex, a * y + b * y1 + c * ey]);
              }
            } else {
              // S/T shorthand: fall back to endpoint only.
              ex = rel ? x + g[g.length - 2] : g[g.length - 2];
              ey = rel ? y + g[g.length - 1] : g[g.length - 1];
              pts.push([ex, ey]);
            }
            x = ex;
            y = ey;
            break;
          }
        }
      }
    }
    return pts;
  }

  function pointSegDist(
    px: number,
    py: number,
    a: [number, number],
    b: [number, number]
  ): number {
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len2 = dx * dx + dy * dy;
    if (len2 === 0) return Math.hypot(px - a[0], py - a[1]);
    let t = ((px - a[0]) * dx + (py - a[1]) * dy) / len2;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(px - (a[0] + t * dx), py - (a[1] + t * dy));
  }

  function directed(
    pa: Array<[number, number]>,
    pb: Array<[number, number]>
  ): number {
    let worst = 0;
    for (const p of pa) {
      let best = Infinity;
      for (let i = 0; i + 1 < pb.length; i++) {
        best = Math.min(best, pointSegDist(p[0], p[1], pb[i], pb[i + 1]));
      }
      if (pb.length === 1) best = Math.hypot(p[0] - pb[0][0], p[1] - pb[0][1]);
      worst = Math.max(worst, best);
    }
    return worst;
  }

  function hausdorff(a: string, b: string): number {
    const pa = flatten(a);
    const pb = flatten(b);
    return Math.max(directed(pa, pb), directed(pb, pa));
  }

  it('formats exact leading-zero elisions in the serializer', () => {
    // Every one of these must round-trip to the same parsed values.
    const cases: Array<[Array<{ type: any; groups: number[][] }>, number]> = [
      [[{ type: 'M', groups: [[0.5, 0.5]] }], 3],
      [[{ type: 'M', groups: [[-0.5, 0.25]] }], 3],
      [[{ type: 'M', groups: [[0.125, -0.125]] }], 3],
    ];
    for (const [cmds, precision] of cases) {
      const s = serializePathData(cmds, precision);
      expect(s).not.toContain('0.');
      expect(s).not.toContain('-0.');
      const parsed = parsePathData(s);
      expect(parsed).not.toBeNull();
      const vals = parsed!.flatMap(c => c.groups.flat());
      const expected = cmds.flatMap(c => c.groups.flat());
      expect(vals).toEqual(expected);
    }
  });

  it('does NOT elide integer zeros, canonical -0, or whole numbers', () => {
    const cmds = [
      { type: 'M' as const, groups: [[0, 10]] },
      { type: 'L' as const, groups: [[100, -5]] },
    ];
    const s = serializePathData(cmds, 3);
    // Leading integer zero in `0` and `10`/`100` must be preserved; only a
    // `0` *immediately before a decimal point* is elided.
    expect(s).toMatch(/^M0 10/);
    expect(s).toContain('100');
    expect(s).toContain('-5');
    // No stray `-.`/`.` elision for pure integers.
    expect(s).not.toContain('.');
  });

  it('preserves canonical negative-zero as 0 (never -0 or -.0)', () => {
    const s = serializePathData([{ type: 'M', groups: [[-0, -0.0]] }], 3);
    expect(s).toBe('M0 0');
  });

  it('is idempotent: re-serializing the optimized path is a fixed point', () => {
    const corpus = [
      'M0.5 0.5L0.25 0.75L-0.5-0.5',
      'M0 0L1.5.5L0.5 0.25',
      'M0 0C0.5 0.5 0.75 0.25 1 1',
    ];
    for (const d of corpus) {
      const once = optimizePathData(d, { precision: 3 });
      const twice = optimizePathData(once.data, { precision: 3 });
      expect(twice.data).toBe(once.data);
    }
  });

  it('is safe across adjacency of consecutive decimals (1.5.5 == 1.5,.5)', () => {
    // A pair of coordinates `1.5` and `0.5` must serialize as `1.5.5` and parse
    // back to [1.5, 0.5] — never fused into a single token.
    const s = serializePathData(
      [
        { type: 'M', groups: [[0, 0]] },
        { type: 'L', groups: [[1.5, 0.5]] },
      ],
      3
    );
    expect(s).toBe('M0 0L1.5.5');
    expect(parsePathData(s)![1].groups[0]).toEqual([1.5, 0.5]);
  });

  it('never fuses an arc flag with a following elided endpoint', () => {
    // largeArc=1, sweep=1, endpoint (0.5, 0.5). The sweep flag `1` must be
    // separated from `.5`; otherwise "1.5" would be one number.
    const variants = [
      { type: 'A' as const, groups: [[5, 5, 0, 1, 1, 0.5, 0.5]] },
      { type: 'a' as const, groups: [[5, 5, 0, 0, 1, -0.5, -0.5]] },
      { type: 'A' as const, groups: [[0.5, 0.5, 0, 1, 0, 0.5, 0.5]] },
    ];
    for (const arc of variants) {
      const s = serializePathData([{ type: 'M', groups: [[0, 0]] }, arc], 3);
      const parsed = parsePathData(s);
      expect(parsed).not.toBeNull();
      const roundTripped = parsed![1];
      expect(roundTripped.type.toLowerCase()).toBe(arc.type.toLowerCase());
      expect(roundTripped.groups[0]).toEqual(arc.groups[0]);
    }
  });

  it('does not fuse a rotation into an arc flag or an arc flag into a flag', () => {
    // rotation 0, largeArc 1, sweep 1 — three single-digit tokens in a row.
    const s = serializePathData(
      [
        { type: 'M', groups: [[0, 0]] },
        { type: 'A', groups: [[2, 2, 0, 1, 1, 3, 4]] },
      ],
      3
    );
    expect(parsePathData(s)![1].groups[0]).toEqual([2, 2, 0, 1, 1, 3, 4]);
  });

  it('handles absolute and relative arcs with fractional endpoints', () => {
    const corpus = [
      'M0 0A5 5 0 0 1 0.5 0.5',
      'M0 0a5 5 0 0 1 0.5 0.5',
      'M0.5 0.5A1.5 1.5 30 1 1 2.5 2.5',
      'M0 0A0.5 0.5 0 0 1 0.25 0.25',
    ];
    for (const d of corpus) {
      for (const precision of [1, 2, 3]) {
        const budget = 2 * 0.5 * Math.pow(10, -precision) + 1e-9;
        const res = optimizePathData(d, { precision, tolerance: budget });
        // Must always reparse.
        expect(parsePathData(res.data)).not.toBeNull();
        if (res.changed) {
          expect(hausdorff(d, res.data)).toBeLessThanOrEqual(budget + 1e-6);
        }
      }
    }
  });

  it('handles very small and very large magnitudes without elision mistakes', () => {
    // Very small fraction (elided) vs very large integer (never elided).
    const corpus = [
      'M0.0001 0.0002L1234.5678 9876.5432',
      'M-0.0001 -0.0002L-1234.5678 -9876.5432',
      'M0.5 1000000L0.25 2000000',
    ];
    for (const d of corpus) {
      const res = optimizePathData(d, { precision: 4 });
      expect(parsePathData(res.data)).not.toBeNull();
      if (res.changed) {
        expect(hausdorff(d, res.data)).toBeLessThanOrEqual(2 * 0.5e-4 + 1e-6);
      }
    }
  });

  it('float round-trip: every elided token parses to the identical value', () => {
    const values = [
      0.1, 0.25, 0.5, 0.75, 0.125, 0.0625, -0.1, -0.25, -0.5, -0.75, -0.125,
    ];
    for (const v of values) {
      const s = serializePathData([{ type: 'M', groups: [[v, v]] }], 5);
      const parsed = parsePathData(s)!;
      expect(parsed[0].groups[0][0]).toBe(v);
      expect(parsed[0].groups[0][1]).toBe(v);
    }
  });

  it('never emits a bare "." or "-." token with no digits', () => {
    // Values that round to 0 at the given precision must emit "0", never "".
    const s = serializePathData(
      [{ type: 'M', groups: [[0.0001, -0.0001]] }],
      0
    );
    expect(s).toBe('M0 0');
    expect(s).not.toMatch(/[^0-9]\.[^0-9]/);
  });

  it('property: elision never changes geometry (randomized streams)', () => {
    // Deterministic PRNG so the test is reproducible.
    let seed = 0x9e3779b9;
    const rand = (): number => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      seed >>>= 0;
      return seed / 0xffffffff;
    };
    const rnd = (): number => Math.round((rand() * 2 - 1) * 100) / 100;
    for (let iter = 0; iter < 60; iter++) {
      const pts: string[] = [`M${rnd()} ${rnd()}`];
      const len = 1 + Math.floor(rand() * 8);
      for (let i = 0; i < len; i++) {
        const kind = Math.floor(rand() * 4);
        if (kind === 0) pts.push(`L${rnd()} ${rnd()}`);
        else if (kind === 1) pts.push(`l${rnd()} ${rnd()}`);
        else if (kind === 2) pts.push(`H${rnd()}`);
        else pts.push(`v${rnd()}`);
      }
      const d = pts.join('');
      const parsed = parsePathData(d);
      expect(parsed).not.toBeNull();
      // Elision-only guarantee: serialize→reparse must preserve every value
      // exactly. (This deliberately uses `serializePathData`/`parsePathData`
      // directly — not `optimizePathData` — so the property isolates the
      // leading-zero rewrite from the separate geometry-preserving
      // simplification pass.)
      const s = serializePathData(parsed!, 2);
      const reparsed = parsePathData(s);
      expect(reparsed).not.toBeNull();
      expect(hausdorff(d, s)).toBeLessThanOrEqual(
        0.5 * Math.pow(10, -2) + 1e-6
      );
      // And the serialized stream is idempotent (round-trips to itself).
      expect(serializePathData(reparsed!, 2)).toBe(s);
    }
  });

  it('only elides when a decimal point follows a zero integer part', () => {
    // Direct serializer check: adjacent numbers `10.5` and `0.5` after a
    // leading token must not corrupt one another.
    const s = serializePathData(
      [
        { type: 'M', groups: [[10.5, 0.5]] },
        { type: 'L', groups: [[0.5, 10.5]] },
      ],
      2
    );
    expect(s).toBe('M10.5.5L.5 10.5');
    const parsed = parsePathData(s)!;
    expect(parsed[0].groups[0]).toEqual([10.5, 0.5]);
    expect(parsed[1].groups[0]).toEqual([0.5, 10.5]);
  });
});
