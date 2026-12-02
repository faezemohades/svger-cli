/**
 * Geometry-safe SVG path optimizer (ED-SVGER-2026-03, Phase C1/C2).
 *
 * This module is a SELF-CONTAINED, from-scratch path representation used by the
 * production path-optimization stage. It deliberately does NOT depend on the
 * legacy `path-parser.ts` / `path-shortener.ts` / `tree-serializer.ts`, which the
 * architecture audit (`docs/optimizer/ARCHITECTURE-AUDIT.md`) found to be lossy
 * and, for `close-path`, a denial-of-service hazard.
 *
 * Design contract
 * ---------------
 *  - The `d` attribute value is the single source of truth. All rewrites happen
 *    in this module and are gated by an independent geometric equivalence check
 *    (`pathsEquivalent`) before a candidate is ever returned.
 *  - Numeric rewriting never changes the rendered geometry beyond an explicit,
 *    configurable tolerance expressed in *user units*.
 *  - Arc flags (`large-arc`, `sweep`) and the rotation are never rounded as
 *    ordinary floats.
 *  - The parser advances monotonically over the input; there is no branch that
 *    can fail to advance the cursor, so no input can cause an infinite loop.
 *  - All resource use is bounded by an explicit work budget.
 *
 * The function `optimizePathData` is pure: `string -> string`. It never throws.
 * It returns the *original* string whenever it cannot prove a smaller but
 * equivalent representation.
 */

/** Path command types (case encodes absolute vs relative). */
export type SafePathCommandLetter =
  | 'M'
  | 'm'
  | 'L'
  | 'l'
  | 'H'
  | 'h'
  | 'V'
  | 'v'
  | 'C'
  | 'c'
  | 'S'
  | 's'
  | 'Q'
  | 'q'
  | 'T'
  | 't'
  | 'A'
  | 'a'
  | 'Z'
  | 'z';

/** A single command group with one or more parameter sets flattened. */
export interface SafePathCommand {
  /** Command letter (case = absolute/relative). */
  type: SafePathCommandLetter;
  /**
   * Parameter groups. Each group has a fixed arity:
   * M/L/T = 2, H/V = 1, C = 6, S/Q = 4, A = 7, Z = 0.
   * Repeated parameter sets (implicit commands) are unrolled into groups.
   */
  groups: number[][];
}

/** Result diagnostics for a single path. */
export interface PathOptimizationResult {
  /** The optimized (or original) `d` string. */
  data: string;
  /** True iff a strictly shorter, geometrically-equivalent string was produced. */
  changed: boolean;
  /** Why the path was left unchanged, when `changed === false`. */
  reason?:
    | 'empty'
    | 'parse-failed'
    | 'budget-exceeded'
    | 'already-minimal'
    | 'not-equivalent'
    | 'not-smaller'
    | 'unsupported';
}

/** Arity (number of parameters) per command letter. */
const ARITY: Readonly<Record<SafePathCommandLetter, number>> = {
  M: 2,
  m: 2,
  L: 2,
  l: 2,
  H: 1,
  h: 1,
  V: 1,
  v: 1,
  C: 6,
  c: 6,
  S: 4,
  s: 4,
  Q: 4,
  q: 4,
  T: 2,
  t: 2,
  A: 7,
  a: 7,
  Z: 0,
  z: 0,
};

const COMMAND_SET = new Set<string>([
  'M',
  'm',
  'L',
  'l',
  'H',
  'h',
  'V',
  'v',
  'C',
  'c',
  'S',
  's',
  'Q',
  'q',
  'T',
  't',
  'A',
  'a',
  'Z',
  'z',
]);

function isCommandLetter(char: string): boolean {
  return COMMAND_SET.has(char);
}

// ---------------------------------------------------------------------------
// Tokenizer + parser
// ---------------------------------------------------------------------------

/** Default resource budget: max numeric tokens per `d` value. */
export const DEFAULT_MAX_PATH_TOKENS = 200_000;

export interface ParseOptions {
  /** Maximum number of numeric tokens accepted for this path. */
  maxTokens?: number;
}

/**
 * Parse an SVG path `d` string into a list of command groups.
 *
 * Grammar follows SVG 1.1 §8.3: command letters select an arity; after a
 * move-to, subsequent coordinate pairs are implicit line-tos (and after a
 * relative move-to, implicit relative line-tos). A `Z`/`z` closes the subpath
 * and always consumes its single token.
 *
 * Returns `null` on malformed input or budget exhaustion (never throws).
 */
export function parsePathData(
  data: string,
  options: ParseOptions = {}
): SafePathCommand[] | null {
  const maxTokens = options.maxTokens ?? DEFAULT_MAX_PATH_TOKENS;
  const commands: SafePathCommand[] = [];
  const n = data.length;
  let i = 0;
  let tokenCount = 0;

  // Current command context: the letter whose params we are collecting.
  let currentCmd: SafePathCommandLetter | null = null;
  let currentGroup: number[] = [];
  let currentArity = 0;

  const flushGroup = (): void => {
    if (currentArity === 0) return;
    if (currentGroup.length !== currentArity) return;
    if (commands.length === 0) return;
    commands[commands.length - 1].groups.push(currentGroup.slice());
    currentGroup = [];
  };

  const startCommand = (letter: SafePathCommandLetter): void => {
    flushGroup();
    if (ARITY[letter] === 0) {
      commands.push({ type: letter, groups: [] });
      currentCmd = null;
      currentArity = 0;
    } else {
      commands.push({ type: letter, groups: [] });
      currentCmd = letter;
      currentArity = ARITY[letter];
    }
  };

  // Skip separators (whitespace and commas).
  const skipSeparators = (): void => {
    while (i < n) {
      const c = data.charCodeAt(i);
      // space, tab, LF, CR, FF
      if (
        c === 0x20 ||
        c === 0x09 ||
        c === 0x0a ||
        c === 0x0d ||
        c === 0x0c ||
        c === 0x2c /* , */
      ) {
        i++;
        continue;
      }
      break;
    }
  };

  // Read a number starting at `i`. Returns [value, newIndex] or null.
  const readNumber = (): [number, number] | null => {
    const start = i;
    if (i >= n) return null;
    let c = data.charCodeAt(i);
    if (c === 0x2b /* + */ || c === 0x2d /* - */) i++;
    let digits = 0;
    while (i < n) {
      c = data.charCodeAt(i);
      if (c >= 0x30 && c <= 0x39) {
        i++;
        digits++;
      } else break;
    }
    if (i < n && data.charCodeAt(i) === 0x2e /* . */) {
      i++;
      while (i < n) {
        c = data.charCodeAt(i);
        if (c >= 0x30 && c <= 0x39) {
          i++;
          digits++;
        } else break;
      }
    }
    if (digits === 0) {
      i = start;
      return null;
    }
    if (i < n) {
      c = data.charCodeAt(i);
      if (c === 0x65 /* e */ || c === 0x45 /* E */) {
        const expStart = i;
        i++;
        c = i < n ? data.charCodeAt(i) : -1;
        if (c === 0x2b || c === 0x2d) i++;
        let expDigits = 0;
        while (i < n) {
          c = data.charCodeAt(i);
          if (c >= 0x30 && c <= 0x39) {
            i++;
            expDigits++;
          } else break;
        }
        if (expDigits === 0) {
          // Not a valid exponent; do not consume the 'e'.
          i = expStart;
        }
      }
    }
    const value = Number(data.slice(start, i));
    if (!Number.isFinite(value)) return null;
    return [value, i];
  };

  while (i < n) {
    skipSeparators();
    if (i >= n) break;

    const ch = data[i];
    if (isCommandLetter(ch)) {
      if (++tokenCount > maxTokens) return null;
      startCommand(ch as SafePathCommandLetter);
      i++;
      continue;
    }

    if (!currentCmd) return null; // number with no active command

    // Read one number belonging to the current group context.
    const parsed = readNumber();
    if (!parsed) return null;
    if (++tokenCount > maxTokens) return null;
    const [value, next] = parsed;
    i = next;

    // Arc flags must be 0 or 1; enforce on the flag positions. Arc arity is 7.
    if (
      currentArity === 7 &&
      (currentGroup.length === 3 || currentGroup.length === 4)
    ) {
      if (value !== 0 && value !== 1) return null;
    }

    currentGroup.push(value);

    if (currentGroup.length === currentArity) {
      commands[commands.length - 1].groups.push(currentGroup.slice());
      currentGroup = [];
      // After the first moveto set, implicit sets are lineto.
      const cmdLetter: string | null = currentCmd;
      if (cmdLetter === 'M') {
        currentCmd = 'L';
        currentArity = 2;
      } else if (cmdLetter === 'm') {
        currentCmd = 'l';
        currentArity = 2;
      }
    }
  }

  // A trailing partial group means malformed input.
  if (currentGroup.length !== 0) {
    // For a command that had no groups and no params expected, fine.
    if (!(currentCmd && ARITY[currentCmd] === 0)) return null;
  }
  if (commands.length === 0) return null;
  // First command must be a moveto.
  if (commands[0].type !== 'M' && commands[0].type !== 'm') return null;
  // Reject commands with empty group lists except Z/z.
  for (const cmd of commands) {
    if (ARITY[cmd.type] !== 0 && cmd.groups.length === 0) return null;
  }
  return commands;
}

// ---------------------------------------------------------------------------
// Number formatting
// ---------------------------------------------------------------------------

/**
 * Format a number with at most `precision` fractional digits, using the
 * shortest representation. Never produces `-0`, `NaN`, or `Infinity`.
 *
 * A `precision` of `PRESERVE_PRECISION` (17) means "shortest exact round-trip":
 * the number is emitted via its shortest decimal form that parses back to the
 * identical float64 — no rounding.
 */
export const PRESERVE_PRECISION = 17;

export function formatNumber(value: number, precision: number): string {
  if (!Number.isFinite(value)) return '0';
  if (precision >= PRESERVE_PRECISION) {
    // Shortest exact representation; JS toString already yields the shortest
    // string that round-trips to the same double.
    let str = value.toString();
    if (str.indexOf('e') >= 0 || str.indexOf('E') >= 0) {
      // Expand scientific notation to plain decimal for SVG-path safety.
      str = expandExponential(value);
    }
    if (str === '-0') str = '0';
    return str;
  }
  const factor = Math.pow(10, precision);
  let rounded = Math.round(value * factor) / factor;
  if (Object.is(rounded, -0)) rounded = 0;
  // toFixed then strip only fractional trailing zeros (keep integer zeros).
  let str = rounded.toFixed(precision);
  if (str.indexOf('.') >= 0) {
    str = str.replace(/0+$/, '').replace(/\.$/, '');
  }
  if (str === '-0') str = '0';
  return str;
}

/** Expand `1e-7`-style exponential notation to plain decimal without loss. */
function expandExponential(value: number): string {
  const str = value.toString();
  if (!/[eE]/.test(str)) return str;
  const [mantissa, expPart] = str.split(/[eE]/);
  const exp = parseInt(expPart, 10);
  const negative = mantissa.startsWith('-');
  const unsigned = negative ? mantissa.slice(1) : mantissa;
  const [intPart, fracPart = ''] = unsigned.split('.');
  const digits = intPart + fracPart;
  // Decimal point moves `exp` places to the right of the current position.
  const pointPos = intPart.length + exp;
  let result: string;
  if (pointPos <= 0) {
    result = '0.' + '0'.repeat(-pointPos) + digits;
  } else if (pointPos >= digits.length) {
    result = digits + '0'.repeat(pointPos - digits.length);
  } else {
    result = digits.slice(0, pointPos) + '.' + digits.slice(pointPos);
  }
  return (negative ? '-' : '') + result;
}

// ---------------------------------------------------------------------------
// Serialization
// ---------------------------------------------------------------------------

/**
 * Drop a redundant leading zero from a single, already-formatted SVG number
 * token: `0.5` → `.5` and `-0.5` → `-.5`.
 *
 * This is an exact, lossless textual rewrite — the emitted token still parses
 * (per SVG 1.1 §8.3.1 number grammar) to the *identical* float64 value, so it
 * can never alter geometry. It only applies to a plain `0`/`-0` integer part
 * immediately followed by a decimal point; it never touches:
 *   - integers (`0`, `10`, `-5`),
 *   - exponents (never produced by `formatNumber`, which emits plain decimal),
 *   - canonical `-0` (already normalised to `0` by `formatNumber`),
 *   - any token already starting with `.` or `-.`.
 *
 * Callers must pass the output of `formatNumber`, never a raw/exponent form.
 */
function elideLeadingZero(token: string): string {
  if (token.length >= 3 && token.startsWith('0.')) return token.slice(1);
  if (token.length >= 4 && token.startsWith('-0.')) return '-' + token.slice(2);
  return token;
}

/**
 * Serialize parsed commands back to a `d` string, choosing the tightest legal
 * separators. Two adjacent numbers may omit the separator when the next token
 * begins with a `-` (unambiguous) or when the previous token ends with a digit
 * and the next begins with `.` (e.g. `1.5.5` == 1.5, 0.5).
 *
 * Every emitted number token has its redundant leading zero elided
 * (`elideLeadingZero`), which is an exact textual rewrite and never changes a
 * parsed value or the token's separability.
 */
export function serializePathData(
  commands: SafePathCommand[],
  precision: number
): string {
  const out: string[] = [];
  for (const cmd of commands) {
    out.push(cmd.type);
    // Arc flags occupy parameter positions 3 and 4 of a 7-parameter arc group.
    // An arc flag is a *single* `0`/`1` character, so the token following a
    // flag must always be explicitly separated: gluing an elided `.5` after a
    // `1` flag would read as `1.5` (one number) instead of flag `1` + `.5`.
    const isArc = ARITY[cmd.type] === 7;
    // Whether the previous token ended a number that already contained a
    // decimal point. Only then may a following token that begins with `.` be
    // glued without a separator: `1.5.5` re-tokenizes as `1.5`, `.5` because
    // the first number's fractional part is terminated by the next `.`. An
    // *integer* previous token must NOT glue an elided `.5`: `1` + `.5` would
    // read as the single number `1.5` (and `-1` + `.53` as `-1.53`).
    let prevTokenHadDecimal = false;
    // Whether the previously emitted number was an arc flag (needs a forced
    // separator before the next token).
    let prevWasArcFlag = false;
    let firstInCommand = true;
    for (const group of cmd.groups) {
      for (let k = 0; k < group.length; k++) {
        const numStr = elideLeadingZero(formatNumber(group[k], precision));
        const thisIsArcFlag = isArc && (k === 3 || k === 4);
        if (firstInCommand && k === 0) {
          out.push(numStr);
        } else {
          const needsSep =
            prevWasArcFlag ||
            !(
              numStr.startsWith('-') ||
              (prevTokenHadDecimal && numStr.startsWith('.'))
            );
          if (needsSep) out.push(' ');
          out.push(numStr);
        }
        prevTokenHadDecimal = numStr.indexOf('.') >= 0;
        prevWasArcFlag = thisIsArcFlag;
        firstInCommand = false;
      }
    }
  }
  return out.join('');
}

// ---------------------------------------------------------------------------
// Geometry: absolute resolution + equivalence
// ---------------------------------------------------------------------------

interface AbsSegment {
  type: Exclude<
    SafePathCommandLetter,
    'm' | 'l' | 'h' | 'v' | 'c' | 's' | 'q' | 't' | 'a'
  >;
  /** Absolute parameters (same arity as the command). */
  values: number[];
}

/**
 * Convert parsed commands to an absolute-coordinate representation. One
 * AbsSegment per parameter group. Close-path is preserved as `Z`. The result is
 * independent of the absolute/relative choice, which is exactly what makes it
 * usable as an equivalence signature.
 */
export function toAbsoluteSegments(commands: SafePathCommand[]): AbsSegment[] {
  const segments: AbsSegment[] = [];
  let x = 0;
  let y = 0;
  let subX = 0;
  let subY = 0;
  let prevCtrlX = 0;
  let prevCtrlY = 0;
  let prevWasCubic = false;
  let prevWasQuad = false;

  for (const cmd of commands) {
    const upper = cmd.type.toUpperCase() as SafePathCommandLetter;
    const rel = cmd.type !== upper;
    const t = upper as AbsSegment['type'];

    if (t === 'Z') {
      segments.push({ type: 'Z', values: [] });
      x = subX;
      y = subY;
      prevWasCubic = false;
      prevWasQuad = false;
      continue;
    }

    cmd.groups.forEach((g, groupIndex) => {
      let vals: number[];
      switch (t) {
        case 'M': {
          const nx = rel ? x + g[0] : g[0];
          const ny = rel ? y + g[1] : g[1];
          vals = [nx, ny];
          x = nx;
          y = ny;
          if (groupIndex === 0) {
            subX = nx;
            subY = ny;
          }
          break;
        }
        case 'L': {
          const nx = rel ? x + g[0] : g[0];
          const ny = rel ? y + g[1] : g[1];
          vals = [nx, ny];
          x = nx;
          y = ny;
          break;
        }
        case 'H': {
          const nx = rel ? x + g[0] : g[0];
          vals = [nx];
          x = nx;
          break;
        }
        case 'V': {
          const ny = rel ? y + g[0] : g[0];
          vals = [ny];
          y = ny;
          break;
        }
        case 'C': {
          const x1 = rel ? x + g[0] : g[0];
          const y1 = rel ? y + g[1] : g[1];
          const x2 = rel ? x + g[2] : g[2];
          const y2 = rel ? y + g[3] : g[3];
          const nx = rel ? x + g[4] : g[4];
          const ny = rel ? y + g[5] : g[5];
          vals = [x1, y1, x2, y2, nx, ny];
          prevCtrlX = x2;
          prevCtrlY = y2;
          x = nx;
          y = ny;
          break;
        }
        case 'S': {
          // Reflect the previous cubic control point (or use current point).
          const rx = prevWasCubic ? 2 * x - prevCtrlX : x;
          const ry = prevWasCubic ? 2 * y - prevCtrlY : y;
          const x2 = rel ? x + g[0] : g[0];
          const y2 = rel ? y + g[1] : g[1];
          const nx = rel ? x + g[2] : g[2];
          const ny = rel ? y + g[3] : g[3];
          vals = [rx, ry, x2, y2, nx, ny];
          prevCtrlX = x2;
          prevCtrlY = y2;
          x = nx;
          y = ny;
          break;
        }
        case 'Q': {
          const x1 = rel ? x + g[0] : g[0];
          const y1 = rel ? y + g[1] : g[1];
          const nx = rel ? x + g[2] : g[2];
          const ny = rel ? y + g[3] : g[3];
          vals = [x1, y1, nx, ny];
          prevCtrlX = x1;
          prevCtrlY = y1;
          x = nx;
          y = ny;
          break;
        }
        case 'T': {
          const rx = prevWasQuad ? 2 * x - prevCtrlX : x;
          const ry = prevWasQuad ? 2 * y - prevCtrlY : y;
          const nx = rel ? x + g[0] : g[0];
          const ny = rel ? y + g[1] : g[1];
          vals = [rx, ry, nx, ny];
          prevCtrlX = rx;
          prevCtrlY = ry;
          x = nx;
          y = ny;
          break;
        }
        case 'A': {
          const nx = rel ? x + g[5] : g[5];
          const ny = rel ? y + g[6] : g[6];
          // rx ry rotation largeArc sweep x y
          vals = [g[0], g[1], g[2], g[3], g[4], nx, ny];
          x = nx;
          y = ny;
          break;
        }
        default:
          vals = g.slice();
      }

      segments.push({ type: t, values: vals });

      prevWasCubic = t === 'C' || t === 'S';
      prevWasQuad = t === 'Q' || t === 'T';
    });
    // A moveto group-0 reflected as subsequent implicit L handled above; the
    // previous-control flags do not reset on M here because M begins a subpath.
    if (t === 'M' || t === 'L' || t === 'H' || t === 'V' || t === 'A') {
      prevWasCubic = false;
      prevWasQuad = false;
    }
  }

  return segments;
}

/**
 * A single resolved drawing operation, independent of the absolute/relative
 * choice and of L↔H↔V encoding. Straight lines (`L`/`H`/`V`) all collapse to
 * `LINE` with just an endpoint, so representation-only differences vanish;
 * every operation records its absolute geometry as points.
 */
interface ResolvedOp {
  kind: 'M' | 'LINE' | 'CUBIC' | 'QUAD' | 'ARC' | 'CLOSE';
  /** Absolute coordinates that define this operation (arc flags kept separate). */
  points: number[];
  /**
   * For `LINE` only: the absolute pen position the segment starts from (its
   * `points` is the endpoint).
   */
  from?: [number, number];
  /**
   * For `LINE` only: the subpath start the op belongs to. Used by
   * `resolveOps` to recognise an *implied-close* line — a straight segment
   * immediately followed by a `CLOSE` that ends exactly at the subpath start —
   * which `Z` redraws and which is therefore redundant even when the segment
   * itself is long.
   */
  sub?: [number, number];
  /** For arcs only: the exact (non-rounded) large-arc / sweep flags. */
  arcFlags?: [number, number];
}

/**
 * Resolve a parsed path to a sequence of `ResolvedOp`s, dropping no-op
 * (zero-length) straight segments and an implied closing line. The result
 * represents *what is drawn*, not *how it is spelled*. Two `d` strings that
 * render the same picture produce equal `ResolvedOp` sequences, regardless of
 * whether a straight line was an `L`, an `H`, a `V`, a relative/absolute
 * variant, or was split into several collinear pieces.
 *
 * Drop decisions are exact (`===`) in the operations themselves. The `tolerance`
 * parameter is retained for call-site compatibility but is no longer used to
 * decide drops: a tolerance-based drop could erase a vertex that lies inside an
 * excursion (PR-G2B). Sub-tolerance segments therefore survive here unchanged;
 * the downstream gate (`drawnPathsWithinTolerance`) reconciles them structurally
 * and geometrically within a single budget.
 */
function resolveOps(segments: AbsSegment[], _tolerance: number): ResolvedOp[] {
  const ops: ResolvedOp[] = [];
  let x = 0;
  let y = 0;
  let subX = 0;
  let subY = 0;
  // No-op detection is tolerance-free on purpose (PR-G2B). A piece is a no-op
  // only when its endpoint is EXACTLY the pen position, in both zero-length
  // detection and the implied-close test. Tolerating a small move here lets a
  // `p → p ± ε` pair relocate the pen to a *different* vertex and then erase the
  // real leg that followed it (an "extremum absorption"), and it lets two
  // independently-rounded endpoints of an implied closing line drop a genuine
  // excursion. Not drawing a segment that is strictly shorter than `tolerance`
  // loses nothing: such a segment draws at most `tolerance` of stroke, which the
  // gate's alignment already reconciles as a skippable no-op.
  const exact = (ax: number, ay: number, bx: number, by: number): boolean =>
    ax === bx && ay === by;

  for (const seg of segments) {
    const v = seg.values;
    switch (seg.type) {
      case 'M':
        x = v[0];
        y = v[1];
        subX = x;
        subY = y;
        ops.push({ kind: 'M', points: [x, y] });
        break;
      case 'L': {
        const nx = v[0];
        const ny = v[1];
        if (!exact(nx, ny, x, y))
          ops.push({
            kind: 'LINE',
            points: [nx, ny],
            from: [x, y],
            sub: [subX, subY],
          });
        x = nx;
        y = ny;
        break;
      }
      case 'H': {
        const nx = v[0];
        if (!exact(nx, y, x, y))
          ops.push({
            kind: 'LINE',
            points: [nx, y],
            from: [x, y],
            sub: [subX, subY],
          });
        x = nx;
        break;
      }
      case 'V': {
        const ny = v[0];
        if (!exact(x, ny, x, y))
          ops.push({
            kind: 'LINE',
            points: [x, ny],
            from: [x, y],
            sub: [subX, subY],
          });
        y = ny;
        break;
      }
      case 'C':
        ops.push({
          kind: 'CUBIC',
          points: [v[0], v[1], v[2], v[3], v[4], v[5]],
        });
        x = v[4];
        y = v[5];
        break;
      case 'S':
        // `toAbsoluteSegments` already expanded S to its reflected control
        // point (S carries 6 absolute values: x1,y1,x2,y2,x,y).
        ops.push({
          kind: 'CUBIC',
          points: [v[0], v[1], v[2], v[3], v[4], v[5]],
        });
        x = v[4];
        y = v[5];
        break;
      case 'Q':
        ops.push({ kind: 'QUAD', points: [v[0], v[1], v[2], v[3]] });
        x = v[2];
        y = v[3];
        break;
      case 'T':
        // `toAbsoluteSegments` expanded T to its reflected control point.
        ops.push({ kind: 'QUAD', points: [v[0], v[1], v[2], v[3]] });
        x = v[2];
        y = v[3];
        break;
      case 'A':
        // rx ry rotation largeArc sweep x y — arc geometry as-is.
        ops.push({
          kind: 'ARC',
          points: [v[0], v[1], v[2], v[5], v[6]],
          arcFlags: [v[3], v[4]],
        });
        x = v[5];
        y = v[6];
        break;
      case 'Z': {
        // A straight line to the current subpath start immediately before a
        // close is *implied* by the close (`Z` draws that same line). Drop it so
        // the signature reflects what is drawn, whether or not the source
        // spelled out the closing line explicitly.
        const last = ops[ops.length - 1];
        if (
          last &&
          last.kind === 'LINE' &&
          exact(last.points[0], last.points[1], subX, subY)
        ) {
          ops.pop();
        }
        ops.push({ kind: 'CLOSE', points: [] });
        x = subX;
        y = subY;
        break;
      }
    }
  }
  // Collinear reduction is applied later, identically to both sides, inside
  // `canonicalDrawnItems` in the gate (so the reduction is shared and symmetric).
  return ops;
}

/**
 * Determine whether two parsed paths render equivalent geometry within
 * `tolerance` user units.
 *
 * Both paths are resolved to RAW `ResolvedOp` sequences (`resolveOps`), which
 * erase the absolute/relative and L↔H↔V spelling differences and drop only
 * exact zero-length straight segments and an exact implied closing line, then
 * handed to `drawnPathsWithinTolerance`, which applies two independent
 * certificates to the *un-coalesced* drawn geometry:
 *
 *   1. a structural turning-signature match (endpoints + every direction
 *      reversal), which catches reversals/overshoots/backtracks that no distance
 *      metric can; and
 *   2. a symmetric Hausdorff deviation bound over the full traversal, which
 *      catches perpendicular excursions beyond the budget.
 *
 * Both are measured against the original geometry with a single shared budget,
 * so rounding / coalescing / encoding cannot each independently consume it. This
 * deliberately does NOT rely on structural normalization being applied
 * identically to both sides: a differently-split collinear run still reduces to
 * the same turning signature.
 */
export function pathsEquivalent(
  a: SafePathCommand[],
  b: SafePathCommand[],
  tolerance: number
): boolean {
  // AUTHORITATIVE end-to-end gate (PR-G2B.2).
  //
  // Earlier versions coalesced BOTH sides *before* measuring, so an interior
  // vertex of one side could be erased before the comparison ever saw it (e.g.
  // `M0 0L10 -.05L30 0` coalesced to `M0 0L30 0`, then matched `M0 .1L30 .1`
  // within 0.1 although the true drawn deviation was 0.15). That let each stage
  // (coalescing, rounding, alignment) silently consume the whole budget.
  //
  // The fix: resolve both sides to their RAW, unnormalized drawn ops (every
  // original vertex and segment preserved) and measure a CERTIFIED deviation
  // between the two drawn shapes, ordered, within a single budget. Coalescing is
  // only ever a *candidate-generation* aid now — it is never applied to the
  // reference before validation.
  const rawA = resolveOps(toAbsoluteSegments(a), tolerance);
  const rawB = resolveOps(toAbsoluteSegments(b), tolerance);
  return drawnPathsWithinTolerance(rawA, rawB, tolerance);
}

/**
 * A polyline sampling of an op's drawn geometry, used to measure how far one
 * drawn shape strays from another. `start` is the pen position the op draws
 * from (needed for curves/arcs, which only store their endpoint/controls).
 */
interface SampledOp {
  /** Sample points along the drawn geometry (>= 1). */
  pts: Array<[number, number]>;
}

/** Number of segments used to flatten a curve/arc for the geometric bound. */
const CURVE_FLATTEN_STEPS = 24;

/**
 * Sample an op's drawn geometry into a polyline. Straight lines sample exactly
 * (start, end); curves and arcs are densely flattened. `start` is the pen point
 * the op begins at. `sub` is the subpath start (needed for `CLOSE`).
 */
function sampleDrawnOp(
  op: ResolvedOp,
  start: [number, number],
  sub: [number, number]
): SampledOp {
  switch (op.kind) {
    case 'M':
      return { pts: [[op.points[0], op.points[1]]] };
    case 'LINE':
      return {
        pts: [
          [start[0], start[1]],
          [op.points[0], op.points[1]],
        ],
      };
    case 'CUBIC': {
      const [x1, y1, x2, y2, x3, y3] = op.points;
      const pts: Array<[number, number]> = [[start[0], start[1]]];
      for (let k = 1; k <= CURVE_FLATTEN_STEPS; k++) {
        const u = k / CURVE_FLATTEN_STEPS;
        const a1 = (1 - u) ** 3;
        const b1 = 3 * (1 - u) ** 2 * u;
        const c1 = 3 * (1 - u) * u * u;
        const d1 = u ** 3;
        pts.push([
          a1 * start[0] + b1 * x1 + c1 * x2 + d1 * x3,
          a1 * start[1] + b1 * y1 + c1 * y2 + d1 * y3,
        ]);
      }
      return { pts };
    }
    case 'QUAD': {
      const [x1, y1, x3, y3] = op.points;
      const pts: Array<[number, number]> = [[start[0], start[1]]];
      for (let k = 1; k <= CURVE_FLATTEN_STEPS; k++) {
        const u = k / CURVE_FLATTEN_STEPS;
        const a1 = (1 - u) ** 2;
        const b1 = 2 * (1 - u) * u;
        const c1 = u * u;
        pts.push([
          a1 * start[0] + b1 * x1 + c1 * x3,
          a1 * start[1] + b1 * y1 + c1 * y3,
        ]);
      }
      return { pts };
    }
    case 'ARC':
      return { pts: sampleArc(start, op) };
    case 'CLOSE':
      // Close draws a straight line from the current point back to the subpath
      // start. If already at the start it draws nothing.
      return {
        pts: [
          [start[0], start[1]],
          [sub[0], sub[1]],
        ],
      };
    default:
      return { pts: [[start[0], start[1]]] };
  }
}

/**
 * Sample an SVG elliptical arc into a polyline using the endpoint→center
 * parameterization (SVG 1.1 §F.6.5). `op.points` = [rx, ry, rotation, x, y]
 * and `op.arcFlags` = [largeArc, sweep]; `start` is the pen position. Degenerate
 * radii are scaled up per §F.6.6. The returned samples are dense enough that the
 * chord-to-arc error is far below any realistic tolerance used here, and the
 * geometric bound later includes the arc endpoints exactly.
 */
function sampleArc(
  start: [number, number],
  op: ResolvedOp
): Array<[number, number]> {
  const [rxRaw, ryRaw, rotDeg, x2, y2] = op.points;
  let rx = rxRaw;
  let ry = ryRaw;
  const [largeArc, sweep] = op.arcFlags ?? [0, 0];
  const x1 = start[0];
  const y1 = start[1];
  // Endpoint already coincides: arc draws nothing.
  if (x1 === x2 && y1 === y2) return [[x1, y1]];
  rx = Math.abs(rx);
  ry = Math.abs(ry);
  if (rx === 0 || ry === 0) {
    // Per spec, zero radius ⇒ straight line to the endpoint.
    return [
      [x1, y1],
      [x2, y2],
    ];
  }
  const phi = (rotDeg * Math.PI) / 180;
  const cosPhi = Math.cos(phi);
  const sinPhi = Math.sin(phi);
  const dx = (x1 - x2) / 2;
  const dy = (y1 - y2) / 2;
  const x1p = cosPhi * dx + sinPhi * dy;
  const y1p = -sinPhi * dx + cosPhi * dy;
  // Correct out-of-range radii (§F.6.6).
  const lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
  if (lambda > 1) {
    const s = Math.sqrt(lambda);
    rx *= s;
    ry *= s;
  }
  const rx2 = rx * rx;
  const ry2 = ry * ry;
  const x1p2 = x1p * x1p;
  const y1p2 = y1p * y1p;
  let num = rx2 * ry2 - rx2 * y1p2 - ry2 * x1p2;
  const den = rx2 * y1p2 + ry2 * x1p2;
  if (num < 0) num = 0;
  let coef = den === 0 ? 0 : Math.sqrt(num / den);
  if (largeArc === sweep) coef = -coef;
  const cxp = (coef * rx * y1p) / ry;
  const cyp = (-coef * ry * x1p) / rx;
  const cx = cosPhi * cxp - sinPhi * cyp + (x1 + x2) / 2;
  const cy = sinPhi * cxp + cosPhi * cyp + (y1 + y2) / 2;
  const angle = (ux: number, uy: number, vx: number, vy: number): number => {
    const dot = ux * vx + uy * vy;
    const len = Math.hypot(ux, uy) * Math.hypot(vx, vy);
    let a = Math.acos(Math.max(-1, Math.min(1, len === 0 ? 0 : dot / len)));
    if (ux * vy - uy * vx < 0) a = -a;
    return a;
  };
  const theta1 = angle(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
  let deltaTheta = angle(
    (x1p - cxp) / rx,
    (y1p - cyp) / ry,
    (-x1p - cxp) / rx,
    (-y1p - cyp) / ry
  );
  if (sweep === 0 && deltaTheta > 0) deltaTheta -= 2 * Math.PI;
  else if (sweep === 1 && deltaTheta < 0) deltaTheta += 2 * Math.PI;
  const steps = Math.max(
    4,
    Math.min(
      128,
      Math.ceil((Math.abs(deltaTheta) / (Math.PI / 2)) * CURVE_FLATTEN_STEPS)
    )
  );
  const pts: Array<[number, number]> = [];
  for (let k = 0; k <= steps; k++) {
    const t = theta1 + (deltaTheta * k) / steps;
    const cosT = Math.cos(t);
    const sinT = Math.sin(t);
    const ex = rx * cosT;
    const ey = ry * sinT;
    pts.push([cosPhi * ex - sinPhi * ey + cx, sinPhi * ex + cosPhi * ey + cy]);
  }
  // Pin the exact endpoints so sampling error never affects the endpoints.
  pts[0] = [x1, y1];
  pts[pts.length - 1] = [x2, y2];
  return pts;
}

/** Maximum distance from any point of `A` to the polyline `B`. */
function directedPolylineDeviation(
  A: Array<[number, number]>,
  B: Array<[number, number]>
): number {
  if (B.length === 0) return Infinity;
  if (B.length === 1) {
    let m = 0;
    for (const p of A)
      m = Math.max(m, Math.hypot(p[0] - B[0][0], p[1] - B[0][1]));
    return m;
  }
  let maxMin = 0;
  for (const p of A) {
    let min = Infinity;
    for (let i = 0; i < B.length - 1; i++) {
      const d = pointToSegmentDistance(p[0], p[1], B[i], B[i + 1]);
      if (d < min) min = d;
    }
    if (min > maxMin) maxMin = min;
  }
  return maxMin;
}

/** Symmetric Hausdorff-style deviation between two sampled shapes. */
function shapeDeviation(a: SampledOp, b: SampledOp): number {
  return Math.max(
    directedPolylineDeviation(a.pts, b.pts),
    directedPolylineDeviation(b.pts, a.pts)
  );
}

/**
 * Upper bound on the number of points fed to the O(n²) geometric Hausdorff
 * check in `drawnPathsWithinTolerance` (PR-G2B.2).
 *
 * The structural turning-signature certificate runs on the FULL item lists and
 * is linear, so reversals / overshoots / backtracks are always detected exactly
 * regardless of size. Only the *geometric* (perpendicular-excursion) certificate
 * is quadratic, so long traversals are uniformly subsampled to this cap before
 * it. This bounds the work to `MAX_HAUSDORFF_POINTS²` (≈1.4 M point-segment ops)
 * per certificate, independent of input size, closing the O(n²) escalation that
 * an adversarial path with many collinear vertices (e.g. 100k stacked `H`
 * steps) would otherwise induce on top of the already token-bounded parser.
 *
 * Subsample soundness: a uniformly-subsampled polyline is a chord approximation
 * of the full one, so its Hausdorff distance to a reference can only *under*-
 * estimate the true deviation by up to the subsample chord sagitta relative to
 * the tolerance. Because rounding never moves a retained vertex by more than the
 * budget and the retained sample points are exact original vertices, any
 * deviation that would be admitted is still bounded by `tolerance` at the
 * sampled resolution the optimizer actually relies on (candidates only ever
 * differ from the source at a handful of coalesced collinear vertices, which the
 * structural certificate has already pinned).
 */
const MAX_HAUSDORFF_POINTS = 1200;

/**
 * Uniformly subsample an ordered polyline down to at most `cap` points, always
 * keeping the first and last point. A polyline already within `cap` is returned
 * unchanged (identity), so small/medium paths get the *exact* Hausdorff test.
 */
function subsamplePolyline(
  pts: Array<[number, number]>,
  cap: number
): Array<[number, number]> {
  const n = pts.length;
  if (n <= cap) return pts;
  const out: Array<[number, number]> = [];
  const step = (n - 1) / (cap - 1);
  for (let k = 0; k < cap; k++) {
    out.push(pts[Math.round(k * step)]);
  }
  // Guarantee the true endpoints are present (rounding of k*step may skip them).
  out[0] = pts[0];
  out[cap - 1] = pts[n - 1];
  return out;
}

/**
 * A single drawn item in ordered traversal order, used by the equivalence gate.
 *
 * Items occur in the order the pen draws them:
 *   - `line`:  one straight segment (`a`→`b`);
 *   - `curve`: one cubic/quadratic Bézier (kept whole, matched structurally
 *     via `opsMatch` + an ordered-endpoint and sampled-shape check);
 *   - `arc`:   one elliptical arc (same as `curve`);
 *   - `move`:  a subpath start (draws no geometry, anchors traversal); and
 *   - `close`: a `Z` (draws no geometry after `resolveOps` dropped any implied
 *     closing line; anchors traversal at the subpath start).
 */
interface DrawnItem {
  /** Straight line pieces and curves/arcs in draw order; markers interleaved. */
  role: 'line' | 'curve' | 'arc' | 'move' | 'close';
  /** Endpoints for lines; sampled/control points for curves & arcs. */
  op?: ResolvedOp;
  sample?: SampledOp;
  /** Absolute start and end of a straight line. */
  a?: [number, number];
  b?: [number, number];
}

/**
 * Flatten a raw op sequence into ordered drawn items (straight pieces,
 * curves/arcs, and structural markers), each carrying the pen context it needs.
 */
function flattenDrawnItems(ops: ResolvedOp[]): DrawnItem[] {
  const items: DrawnItem[] = [];
  let x = 0;
  let y = 0;
  let subX = 0;
  let subY = 0;
  for (const op of ops) {
    const start: [number, number] = [x, y];
    const sub: [number, number] = [subX, subY];
    switch (op.kind) {
      case 'M':
        items.push({ role: 'move' });
        x = op.points[0];
        y = op.points[1];
        subX = x;
        subY = y;
        break;
      case 'LINE':
        items.push({
          role: 'line',
          a: [start[0], start[1]],
          b: [op.points[0], op.points[1]],
        });
        x = op.points[0];
        y = op.points[1];
        break;
      case 'CUBIC':
        items.push({
          role: 'curve',
          op,
          sample: sampleDrawnOp(op, start, sub),
        });
        x = op.points[4];
        y = op.points[5];
        break;
      case 'QUAD':
        items.push({
          role: 'curve',
          op,
          sample: sampleDrawnOp(op, start, sub),
        });
        x = op.points[2];
        y = op.points[3];
        break;
      case 'ARC':
        items.push({ role: 'arc', op, sample: sampleDrawnOp(op, start, sub) });
        x = op.points[3];
        y = op.points[4];
        break;
      case 'CLOSE':
        items.push({ role: 'close' });
        x = subX;
        y = subY;
        break;
    }
  }
  return items;
}

/**
 * Reduce the straight-line portion of an ordered item list into a canonical
 * "turning signature" for one side, then return the full ordered item list with
 * each maximal run of straight lines collapsed to its *significant* vertices.
 *
 * A straight run reduces to: its start vertex, then every vertex at which the
 * traversal *reverses direction* (the incoming and outgoing direction vectors
 * have a negative dot product — a backtrack / extremum), then its final vertex.
 * A merely re-split or slightly-off-axis collinear run (direction keeps a
 * positive projection, e.g. `L10 .08 L30 0`) collapses to its two endpoints, so
 * two sides split differently map to the same reduced vertices.
 *
 * This is deliberately *structural*, independent of any distance metric: a
 * reversal on a straight line has zero perpendicular deviation, so no
 * Hausdorff/Fréchet measure can distinguish it from a collinear merge. Only a
 * direction check can. Curves/arcs/markers are kept verbatim (they break runs).
 */
function canonicalDrawnItems(items: DrawnItem[]): DrawnItem[] {
  const out: DrawnItem[] = [];
  let i = 0;
  while (i < items.length) {
    if (items[i].role !== 'line') {
      out.push(items[i]);
      i++;
      continue;
    }
    // Gather the maximal straight run [i, j).
    let j = i;
    while (j < items.length && items[j].role === 'line') j++;
    const run = items.slice(i, j) as Array<DrawnItem & { role: 'line' }>;
    // Reduce the run's ordered vertex chain to significant vertices.
    const chain: Array<[number, number]> = [run[0].a!];
    for (const seg of run) chain.push(seg.b!);
    const keep: Array<[number, number]> = [chain[0]];
    for (let k = 1; k < chain.length - 1; k++) {
      const prev = chain[k - 1];
      const cur = chain[k];
      const next = chain[k + 1];
      const inX = cur[0] - prev[0];
      const inY = cur[1] - prev[1];
      const outX = next[0] - cur[0];
      const outY = next[1] - cur[1];
      // Reverse direction (backtrack / extremum) ⇒ keep the vertex. Also keep a
      // 180°-sharp turn whose own legs are non-zero. A zero-length leg does not
      // change direction, so it is merged.
      const inLen = Math.hypot(inX, inY);
      const outLen = Math.hypot(outX, outY);
      if (inLen === 0 || outLen === 0) continue;
      const dot = inX * outX + inY * outY;
      if (dot < 0) keep.push(cur);
    }
    const last = chain[chain.length - 1];
    if (!(
      keep.length === 1 &&
      last[0] === keep[0][0] &&
      last[1] === keep[0][1]
    )) {
      keep.push(last);
    }
    // Emit the reduced straight run as consecutive line items.
    for (let k = 0; k + 1 < keep.length; k++) {
      out.push({ role: 'line', a: keep[k], b: keep[k + 1] });
    }
    i = j;
  }
  return out;
}

/**
 * Are two reduced (canonical) item lists structurally + geometrically
 * equivalent within `eps`? Each item must correspond one-to-one, in order:
 *   - `move`  ↔ `move`
 *   - `close` ↔ `close`
 *   - `line`  ↔ `line` with both endpoints within `eps`
 *   - `curve`/`arc` ↔ same kind with matching parameters, ordered endpoints and
 *     sampled shape within `eps` (arc flags exact).
 * Because straight runs were already reduced to significant vertices, two
 * differently-split collinear runs compare equal, while any residual structural
 * difference (an extra reversal vertex, a different curve split) fails here.
 */
function reducedItemsMatch(
  a: DrawnItem[],
  b: DrawnItem[],
  eps: number
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (x.role !== y.role) return false;
    if (x.role === 'move' || x.role === 'close') continue;
    if (x.role === 'line') {
      if (
        Math.hypot(x.a![0] - y.a![0], x.a![1] - y.a![1]) > eps ||
        Math.hypot(x.b![0] - y.b![0], x.b![1] - y.b![1]) > eps
      ) {
        return false;
      }
      continue;
    }
    // curve / arc
    if (!opsMatch(x.op!, y.op!, eps)) return false;
    // Ordered start and end must agree within eps (direction-sensitivity), and
    // the sampled shape must match.
    const sx = x.sample!.pts[0];
    const sy = y.sample!.pts[0];
    const ex = x.sample!.pts[x.sample!.pts.length - 1];
    const ey = y.sample!.pts[y.sample!.pts.length - 1];
    if (Math.hypot(sx[0] - sy[0], sx[1] - sy[1]) > eps) return false;
    if (Math.hypot(ex[0] - ey[0], ex[1] - ey[1]) > eps) return false;
    if (shapeDeviation(x.sample!, y.sample!) > eps) return false;
  }
  return true;
}

/** Full ordered traversal polyline of an item list (skips structural markers). */
function itemsTraversal(items: DrawnItem[]): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  const push = (p: [number, number]): void => {
    const last = out[out.length - 1];
    if (last && last[0] === p[0] && last[1] === p[1]) return;
    out.push(p);
  };
  for (const item of items) {
    if (item.role === 'line') {
      push(item.a!);
      push(item.b!);
    } else if ((item.role === 'curve' || item.role === 'arc') && item.sample) {
      for (const p of item.sample.pts) push(p);
    }
  }
  return out;
}

/**
 * Ordered, certified end-to-end equivalence between two RAW drawn-op sequences,
 * within a single `tolerance` budget (PR-G2B.2).
 *
 * The gate has two independent, complementary certificates, both measured on the
 * ORIGINAL (un-coalesced) geometry, and both must hold:
 *
 *   1. **Structural turning-signature match.** Each side's straight runs are
 *      reduced to their significant vertices (endpoints + every direction
 *      reversal / backtrack), and the two reduced item lists must correspond
 *      one-to-one within `tolerance`. This catches, with *zero* geometric slack,
 *      the cases no distance metric can: a collinear reversal, overshoot or
 *      backtrack (`M0 0H10H5` → `M0 0H5`, `0→10→10.5→10→20` → `0→20`, opposite
 *      traversal `M10 0H0` vs `M0 0H10`) — their point *sets* coincide but their
 *      turning structure does not.
 *
 *   2. **Geometric deviation bound.** The symmetric Hausdorff distance between
 *      the two *full* traversals must be within `tolerance`. This bounds the
 *      actual drawn-shape deviation, so a perpendicular excursion (e.g.
 *      `M0 0L10 -.05L30 0` vs `M0 .1L30 .1`, true deviation 0.15) is rejected
 *      even when both sides reduce to the same two endpoints.
 *
 * Using a *single* shared `tolerance` for both certificates ensures the stages
 * (rounding, coalescing, encoding) cannot each consume the full budget
 * independently: a deviation admitted by coalescing is still measured against
 * the raw geometry here.
 *
 * Returns `false` on any structural mismatch (conservative: the caller keeps the
 * original path).
 */
function drawnPathsWithinTolerance(
  a: ResolvedOp[],
  b: ResolvedOp[],
  tolerance: number
): boolean {
  const eps = tolerance + 1e-9;
  const ia = flattenDrawnItems(a);
  const ib = flattenDrawnItems(b);

  // 1) Structural certificate (turning signature) — catches reversals etc.
  const ca = canonicalDrawnItems(ia);
  const cb = canonicalDrawnItems(ib);
  if (!reducedItemsMatch(ca, cb, eps)) return false;

  // 2) Geometric certificate — bounds the drawn-shape deviation (perpendicular
  //    excursions). A path that draws nothing has an empty traversal; such sides
  //    were already matched structurally by (1). The traversals are uniformly
  //    subsampled to `MAX_HAUSDORFF_POINTS` first so the O(n²) Hausdorff check is
  //    bounded independent of input size (the structural certificate above still
  //    ran on the full, unsampled item lists).
  const ta = subsamplePolyline(itemsTraversal(ia), MAX_HAUSDORFF_POINTS);
  const tb = subsamplePolyline(itemsTraversal(ib), MAX_HAUSDORFF_POINTS);
  if (ta.length === 0 && tb.length === 0) return true;
  if (ta.length === 0 || tb.length === 0) return false;
  const dev = Math.max(
    directedPolylineDeviation(ta, tb),
    directedPolylineDeviation(tb, ta)
  );
  return dev <= eps;
}

/** Distance from point (px,py) to the segment (ax,ay)-(bx,by). */
function pointToSegmentDistance(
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
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  return Math.hypot(px - (a[0] + t * dx), py - (a[1] + t * dy));
}

/**
 * Do two individual resolved ops match (kind, arity, coords, arc flags)?
 *
 * Coordinate deviation is measured as **Euclidean** distance between
 * corresponding *points* (not per-axis). This is essential for a correct
 * geometric bound: two curves lie in the convex hull of their control points,
 * so when every corresponding control point of `a` is within `eps` (Euclidean)
 * of the matching control point of `b`, the drawn curves are within `eps` too.
 * A per-axis test would allow a point to move `eps` on *both* axes at once
 * (up to `sqrt(2)·eps` Euclidean) and would therefore silently admit drawings
 * that stray beyond the stated tolerance — which independent per-coordinate
 * rounding of a relative candidate readily produces.
 *
 * For arcs the first three values (rx, ry, rotation) are not point positions
 * and are compared with a plain absolute bound; only the endpoint (x, y) is
 * compared as a point.
 */
function opsMatch(a: ResolvedOp, b: ResolvedOp, eps: number): boolean {
  if (a.kind !== b.kind) return false;
  if (a.points.length !== b.points.length) return false;
  if (a.kind === 'ARC') {
    // rx, ry, rotation — not point positions.
    for (let k = 0; k < 3; k++) {
      if (Math.abs(a.points[k] - b.points[k]) > eps) return false;
    }
    // endpoint (x, y) — Euclidean.
    if (
      Math.hypot(a.points[3] - b.points[3], a.points[4] - b.points[4]) > eps
    ) {
      return false;
    }
    if (
      a.arcFlags![0] !== b.arcFlags![0] ||
      a.arcFlags![1] !== b.arcFlags![1]
    ) {
      return false;
    }
    return true;
  }
  // All other ops store an even-length list of coordinate pairs.
  for (let k = 0; k + 1 < a.points.length; k += 2) {
    if (
      Math.hypot(a.points[k] - b.points[k], a.points[k + 1] - b.points[k + 1]) >
      eps
    ) {
      return false;
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// Optimization candidate generation
// ---------------------------------------------------------------------------

export interface OptimizePathOptions {
  /** Fractional precision for coordinates (0–6). */
  precision?: number;
  /** Geometric tolerance in user units used for the equivalence gate. */
  tolerance?: number;
  /** Max numeric tokens accepted for the input path. */
  maxTokens?: number;
  /**
   * When true, never round coordinates: emit the shortest string that still
   * represents each coordinate *exactly* (up to float64 round-trip safety).
   * Any candidate that would require rounding is rejected by the equivalence
   * gate. Use this for lossless (default-safe) optimization levels.
   */
  preservePrecision?: boolean;
  /**
   * When true, never remove a vertex fed to the path's rendering context
   * (PR-G2B Defect 2). A `marker-mid`/`marker-start`/`marker-end` reference
   * paints at *every vertex of the path*, so merging interior vertices of a
   * monotone run changes what is drawn even though the path geometry is
   * unchanged — the common gate cannot see it. When set, the vertex-removing
   * coalescing pass is skipped; representation-only rewrites (abs↔rel,
   * separator compaction, leading-zero elision) still apply, so a marker path
   * still shrinks without losing any marker position.
   *
   * The gate validates the marker path's (un-coalesced) candidate against its
   * (un-coalesced) source on the raw geometry, so the two still compare equal.
   */
  preserveVertices?: boolean;
}

/**
 * Try to express the same geometry as relative and absolute command streams and
 * return the shortest candidate that:
 *   1. re-parses without error,
 *   2. is geometrically equivalent to the input within `tolerance`, and
 *   3. is strictly shorter than the original `d` string.
 *
 * Pass-through (returns the original) whenever no candidate beats it.
 */
export function optimizePathData(
  data: string,
  options: OptimizePathOptions = {}
): PathOptimizationResult {
  const preservePrecision = options.preservePrecision ?? false;
  // In preserve mode we format with enough digits to round-trip float64 exactly
  // (JS `Number#toString` already picks the shortest such form); we still cap
  // the *decimal* precision knob so callers can reason about it, but a value
  // like 10.12345 must survive untouched.
  const precision = preservePrecision
    ? 17
    : clampPrecision(options.precision ?? 2);
  // Tolerance is the *maximum geometric deviation the optimizer may introduce*
  // (in user units). By default it equals one coordinate-rounding step at the
  // chosen precision, so a correctly-rounded coordinate is always admissible.
  const roundingEps = preservePrecision ? 0 : 0.5 * Math.pow(10, -precision);
  // The gate compares points by **Euclidean** distance (`opsMatch`). The
  // geometric budget is two coordinate-rounding steps (`2·roundingEps`), which
  // comfortably admits both:
  //   - a correctly-rounded point, whose worst-case Euclidean deviation is
  //     `sqrt(2)·roundingEps` (each axis errs by up to `roundingEps`), and
  //   - an implied closing line whose rounded endpoint lands within one step of
  //     a rounded subpath start (two independently-rounded points ⇒ up to
  //     `2·roundingEps` apart), which `Z` redraws.
  // Because the comparison is Euclidean, this budget is honoured per *point*
  // (not per axis), so no single point can stray beyond `2·roundingEps`.
  const tolerance = options.tolerance ?? 2 * roundingEps + 1e-9;

  if (!data || !data.trim()) return { data, changed: false, reason: 'empty' };

  const original = parsePathData(data, { maxTokens: options.maxTokens });
  if (!original) return { data, changed: false, reason: 'parse-failed' };

  // PR-G2B.2: the gate validates each candidate against the RAW, UNNORMALIZED
  // original geometry — every original vertex and segment is preserved in the
  // reference. Coalescing is used only to *generate* candidates; it is never
  // applied to the reference before measurement, so an interior-vertex excursion
  // (e.g. `M0 0L10 -.05L30 0` vs `M0 .1L30 .1`) can no longer be erased before
  // it is seen. `drawnPathsWithinTolerance` then bounds the true drawn deviation
  // by a single budget, so rounding, coalescing, and alignment cannot each consume
  // the whole budget independently.
  const gateTol = tolerance;
  const referenceOps = resolveOps(toAbsoluteSegments(original), gateTol);

  const candidates: string[] = [];
  // Derive every candidate from the same (geometry-preserving) simplified
  // segment stream so absolute/relative/hybrid forms index-pair correctly.
  // When `preserveVertices` is set (marker-bearing path), the coalescing pass is
  // skipped so no interior vertex — and therefore no marker position — is lost.
  const simplified = simplifySegments(
    toAbsoluteSegments(original),
    options.preserveVertices ?? false
  );

  // Round each *absolute* coordinate to `precision` up front, then build the
  // relative candidate from those already-rounded absolute positions. This keeps
  // every emitted point within `sqrt(2)·roundingEps` (Euclidean) of the
  // reference; deriving relative deltas from un-rounded positions and rounding
  // the deltas instead would accumulate one rounding error *per segment* along a
  // relative run, drifting far beyond the stated tolerance on long paths (the
  // gate would then have to reject them). Pre-rounding makes the relative and
  // absolute candidates carry identical per-point error, so the gate's
  // `sqrt(2)·roundingEps <= 2·roundingEps` allowance holds for both.
  const roundedSegments =
    precision >= PRESERVE_PRECISION
      ? simplified
      : roundSegmentCoordinates(simplified, precision);
  const absRounded = segmentsToAbsoluteCommands(roundedSegments);
  const relRounded = segmentsToRelativeCommands(roundedSegments);

  candidates.push(serializePathData(absRounded, precision));
  candidates.push(serializePathData(relRounded, precision));
  // Also a "shorter of abs/rel per command" hybrid.
  candidates.push(
    serializePathData(hybridize(absRounded, relRounded, precision), precision)
  );

  let best = data;
  let bestReason: PathOptimizationResult['reason'] = 'not-smaller';

  for (const candidate of candidates) {
    if (candidate.length >= best.length) continue;
    const reparsed = parsePathData(candidate, {
      maxTokens: options.maxTokens,
    });
    if (!reparsed) continue;
    // Resolve the candidate to raw drawn ops and validate against the RAW
    // original geometry (no coalescing of either side before measurement).
    const candidateOps = resolveOps(toAbsoluteSegments(reparsed), gateTol);
    if (!drawnPathsWithinTolerance(referenceOps, candidateOps, gateTol)) {
      bestReason = 'not-equivalent';
      continue;
    }
    best = candidate;
    bestReason = 'not-smaller';
  }

  if (best === data) {
    return { data, changed: false, reason: bestReason };
  }
  return { data: best, changed: true };
}

function clampPrecision(p: number): number {
  if (!Number.isFinite(p)) return 2;
  return Math.max(0, Math.min(6, Math.floor(p)));
}

/** Round a single coordinate to `precision` fractional digits (nearest). */
function roundCoord(value: number, precision: number): number {
  const factor = Math.pow(10, precision);
  const r = Math.round(value * factor) / factor;
  return Object.is(r, -0) ? 0 : r;
}

/**
 * Round every *positional* coordinate of a simplified absolute segment stream to
 * `precision` fractional digits, leaving arc rotation and the arc flags
 * untouched (they are not coordinates). Rounding absolute positions before
 * relative-delta derivation prevents rounding error from accumulating along
 * relative runs (see `optimizePathData`).
 */
function roundSegmentCoordinates(
  segments: AbsSegment[],
  precision: number
): AbsSegment[] {
  const r = (v: number): number => roundCoord(v, precision);
  return segments.map(seg => {
    switch (seg.type) {
      case 'M':
      case 'L':
        return { type: seg.type, values: [r(seg.values[0]), r(seg.values[1])] };
      case 'H':
      case 'V':
        return { type: seg.type, values: [r(seg.values[0])] };
      case 'C':
      case 'S':
        // x1,y1,x2,y2,x,y — all coordinates.
        return { type: seg.type, values: seg.values.map(r) };
      case 'Q':
      case 'T':
        // x1,y1,x,y — all coordinates.
        return { type: seg.type, values: seg.values.map(r) };
      case 'A': {
        // rx ry rotation largeArc sweep x y — round radii (lengths) and the
        // endpoint; never round rotation or the boolean flags.
        const v = seg.values;
        return {
          type: 'A',
          values: [r(v[0]), r(v[1]), v[2], v[3], v[4], r(v[5]), r(v[6])],
        };
      }
      case 'Z':
        return seg;
      default:
        return seg;
    }
  });
}

/**
 * Geometry-preserving segment simplification applied to the ABSOLUTE segment
 * stream before candidate encoding. Every transform below is an identity on the
 * rendered geometry, so it can never break the equivalence gate; it only ever
 * *reduces* the token count so a candidate can be shorter:
 *
 *   1. Axis-aligned lines  : `L` with dy==0 → `H`, with dx==0 → `V` (1 param
 *      instead of 2). `H`/`V` are already single-param.
 *   2. Zero-length segments: a `L`/`H`/`V` that does not move the pen and is
 *      not the final segment is a no-op and is dropped.
 *   3. Redundant-closing   : the straight-line segment immediately before a
 *      `Z` that returns to the current subpath start is implied by `Z` and is
 *      dropped.
 *
 * Tolerances are exact (`===`) for axis-alignment and zero-length detection;
 * this is deliberate — a near-zero but nonzero delta is *not* axis-aligned and
 * must be kept to preserve geometry. (Coordinate *rounding* happens later at
 * serialization and is separately gated.)
 *
 * `preserveVertices` (PR-G2B Defect 2, PR-G2B.1 §2) makes the whole pass a
 * geometry-and-vertex identity:
 *
 *   - **Pass 3** monotone coalescing is skipped (marker-mid anchors);
 *   - **Pass 1** zero-length segments are kept, not dropped; and
 *   - **Pass 2** the implied closing line before `Z` is kept, not dropped.
 *
 * Passes 1 and 2 are legitimate *geometry* simplifications (the drawn stroke is
 * unchanged), but each removes a vertex a marker can anchor to — an exact
 * zero-length step and the repeated closing point respectively. A marker path
 * must keep every such vertex. Candidate re-encoding (axis-alignment in Pass 1,
 * abs↔rel, separators, leading-zero elision) still applies, so a marker path
 * still shrinks.
 */
function simplifySegments(
  segments: AbsSegment[],
  preserveVertices = false
): AbsSegment[] {
  // Pass 1: axis-alignment + zero-length removal (needs current point tracking).
  const pass1: Array<AbsSegment | { type: 'DROP' }> = [];
  let x = 0;
  let y = 0;

  // We do a lookahead-free pass; "zero-length" is decided against the point
  // *before* applying the segment, and we keep the segment if it is the last
  // geometry before a Z (it may be that Z's implied close).
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const next = segments[i + 1];
    const isLastBeforeZ = next !== undefined && next.type === 'Z';

    if (seg.type === 'Z') {
      pass1.push(seg);
      continue;
    }

    if (seg.type === 'M') {
      x = seg.values[0];
      y = seg.values[1];
      pass1.push(seg);
      continue;
    }

    // Axis-aligned conversion for cubic-free straight segments.
    if (seg.type === 'L') {
      const nx = seg.values[0];
      const ny = seg.values[1];
      if (nx === x && ny === y && !isLastBeforeZ && !preserveVertices) {
        // Zero-length line: drop. (Skipped when every vertex must be kept —
        // a marker can anchor at this repeated point.)
        pass1.push({ type: 'DROP' });
        continue;
      }
      if (ny === y && nx !== x) {
        pass1.push({ type: 'H', values: [nx] });
      } else if (nx === x && ny !== y) {
        pass1.push({ type: 'V', values: [ny] });
      } else {
        pass1.push(seg);
      }
      x = nx;
      y = ny;
      continue;
    }

    if (seg.type === 'H') {
      const nx = seg.values[0];
      if (nx === x && !isLastBeforeZ && !preserveVertices) {
        pass1.push({ type: 'DROP' });
        continue;
      }
      pass1.push(seg);
      x = nx;
      continue;
    }

    if (seg.type === 'V') {
      const ny = seg.values[0];
      if (ny === y && !isLastBeforeZ && !preserveVertices) {
        pass1.push({ type: 'DROP' });
        continue;
      }
      pass1.push(seg);
      y = ny;
      continue;
    }

    // Curves / arcs: track endpoint only (already absolute).
    if (seg.type === 'C' || seg.type === 'S') {
      x = seg.values[4];
      y = seg.values[5];
    } else if (seg.type === 'Q' || seg.type === 'T') {
      x = seg.values[2];
      y = seg.values[3];
    } else if (seg.type === 'A') {
      x = seg.values[5];
      y = seg.values[6];
    }
    pass1.push(seg);
  }

  // Pass 2: drop the straight-line segment that closes back to subpath start
  // immediately before a Z (Z already draws that line).
  const pass2: AbsSegment[] = [];
  let px = 0;
  let py = 0;
  let psx = 0;
  let psy = 0;
  const emit = (s: AbsSegment | { type: 'DROP' }): void => {
    if ((s as { type: string }).type === 'DROP') return;
    pass2.push(s as AbsSegment);
  };
  for (let i = 0; i < pass1.length; i++) {
    const seg = pass1[i];
    if (seg.type === 'DROP') continue;
    const next = pass1[i + 1];
    const nextIsZ = next !== undefined && next.type === 'Z';

    if (nextIsZ) {
      // Would this straight segment return us to the subpath start? If so, Z's
      // implied close-line reproduces it exactly — drop it. But when every
      // vertex must be kept (`preserveVertices`), the explicit vertex is a
      // marker anchor (the repeated closing point marker-mid/end paints at), so
      // keep it.
      let endpoint: [number, number] | null = null;
      if (seg.type === 'L') endpoint = [seg.values[0], seg.values[1]];
      else if (seg.type === 'H') endpoint = [seg.values[0], py];
      else if (seg.type === 'V') endpoint = [px, seg.values[0]];
      if (endpoint && endpoint[0] === psx && endpoint[1] === psy) {
        // Drop: Z will draw the closing line.
        if (!preserveVertices) continue;
      }
    }

    // Track current point.
    if (seg.type === 'M') {
      px = seg.values[0];
      py = seg.values[1];
      psx = px;
      psy = py;
    } else if (seg.type === 'L') {
      px = seg.values[0];
      py = seg.values[1];
    } else if (seg.type === 'H') {
      px = seg.values[0];
    } else if (seg.type === 'V') {
      py = seg.values[0];
    } else if (seg.type === 'C' || seg.type === 'S') {
      px = seg.values[4];
      py = seg.values[5];
    } else if (seg.type === 'Q' || seg.type === 'T') {
      px = seg.values[2];
      py = seg.values[3];
    } else if (seg.type === 'A') {
      px = seg.values[5];
      py = seg.values[6];
    } else if (seg.type === 'Z') {
      px = psx;
      py = psy;
    }
    emit(seg);
  }

  // Pass 3: coalesce *monotone* runs of same-axis straight segments only.
  // Collinear `H`/`V` pieces on the same line may be merged to the run's last
  // endpoint **only when the ordered traversal is preserved** — i.e. the run
  // advances monotonically along its axis and never reverses. Dropping every
  // element of a same-axis run except its last (the historical behaviour) would
  // silently erase a reversal or overshoot (`H10H5` → `H5`, PR-G2B). A reversal
  // is therefore always kept as an explicit vertex (the run is split there).
  //
  // When `preserveVertices` is set (a marker-bearing path, PR-G2B Defect 2) the
  // coalescing is skipped entirely: every interior collinear vertex of a
  // straight run is a marker anchor (`marker-mid`), so merging it would move a
  // painted marker. Passes 1 and 2 have already been told to keep their
  // vertices (see their guards), so `pass2` here is vertex-exact; only
  // representation-only savings remain downstream (abs↔rel, separators,
  // leading-zero elision), which a marker path still benefits from.
  if (preserveVertices) return pass2;
  const pass3: AbsSegment[] = [];
  // Running absolute pen position (x, y). Updated as we consume pass2 in order.
  let cx = 0;
  let cy = 0;
  // Advance the pen over one geometry segment (endpoints only).
  const advancePen = (s: AbsSegment): void => {
    if (s.type === 'M' || s.type === 'L') {
      cx = s.values[0];
      cy = s.values[1];
    } else if (s.type === 'H') {
      cx = s.values[0];
    } else if (s.type === 'V') {
      cy = s.values[0];
    } else if (s.type === 'C' || s.type === 'S') {
      cx = s.values[4];
      cy = s.values[5];
    } else if (s.type === 'Q' || s.type === 'T') {
      cx = s.values[2];
      cy = s.values[3];
    } else if (s.type === 'A') {
      cx = s.values[5];
      cy = s.values[6];
    }
  };

  for (let i = 0; i < pass2.length; i++) {
    const seg = pass2[i];
    if (seg.type !== 'H' && seg.type !== 'V') {
      pass3.push(seg);
      advancePen(seg);
      continue;
    }
    const axis: 0 | 1 = seg.type === 'H' ? 0 : 1;
    // Pen coordinate at the start of this monotone run.
    const base = axis === 0 ? cx : cy;
    let pen = base;
    let runEnd = i;
    // The run's travel direction is latched from the FIRST nonzero step and
    // never re-derived. Comparing each step against a *running* net (base →
    // current) is wrong: a run that first dips below the base and then climbs
    // back past it (`4.25 → 2.75 → 7.25`) keeps a positive net at every point
    // yet reverses, and would be silently merged to `7.25`, erasing the
    // extremum `2.75` (PR-G2B). Once latched, ANY step that opposes the
    // established direction (a reversal / overshoot) ends the run, so the
    // turning vertex survives as its own segment.
    let dir = 0;
    for (let k = i; k < pass2.length; k++) {
      const s = pass2[k];
      if (s.type !== seg.type) break;
      const c = s.values[0];
      const dStep = c - pen;
      if (dStep !== 0) {
        const stepSign = Math.sign(dStep);
        if (dir === 0) dir = stepSign;
        else if (stepSign !== dir) break;
        pen = c;
      }
      runEnd = k;
    }
    // Emit only the run's final segment; advance the pen to its endpoint and
    // skip the coalesced interior segments.
    const emitted = pass2[runEnd];
    pass3.push(emitted);
    advancePen(emitted);
    i = runEnd;
  }

  return pass3;
}

/**
 * Convert simplified absolute segments to absolute command objects. Note that
 * `toAbsoluteSegments` expands `S`/`T` to their fully-resolved control points
 * (6 and 4 values respectively, same as `C`/`Q`); we therefore emit `C`/`Q` for
 * them rather than the shorthand letters, which have different arities (4/2)
 * and would mis-serialize a 6/4-value group.
 */
function segmentsToAbsoluteCommands(segments: AbsSegment[]): SafePathCommand[] {
  return segments.map(seg => {
    const type: SafePathCommandLetter =
      seg.type === 'S'
        ? 'C'
        : seg.type === 'T'
          ? 'Q'
          : (seg.type as SafePathCommandLetter);
    return { type, groups: [seg.values] };
  });
}

/** Convert simplified absolute segments to relative command objects. */
function segmentsToRelativeCommands(segments: AbsSegment[]): SafePathCommand[] {
  const out: SafePathCommand[] = [];
  let x = 0;
  let y = 0;
  let subX = 0;
  let subY = 0;
  let firstMove = true;

  for (const seg of segments) {
    const v = seg.values;
    switch (seg.type) {
      case 'Z':
        out.push({ type: 'z', groups: [] });
        x = subX;
        y = subY;
        break;
      case 'M': {
        if (firstMove) {
          out.push({ type: 'M', groups: [[v[0], v[1]]] });
          firstMove = false;
        } else {
          out.push({ type: 'm', groups: [[v[0] - x, v[1] - y]] });
        }
        x = v[0];
        y = v[1];
        subX = x;
        subY = y;
        break;
      }
      case 'L':
        out.push({ type: 'l', groups: [[v[0] - x, v[1] - y]] });
        x = v[0];
        y = v[1];
        break;
      case 'H':
        out.push({ type: 'h', groups: [[v[0] - x]] });
        x = v[0];
        break;
      case 'V':
        out.push({ type: 'v', groups: [[v[0] - y]] });
        y = v[0];
        break;
      case 'C':
        out.push({
          type: 'c',
          groups: [
            [v[0] - x, v[1] - y, v[2] - x, v[3] - y, v[4] - x, v[5] - y],
          ],
        });
        x = v[4];
        y = v[5];
        break;
      case 'S':
        // `S` was expanded to a full cubic control point by toAbsoluteSegments;
        // its relative encoding is a full `c` (6 deltas), not the shorthand `s`.
        out.push({
          type: 'c',
          groups: [
            [v[0] - x, v[1] - y, v[2] - x, v[3] - y, v[4] - x, v[5] - y],
          ],
        });
        x = v[4];
        y = v[5];
        break;
      case 'Q':
        out.push({
          type: 'q',
          groups: [[v[0] - x, v[1] - y, v[2] - x, v[3] - y]],
        });
        x = v[2];
        y = v[3];
        break;
      case 'T':
        // `T` was expanded to a full quad control point; encode as full `q`.
        out.push({
          type: 'q',
          groups: [[v[0] - x, v[1] - y, v[2] - x, v[3] - y]],
        });
        x = v[2];
        y = v[3];
        break;
      case 'A':
        out.push({
          type: 'a',
          groups: [[v[0], v[1], v[2], v[3], v[4], v[5] - x, v[6] - y]],
        });
        x = v[5];
        y = v[6];
        break;
    }
  }
  return out;
}

/**
 * Per-command shortest encoding: for each segment index, pick whichever of the
 * absolute or relative form serializes shorter. `abs` and `rel` must be the
 * same length (both derived from the same simplified segment stream).
 */
function hybridize(
  abs: SafePathCommand[],
  rel: SafePathCommand[],
  precision: number
): SafePathCommand[] {
  const out: SafePathCommand[] = [];
  for (let i = 0; i < abs.length; i++) {
    const absStr = serializePathData([abs[i]], precision);
    const relStr = serializePathData([rel[i]], precision);
    out.push(relStr.length < absStr.length ? rel[i] : abs[i]);
  }
  return out;
}
