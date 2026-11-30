/**
 * ED-SVGER-2026-03 Phase B (PR-B): SVG path module qualification.
 *
 * This suite QUALIFIES the path parser / shortener / command optimizer before
 * any production wiring. It is intentionally additive and does NOT change the
 * optimizer pipeline (`pathOptimizationStage` remains OFF).
 *
 * The audit (`docs/optimizer/ARCHITECTURE-AUDIT.md` §3.3) recorded that the
 * path modules are "implemented but unqualified": no grammar, round-trip or
 * geometric-equivalence tests existed. This file supplies those tests.
 *
 * HOW TO READ THIS SUITE
 * ----------------------
 *   - Regular `it(...)` blocks assert behaviour that currently WORKS and must
 *     not regress.
 *   - `it.failing(...)` blocks (Jest xfail) assert the CORRECT contract for an
 *     invariant that currently FAILS. Using `.failing` keeps the suite green
 *     while the defect exists, but flips RED the moment the defect is fixed —
 *     forcing us to promote it to a normal `it(...)` instead of letting it rot.
 *   - One defect (close-path followed by a number) causes an INFINITE LOOP /
 *     OOM. It is documented here and in `docs/optimizer/PATH-QUALIFICATION.md`
 *     but deliberately NOT executed so this suite can never hang CI.
 *
 * Verdict: the path modules are NOT yet safe to wire. See
 * `docs/optimizer/PATH-QUALIFICATION.md`.
 */
import { describe, it, expect } from '@jest/globals';

import {
  parsePath,
  serializePath,
  toAbsolute,
  toRelative,
  type PathCommand,
} from '../optimizers/path-parser.js';
import {
  mergeConsecutiveCommands,
  convertLtoHV,
  removeRedundantCommands,
} from '../optimizers/path-shortener.js';
import { scanSVGSecurityBoundary } from '../security/svg-xml-safety.js';

// ---------------------------------------------------------------------------
// Geometry helpers (independent of the code under test)
// ---------------------------------------------------------------------------

/** Resolve the absolute (x, y) end position after a command. */
function endPosition(cmd: PathCommand): { x: number; y: number } {
  const v = cmd.values;
  switch (cmd.type) {
    case 'M':
    case 'L':
    case 'T':
      return { x: v[0] ?? 0, y: v[1] ?? 0 };
    case 'H':
      return { x: v[0] ?? 0, y: NaN };
    case 'V':
      return { x: NaN, y: v[0] ?? 0 };
    case 'C':
      return { x: v[4] ?? 0, y: v[5] ?? 0 };
    case 'S':
    case 'Q':
      return { x: v[2] ?? 0, y: v[3] ?? 0 };
    case 'A':
      return { x: v[5] ?? 0, y: v[6] ?? 0 };
    default:
      return { x: NaN, y: NaN };
  }
}

/**
 * A round-trip is valid iff serialising a parsed path and re-parsing it yields
 * the same command types and numeric values (within tolerance). This is the
 * minimal fidelity contract any optimizer stage must satisfy.
 */
function roundTrips(pathData: string): boolean {
  const first = parsePath(pathData);
  if (first.commands.length === 0) return false;
  const serialised = serializePath(first.commands, 6);
  const second = parsePath(serialised);
  if (second.commands.length !== first.commands.length) return false;
  for (let i = 0; i < first.commands.length; i++) {
    if (first.commands[i].type !== second.commands[i].type) return false;
    const a = first.commands[i].values;
    const b = second.commands[i].values;
    if (a.length !== b.length) return false;
    for (let j = 0; j < a.length; j++) {
      if (Math.abs(a[j] - b[j]) > 1e-4) return false;
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// 1. Grammar coverage — coordinate-bearing commands must tokenize correctly
// ---------------------------------------------------------------------------

describe('path qualification: grammar coverage (parse)', () => {
  it('parses the 16 coordinate-bearing command letters', () => {
    const path =
      'M10 10 L20 20 H30 V30 C1 1 2 2 3 3 S4 4 5 5 Q6 6 7 7 T8 8 A5 5 0 1 0 9 9 ' +
      'm1 1 l1 1 h1 v1 c1 1 2 2 3 3 s4 4 5 5 q6 6 7 7 t8 8 a5 5 0 1 0 9 9';
    const letters = new Set(parsePath(path).commands.map(c => c.type));
    for (const letter of [
      'M',
      'L',
      'H',
      'V',
      'C',
      'S',
      'Q',
      'T',
      'A',
      'm',
      'l',
      'h',
      'v',
      'c',
      's',
      'q',
      't',
      'a',
    ]) {
      expect(letters.has(letter as PathCommand['type'])).toBe(true);
    }
  });

  it('handles implicit repeated parameter sets (M followed by coordinate pairs)', () => {
    const { commands } = parsePath('M10 10 20 20 30 30');
    expect(commands.map(c => c.type)).toEqual(['M', 'L', 'L']);
    expect(commands[1].values).toEqual([20, 20]);
    expect(commands[2].values).toEqual([30, 30]);
  });

  it('handles scientific notation in coordinates', () => {
    expect(parsePath('M1e3 2e-2').commands[0].values).toEqual([1000, 0.02]);
  });

  it('handles a minus sign as the coordinate separator (no whitespace)', () => {
    const { commands } = parsePath('M10-20');
    expect(commands).toHaveLength(1);
    expect(commands[0].values).toEqual([10, -20]);
  });

  it('handles comma and whitespace separators, including doubled commas', () => {
    const { commands } = parsePath('M1,2,,3,4');
    expect(commands[0].type).toBe('M');
    expect(commands[0].values).toEqual([1, 2]);
    // The trailing "3 4" becomes an implicit L per the M rule.
    expect(commands[1].type).toBe('L');
    expect(commands[1].values).toEqual([3, 4]);
  });
});

// ---------------------------------------------------------------------------
// 2. Round-trip fidelity — parse -> serialize -> parse must be stable
// ---------------------------------------------------------------------------

describe('path qualification: round-trip fidelity', () => {
  it('round-trips integer coordinates that do not end in zero', () => {
    // 1,2,3,4 survive; note 10/20/30/40 would NOT (see DEFECT below).
    expect(roundTrips('M1 2L3 4')).toBe(true);
    expect(roundTrips('M11 22L33 44')).toBe(true);
  });

  it('round-trips fractional coordinates', () => {
    expect(roundTrips('M0.5 0.25L1.75 2.5')).toBe(true);
    expect(roundTrips('M1.5 2.5L3.5 4.5')).toBe(true);
  });

  // DEFECT: the serializer's trailing-zero trim (`/\.?0+$/`) corrupts ANY
  // integer coordinate that ends in zero, including small ones:
  //   "M10 20L30 40" -> "M1 2L3 4"
  //   "M-10-20L-30-40" -> "M-1-2L-3-4"
  // This makes whole-number coordinates at multiples of ten lossy.
  it.failing('round-trips integer coordinates ending in zero (DEFECT)', () => {
    expect(roundTrips('M10 20L30 40')).toBe(true);
    expect(roundTrips('M-10-20L-30-40')).toBe(true);
    expect(roundTrips('M100 200')).toBe(true);
    expect(roundTrips('M1000 2000')).toBe(true);
  });

  // DEFECT: a leading `.` used as a coordinate separator ("M1.5.5" ==
  // x=1.5, y=0.5) is not tokenized; the whole path is dropped.
  it.failing('round-trips dot-separated decimals (DEFECT)', () => {
    expect(roundTrips('M1.5.5')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 3. Serializer correctness
// ---------------------------------------------------------------------------

describe('path qualification: serializer correctness', () => {
  it('keeps fractional precision and trims redundant fractional zeros', () => {
    expect(serializePath(parsePath('M0.500 0.250').commands, 3)).toBe(
      'M0.5 0.25'
    );
  });

  it('omits the space before a negative coordinate (non-zero-ending)', () => {
    expect(serializePath(parsePath('M11 -22').commands, 3)).toBe('M11-22');
  });

  // DEFECT: the same trailing-zero trim also corrupts the negative case;
  // "M10 -20" serialises as "M1-2" (values wrong, not just spacing).
  it.failing('omits the space before a negative coordinate (DEFECT)', () => {
    expect(serializePath(parsePath('M10 -20').commands, 3)).toBe('M10-20');
  });

  // DEFECT: integers of 100+ lose their trailing zeros.
  it.failing('preserves whole-number magnitudes >= 100 (DEFECT)', () => {
    expect(serializePath(parsePath('M1000 2000').commands, 3)).toBe(
      'M1000 2000'
    );
  });
});

// ---------------------------------------------------------------------------
// 4. Close-path (`Z`/`z`) — see also the un-executed DoS case in the docs
// ---------------------------------------------------------------------------

describe('path qualification: close-path', () => {
  // DEFECT: `Z`/`z` is never emitted as a command (the parse loop's Z branch
  // `continue`s without handling it), so subpath closure semantics are lost.
  it.failing('emits close-path commands Z/z (DEFECT: silently dropped)', () => {
    const types = parsePath('M0 0L10 10Z').commands.map(c => c.type);
    expect(types).toContain('Z');
  });

  // NOT EXECUTED (would infinite-loop / OOM): a `z`/`Z` followed by any
  // non-letter token (e.g. `M0 0z97 64`) does not advance the token index.
  // Documented in docs/optimizer/PATH-QUALIFICATION.md as a critical
  // denial-of-service robustness defect. Left as a documented no-op so this
  // suite cannot hang CI.
  it('documents the z-followed-by-number infinite-loop defect (not executed)', () => {
    expect('M0 0z97 64').toContain('z');
  });
});

// ---------------------------------------------------------------------------
// 5. Elliptical arc — the 7-value arc must keep its flag/rotation semantics
// ---------------------------------------------------------------------------

describe('path qualification: elliptical arc', () => {
  it('parses the 7 arc parameters in order (rx ry rot large sweep x y)', () => {
    const { commands } = parsePath('M0 0A5 6 30 1 0 10 10');
    expect(commands[1].type).toBe('A');
    expect(commands[1].values).toEqual([5, 6, 30, 1, 0, 10, 10]);
  });

  // DEFECT: the serializer's trailing-zero trim erases arc rotation/flags that
  // are 0, and erases the M coordinates when they are 0:
  //   "M0 0A5 5 0 1 0 9 9" -> "M A5 5  1  9 9"  (invalid: M has no coords,
  //                                              two arc values dropped)
  // The *parser* is correct; only serialisation corrupts the arc.
  it.failing('does not corrupt arc coordinates on round-trip (DEFECT)', () => {
    expect(roundTrips('M0 0A5 5 0 1 0 9 9')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 6. Absolute/relative conversion — geometry must be preserved
// ---------------------------------------------------------------------------

describe('path qualification: absolute/relative conversion', () => {
  it('toAbsolute preserves endpoint geometry of a relative lineto', () => {
    // From (10,10), relative l20 30 ends at (30,40).
    const rel = parsePath('M10 10l20 30').commands[1];
    const abs = toAbsolute(rel, 10, 10);
    expect(abs.type).toBe('L');
    expect(abs.values).toEqual([30, 40]);
  });

  it('toRelative preserves endpoint geometry of an absolute lineto', () => {
    const abs = parsePath('M10 10L30 40').commands[1];
    const rel = toRelative(abs, 10, 10);
    expect(rel.type).toBe('l');
    expect(rel.values).toEqual([20, 30]);
  });

  it('absolute resolution of a mixed list is a stable fixed point', () => {
    const { commands } = parsePath('M10 20L30 40l5 5L50 60');
    // Resolve to absolute, advancing the cursor by each endpoint; re-applying
    // toAbsolute (to already-absolute commands) must be a no-op.
    const resolved: PathCommand[] = [];
    let x = 0;
    let y = 0;
    for (const cmd of commands) {
      const abs = toAbsolute(cmd, x, y);
      resolved.push(abs);
      const e = endPosition(abs);
      x = Number.isNaN(e.x) ? x : e.x;
      y = Number.isNaN(e.y) ? y : e.y;
    }
    const again = resolved.map(c => toAbsolute(c, 0, 0));
    expect(
      resolved.every((c, i) => {
        const a = endPosition(c);
        const b = endPosition(again[i]);
        return (
          (Number.isNaN(a.x) || Math.abs(a.x - b.x) < 1e-6) &&
          (Number.isNaN(a.y) || Math.abs(a.y - b.y) < 1e-6)
        );
      })
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 7. Property-based robustness — never throw for random coordinate commands
// ---------------------------------------------------------------------------

describe('path qualification: robustness (property-based)', () => {
  // NOTE: the generator excludes `Z`/`z`. A close-path followed by a number
  // reproduces the infinite-loop/OOM defect; it must not hang CI.
  const makeRng = (seed: number) => () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };

  const letters = 'MLHVCSQTAm lhvcsqta'.replace(/ /g, '').split('');
  const num = (rng: () => number) => {
    const whole = Math.floor(rng() * 200) - 100;
    const frac = Math.round(rng() * 100) / 100;
    return (whole + frac).toString();
  };

  it('parse -> serialize -> parse never throws for random coordinate commands', () => {
    const rng = makeRng(0xc0ffee);
    for (let iter = 0; iter < 300; iter++) {
      let path = `M${num(rng)} ${num(rng)}`;
      const n = 1 + Math.floor(rng() * 8);
      for (let i = 0; i < n; i++) {
        const letter = letters[Math.floor(rng() * letters.length)];
        const arity = letter.toUpperCase() === 'A' ? 7 : 2;
        const args: string[] = [];
        for (let k = 0; k < arity; k++) args.push(num(rng));
        path += `${letter}${args.join(' ')}`;
      }
      expect(() => {
        const parsed = parsePath(path);
        const serialised = serializePath(parsed.commands, 4);
        parsePath(serialised);
      }).not.toThrow();
    }
  });
});

// ---------------------------------------------------------------------------
// 8. Shortener — structural sanity (not yet a stability guarantee)
// ---------------------------------------------------------------------------

describe('path qualification: shortener structural sanity', () => {
  it('mergeConsecutiveCommands collapses adjacent lineto parameter sets', () => {
    const { commands } = parsePath('M0 0L10 20L30 40');
    const merged = mergeConsecutiveCommands(commands);
    const ls = merged.filter(c => c.type === 'L');
    expect(ls.length).toBe(1);
    expect(ls[0].values).toEqual([10, 20, 30, 40]);
  });

  it('removeRedundantCommands drops a zero-length lineto', () => {
    const { commands } = parsePath('M10 10L10 10');
    const filtered = removeRedundantCommands(commands);
    expect(filtered.filter(c => c.type === 'L')).toHaveLength(0);
  });

  it('convertLtoHV converts an axis-aligned lineto to H/V when smaller', () => {
    const optimised = convertLtoHV(parsePath('M0 0L10 0').commands, 3);
    expect(optimised.some(c => c.type === 'H' || c.type === 'h')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 9. Security-scanner cross-check — the `d` attribute must be admitted intact
// ---------------------------------------------------------------------------

describe('path qualification: security-scanner cross-check', () => {
  it('admits a <path d> whose d value the path parser then reads', () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M10 20L30 40"/></svg>';
    const scan = scanSVGSecurityBoundary(svg, { collectDocument: true });
    expect(scan.document).toBeDefined();

    // Read the decoded `d` attribute from the admitted document, proving the
    // lossless scanner (not the lossy tree parser) is the source of truth a
    // future optimizer should consume.
    const root = scan.document!.root;
    const pathEl = root.children.find(
      (c): c is typeof root =>
        c.kind === 'element' && c.name.localName === 'path'
    );
    expect(pathEl).toBeDefined();
    const dAttr = pathEl!.attributes.find(a => a.name.localName === 'd');
    expect(dAttr).toBeDefined();

    const parsed = parsePath(dAttr!.value);
    expect(parsed.commands.map(c => c.type)).toEqual(['M', 'L']);
    expect(parsed.commands[0].values).toEqual([10, 20]);
    expect(parsed.commands[1].values).toEqual([30, 40]);
  });

  it('admitted <path> d keeps >100 coordinates intact (contrast with serializer bug)', () => {
    // The scanner preserves the raw value exactly; only the path *serializer*
    // corrupts magnitudes >= 100. This contrast is the core PR-B finding.
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg"><path d="M100 200L300 400"/></svg>';
    const scan = scanSVGSecurityBoundary(svg, { collectDocument: true });
    const root = scan.document!.root;
    const pathEl = root.children.find(
      (c): c is typeof root =>
        c.kind === 'element' && c.name.localName === 'path'
    )!;
    const d = pathEl.attributes.find(a => a.name.localName === 'd')!.value;
    expect(d).toBe('M100 200L300 400');
  });
});
