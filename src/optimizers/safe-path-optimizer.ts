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
   * `points` is the endpoint). Used by the equivalence alignment to decide
   * whether a line is a sub-tolerance no-op that may be skipped.
   */
  from?: [number, number];
  /**
   * For `LINE` only: the subpath start the op belongs to. Used by the
   * alignment to recognise an *implied-close* line — a straight segment
   * immediately followed by a `CLOSE` that ends (within tolerance) at the
   * subpath start — which `Z` redraws and which is therefore redundant even
   * when the segment itself is long.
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
 * excursion (PR-G2B). Sub-tolerance segments that survive here are still
 * recognised as skippable by the alignment in `resolvedOpsEquivalent`, which
 * only ever skips an op whose own travel is within the budget.
 *
 * Dropping remains best-effort: any residual op-count differences caused by a
 * sub-tolerance segment surviving on one side but not the other are reconciled
 * by the tolerance-aware alignment in `resolvedOpsEquivalent`.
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
  // Collinear coalescing is applied later, identically to both sides, inside
  // `resolvedOpsEquivalent` (so the tolerance is shared and symmetric).
  return ops;
}

/**
 * How far a single original vertex may sit off a merged run's line and still be
 * replaced by the run's end-to-end chord without the drawing moving by more
 * than that offset.
 *
 * A point at perpendicular offset `h` off a line, replaced by the chord through
 * its neighbours, moves the *drawn* shape by at most `h`; the gate budget
 * `tolerance` already permits exactly that much deviation. The factor is 1 (no
 * extra slack) and named only as the single point of change.
 */
const RUN_DEVIATION_FACTOR = 1;

/** Smallest positive tolerance (keeps comparisons strict for tol = 0). */
function runSlop(tolerance: number): number {
  return tolerance > 0 ? tolerance : Number.MIN_VALUE;
}

/**
 * Is the interior vertex `p` of a straight run (`prev → p → next`, `axis` = the
 * axis the run varies along) removable without changing ordered traversal?
 *
 *   1. **Monotone / no overshoot.** `2·dOut ≥ dIn`, where `dIn`/`dOut` are the
 *      signed steps along the axis. A reversal (`H10H5`, `H10H0`) fails; an
 *      ascending `H5H10` passes. Sharing an axis is NOT enough — PR-G2B.
 *   2. **No zero-crossing step / no sub-tolerance hop.** Both steps must be at
 *      least `tolerance` long, so a vertex closer than the budget to a
 *      neighbour is kept (its measured deviation could otherwise exceed the
 *      budget although each step looks in-budget on its own).
 *   3. **Off-line excursion ≤ budget.** `p` must lie within
 *      `RUN_DEVIATION_FACTOR · tolerance` of the run line, *regardless* of the
 *      leg lengths. Monotonicity is measured along the movement axis only and
 *      says nothing about the cross axis, so a strictly monotone vertex can
 *      still drift perpendicular to the run. (Removing the vertex must never
 *      move the drawn shape by more than the budget.)
 */
function vertexRemovable(
  prev: [number, number],
  p: [number, number],
  next: [number, number],
  axis: 0 | 1,
  tolerance: number
): boolean {
  const tol = runSlop(tolerance);
  const cap = RUN_DEVIATION_FACTOR * tolerance;
  const cross: 0 | 1 = axis === 0 ? 1 : 0;
  const dIn = p[axis] - prev[axis];
  const dOut = next[axis] - p[axis];
  if (!(2 * dOut >= dIn)) return false;
  if (!(dIn > 0 === dOut > 0)) return false;
  if (Math.min(Math.abs(dIn), Math.abs(dOut)) < tol) return false;
  // Perpendicular offset of the removed vertex `p` from the run line. The run
  // is axis-aligned, so `prev`/`next` share the cross-axis coordinate and the
  // offset is simply `|p[cross] − prev[cross]|`. This must hold for *every*
  // removable vertex. The earlier code only checked it when the two legs were
  // equal length ("strict ⇒ collinear by construction"), but unequal legs along
  // the movement axis say nothing about the cross axis: a point can be strictly
  // monotone in x while drifting 0.15 in y, and dropping it then moved the drawn
  // shape 0.15 within a 0.1 budget (PR-G2B.1 §3, reproduced by fuzzing). A truly
  // collinear vertex has offset 0, so the check never rejects a legitimate merge.
  if (Math.abs(p[cross] - prev[cross]) > cap) return false;
  return true;
}

/**
 * Per-step contribution of a single point to a merged run's cumulative off-line
 * drift: the absolute perpendicular (cross-axis) offset of `p` from the run line
 * (`lineCoord` is the run's cross-axis coordinate).
 *
 * The gate bounds the *cumulative* drift of all kept interior vertices of a span
 * by `tolerance`, which forbids long chains of individually in-budget deviations
 * (thousands of ±1e-6 back-and-forth steps, or the gate's `skipRunReconciles`
 * allowing two near-collinear pieces) from accumulating into a visible shift.
 * `coalesceLines` keeps a running sum of this term per span so the budget test is
 * O(1) per candidate step instead of re-summing the whole span (O(n²) per run,
 * PR-G2B.1 §6). The sum is identical to summing this over `span[1..]` because
 * every point is added exactly once when it joins the span.
 */
function driftStep(
  axis: 0 | 1,
  lineCoord: number,
  p: [number, number]
): number {
  const cross: 0 | 1 = axis === 0 ? 1 : 0;
  return Math.abs(p[cross] - lineCoord);
}

/**
 * Classify the point stream `points[0..n]` by its *last* interior step
 * (`p_{n-2} → p_{n-1} → p_n` along the run axis): `'increasing'` when it keeps
 * advancing, `'decreasing'` when it keeps retreating, and `'reversal'` when the
 * last step turns back against the previous one. Used to pin a turn point as a
 * vertex that both sides of the gate must keep. Need at least 3 points.
 */
function extremumTrend(
  points: Array<[number, number]>
): 'increasing' | 'decreasing' | 'reversal' {
  const n = points.length;
  const axis: 0 | 1 =
    Math.abs(points[n - 1][1] - points[n - 3][1]) <=
    Math.abs(points[n - 1][0] - points[n - 3][0])
      ? 0
      : 1;
  const d1 = points[n - 1][axis] - points[n - 2][axis];
  const d2 = points[n - 2][axis] - points[n - 3][axis];
  if (d1 > 0 && d2 < 0) return 'reversal';
  if (d1 < 0 && d2 > 0) return 'reversal';
  return d1 >= 0 ? 'increasing' : 'decreasing';
}

/**
 * Merge consecutive straight `LINE` ops of one axis-aligned run **only when the
 * ordered traversal is preserved**.
 *
 * This replaces the historical coalescer that kept merely the last endpoint of
 * any same-axis run. It runs symmetrically on both sides of the equivalence
 * check, so a run split differently (`L5 0L10 0` vs `H10`) still compares equal,
 * while a reversal, overshoot or excursion can no longer be erased on either
 * side (PR-G2B).
 *
 * Algorithm: greedily extend the merged span `start → p_m` while every interior
 * vertex passes `vertexRemovable` and the span's cumulative drift is within
 * budget. On the first rejection the span up to the *previous* vertex is
 * committed as one `LINE` and a new span is started there (a reversal therefore
 * ends the merged run at its extremum, which stays as a vertex of the new run).
 *
 * Runs are defined by tolerance: a following `LINE` joins the run only while
 * its free coordinate stays within `tolerance` of the run line. Consecutive
 * *exactly* coincident endpoints are always dropped (a true no-op).
 */
function coalesceLines(ops: ResolvedOp[], tolerance: number): ResolvedOp[] {
  const out: ResolvedOp[] = [];
  const tol = runSlop(tolerance);
  /** Ledger of the ops backing the current span (for identity-preserving emit). */
  let spanOps: ResolvedOp[] = [];
  /** Points of the current span, anchored at its pen position (index 0). */
  let span: Array<[number, number]> = [];
  let axis: 0 | 1 | -1 = -1;
  /**
   * Running cumulative perpendicular drift of the current span's interior
   * vertices (`span[1..]`) from the run line, maintained incrementally so the
   * per-candidate budget test is O(1) rather than re-summing `span.slice(1)`
   * every step (PR-G2B.1 §6). It is re-seeded whenever `span` is (re)started,
   * because the anchor (`span[0]`) and therefore the run line change then.
   */
  let spanDrift = 0;

  /**
   * Emit a completed span. A single-op span is re-emitted element-wise (so the
   * reference stream stays bit-for-bit what `resolveOps` produced); a span of
   * two or more mergeable `LINE` ops is collapsed to one `LINE` from the span's
   * anchor to its final endpoint.
   *
   * NOTE: the earlier guard `span.length === spanOps.length + 1` was always true
   * for a continuous run (a kept span is exactly one anchor plus one endpoint
   * per op), so it never actually coalesced. That left the gate comparing many
   * short collinear lines against a candidate's single merged line, which only
   * realigned while the number of skipped ops stayed within `MAX_SKIP_RUN` — so
   * any ascending run of four or more pieces failed the gate (a false
   * "not-equivalent"). Coalescing here, symmetrically on both sides, keeps the
   * comparison exact regardless of run length.
   */
  const emitSpan = (): void => {
    if (span.length === 0) return;
    if (spanOps.length <= 1) {
      // Zero or one op: nothing to merge — preserve the original op(s). The
      // only zero-length case is the not-yet-started span, already returned.
      for (const o of spanOps) out.push(o);
      return;
    }
    const start = span[0];
    const end = span[span.length - 1];
    out.push({
      kind: 'LINE',
      points: [end[0], end[1]],
      from: [start[0], start[1]],
      sub: spanOps[0].sub,
    });
  };

  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (op.kind !== 'LINE') {
      emitSpan();
      span = [];
      spanOps = [];
      axis = -1;
      spanDrift = 0;
      out.push(op);
      continue;
    }
    const e: [number, number] = [op.points[0], op.points[1]];
    if (span.length === 0) {
      span = [op.from ? [op.from[0], op.from[1]] : [e[0], e[1]], e];
      spanOps = [op];
      const s = span[0];
      axis =
        Math.abs(e[1] - s[1]) <= tol
          ? 0
          : Math.abs(e[0] - s[0]) <= tol
            ? 1
            : -1;
      // Seed the drift accumulator with this span's only interior point so far
      // (`e`): `span.slice(1)` == `[e]`. The run line is anchored at `span[0]`,
      // so the term is `|e[cross] - span0[cross]|`.
      const seedCross: 0 | 1 = axis === 0 ? 1 : 0;
      spanDrift = Math.abs(e[seedCross] - span[0][seedCross]);
      continue;
    }
    const last = span[span.length - 1];
    // Exactly coincident: a no-op piece, always droppable.
    if (e[0] === last[0] && e[1] === last[1]) {
      spanOps.push(op);
      continue;
    }
    const prev = span[span.length - 2];
    const crossLine = axis === -1 ? 0 : span[0][axis === 0 ? 1 : 0];
    const joinsRun =
      axis !== -1 && Math.abs(e[axis === 0 ? 1 : 0] - crossLine) <= tol;
    // Cumulative-drift budget (PR-G2B): the running sum of the *perpendicular*
    // (cross-axis) offset of every kept interior vertex from the run line must
    // stay within `tolerance`, which forbids individually in-budget deviations
    // from accumulating into a visible shift across a long run. Two corrections
    // over the historical PR-G2B code, retained here:
    //   1. it measures the run line's *cross-axis* coordinate, not the
    //      movement-axis start (a wrong-axis read silently passed every term);
    //   2. it counts every interior vertex — `span[1..]` including the one being
    //      considered — not `span.slice(2)`, which skipped the first.
    // `spanDrift` is the incrementally-maintained sum over the span's current
    // interior vertices; adding the candidate `e`'s term gives the sum over
    // `span[1..] ∪ {e}` in O(1) (PR-G2B.1 §6, replacing an O(n²) re-sum).
    const stepDrift = axis === -1 ? 0 : driftStep(axis as 0 | 1, crossLine, e);
    const keepGoing =
      joinsRun &&
      vertexRemovable(prev, last, e, axis as 0 | 1, tolerance) &&
      spanDrift + stepDrift <= tolerance;
    if (keepGoing) {
      span.push(e);
      spanOps.push(op);
      spanDrift += stepDrift;
      continue;
    }
    // A reversal (the step into `last` and the step out of `last` point in
    // opposite directions) must survive as a vertex on both sides. Keep `e`
    // as this span's endpoint and start a fresh span at the extremum `e`.
    if (span.length >= 3 && extremumTrend(span) === 'reversal') {
      span.push(e);
      spanOps.push(op);
      emitSpan();
      span = [[e[0], e[1]]];
      spanOps = [];
      axis = -1;
      spanDrift = 0; // fresh span has no interior vertices yet
      continue;
    }
    // Non-combinable continuation (e.g. run ended): commit and restart at the
    // previous endpoint so no vertex is silently relocated.
    emitSpan();
    span = [[last[0], last[1]], e];
    spanOps = [op];
    axis =
      Math.abs(e[1] - last[1]) <= tol
        ? 0
        : Math.abs(e[0] - last[0]) <= tol
          ? 1
          : -1;
    // Re-seed the drift accumulator for the new span: its interior is just `e`.
    const restartCross: 0 | 1 = axis === 0 ? 1 : 0;
    spanDrift = Math.abs(e[restartCross] - span[0][restartCross]);
  }
  emitSpan();
  return out;
}

/**
 * Determine whether two parsed paths render equivalent geometry within
 * `tolerance` user units.
 *
 * Both paths are resolved to `ResolvedOp` sequences (`resolveOps`), which erase
 * the absolute/relative and L↔H↔V spelling differences and drop zero-length
 * straight segments, then compared op-by-op on absolute coordinates. Arc flags
 * are compared exactly. Two adjacent straight `LINE` ops are treated as equal
 * when their *final* endpoints agree, so a path whose straight run was split
 * differently (e.g. two collinear `L`s vs one `L`) is still recognised.
 *
 * This deliberately does NOT rely on structural normalization being applied
 * identically to both sides: rounding can flip an axis-alignment decision
 * (`L`→`H`) on one side but not the other, which would otherwise cascade into a
 * spurious "not equivalent". Resolving to drawn-op geometry is robust to that.
 */
export function pathsEquivalent(
  a: SafePathCommand[],
  b: SafePathCommand[],
  tolerance: number
): boolean {
  // Both sides are resolved with the SAME tolerance (so zero-length / implied-
  // close decisions are made identically and monotonic w.r.t. tolerance) and
  // then coalesced identically. Representation-only differences (L↔H↔V, split
  // collinear runs, spelled-out closing lines) vanish; any residual sub-
  // tolerance op-count skew is reconciled by the tolerant alignment. The
  // caller-supplied `tolerance` is the full allowed deviation, so that is also
  // the comparison allowance.
  const oa = coalesceLines(
    resolveOps(toAbsoluteSegments(a), tolerance),
    tolerance
  );
  const ob = coalesceLines(
    resolveOps(toAbsoluteSegments(b), tolerance),
    tolerance
  );
  return resolvedOpsEquivalent(oa, ob, tolerance, tolerance);
}

/**
 * Determine whether two coalesced op sequences are geometrically equivalent
 * within `tolerance` user units.
 *
 * The two sequences are aligned with a bounded look-ahead so that a straight
 * `LINE` op that is a *no-op within tolerance* may be skipped on either side,
 * and an *implied-close* `LINE` (immediately before a `CLOSE`, landing on the
 * subpath start within tolerance) may likewise be skipped because `Z` redraws
 * it. This is what makes the gate robust when a straight segment of
 * sub-tolerance length exists on one side but was eliminated (by rounding to
 * ~0 or by coalescing) on the other: the pictures still match, because the
 * missing line draws nothing beyond `tolerance`. It is also what keeps the
 * check *monotonic*: increasing `tolerance` only ever makes more lines
 * skippable and more coordinates acceptable, never fewer.
 *
 * Non-`LINE` ops must match one-to-one (kind, arity, points within tolerance,
 * exact arc flags).
 */
function resolvedOpsEquivalent(
  oa: ResolvedOp[],
  ob: ResolvedOp[],
  tolerance: number,
  _alignEps: number = tolerance
): boolean {
  // Coordinate comparisons use **Euclidean** point distance bounded by the
  // geometric budget `tolerance` (= two coordinate-rounding steps). A correctly
  // rounded candidate point moves by at most `sqrt(2)·roundingEps` Euclidean
  // (`<= 2·roundingEps`), and an implied closing edge may span up to
  // `2·roundingEps` between two independently-rounded endpoints, so both are
  // admitted — while no single point can exceed the budget. Because the bound is
  // now Euclidean (see `opsMatch`), no extra "alignment" slack is needed or
  // safe: adding it would let drawings stray beyond the stated tolerance. The
  // historical `alignEps` argument is therefore retained only for signature
  // compatibility and is intentionally ignored.
  void _alignEps;
  const matchEps = tolerance + 1e-9;
  return alignOps(oa, 0, ob, 0, matchEps, tolerance) === ob.length;
}

/**
 * Does an op draw nothing beyond what an `eps`-maximum-gap alignment permits
 * (i.e. may it be skipped on its side)?
 *
 * An op is skippable when:
 *   - it is a `LINE` whose pen travel is ≤ `eps` (a true no-op), OR
 *   - it is a `LINE` immediately followed by a `CLOSE` whose endpoint is within
 *     `eps` of that subpath's start — the `Z` redraws this closing line, so it
 *     is redundant no matter how long the segment is, OR
 *   - it is a curve (`CUBIC`/`QUAD`) whose every point collapses into an
 *     `eps`-sized ball (e.g. after rounding a tiny curve to a single point).
 *
 * `next` is the op that follows this one in the same sequence (or `null` at the
 * end), needed for the implied-close test.
 */
function isSkippableOp(
  op: ResolvedOp,
  next: ResolvedOp | null,
  eps: number
): boolean {
  switch (op.kind) {
    case 'LINE': {
      if (!op.from) return false;
      // Implied-close line: Z redraws the closing edge, so a LINE directly
      // before a CLOSE that lands (within eps) on the subpath start is
      // redundant even though the segment may be long.
      if (next && next.kind === 'CLOSE' && op.sub) {
        const cdx = op.points[0] - op.sub[0];
        const cdy = op.points[1] - op.sub[1];
        if (Math.hypot(cdx, cdy) <= eps) return true;
      }
      const dx = op.points[0] - op.from[0];
      const dy = op.points[1] - op.from[1];
      return Math.hypot(dx, dy) <= eps;
    }
    case 'CUBIC':
    case 'QUAD': {
      // A curve whose control points and endpoint all collapse into one
      // eps-sized ball draws a sub-tolerance curve (e.g. after rounding every
      // coordinate of a tiny curve to the same value). It is a visual no-op.
      const pts = op.points;
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (let k = 0; k < pts.length; k += 2) {
        if (pts[k] < minX) minX = pts[k];
        if (pts[k] > maxX) maxX = pts[k];
        if (pts[k + 1] < minY) minY = pts[k + 1];
        if (pts[k + 1] > maxY) maxY = pts[k + 1];
      }
      return Math.hypot(maxX - minX, maxY - minY) <= eps;
    }
    default:
      return false;
  }
}

/**
 * Alignment walker. Returns the index into `b` reached when `a` is fully
 * consumed via a valid alignment, or `-1` if no alignment exists. `ia`/`ib` are
 * the current indices into `a`/`b`.
 *
 * Two kinds of skips are permitted, both provably within `eps`:
 *   - an op that is a *no-op / implied-close* (`isSkippableOp`), skipped on
 *     whichever side has it, and
 *   - a bounded run of up to `MAX_SKIP_RUN` consecutive ops on one side that is
 *     *near-collinear* with its own chord and only then realigns
 *     (`skipRunReconciles`). This reconciles structural reshaping introduced by
 *     rounding: e.g. the reference keeps two near-collinear straight pieces of
 *     a run that the candidate coalesced into one line. Dropping the run changes
 *     the drawn shape by at most `eps` because every skipped point lies within
 *     `eps` of the chord, and the op after the run matches its counterpart.
 *
 * The search is memoised on `(ia, ib)` so it stays polynomial even on
 * adversarial inputs; the bounded skip-run length keeps the branching factor
 * small.
 */
const MAX_SKIP_RUN = 2;

function alignOps(
  a: ResolvedOp[],
  ia: number,
  b: ResolvedOp[],
  ib: number,
  eps: number,
  geomEps: number = eps
): number {
  const stride = b.length + 1;
  const seen = new Set<number>();
  const stack: Array<[number, number]> = [[ia, ib]];
  while (stack.length > 0) {
    const [ca, cb] = stack.pop()!;
    if (ca === a.length && cb === b.length) return cb;
    const key = ca * stride + cb;
    if (seen.has(key)) continue;
    seen.add(key);

    const opA = ca < a.length ? a[ca] : null;
    const opB = cb < b.length ? b[cb] : null;
    if (!opA && !opB) return cb;

    // Direct match of the two current ops takes priority (pushed last so it is
    // popped first).
    if (opA && opB && opsMatch(opA, opB, eps)) {
      stack.push([ca + 1, cb + 1]);
    }
    // A sub-tolerance straight LINE / collapsed curve may be skipped on a side.
    // A skipped op must itself be a no-op within the *geometric* budget.
    if (
      opA &&
      isSkippableOp(opA, ca + 1 < a.length ? a[ca + 1] : null, geomEps)
    ) {
      stack.push([ca + 1, cb]);
    }
    if (
      opB &&
      isSkippableOp(opB, cb + 1 < b.length ? b[cb + 1] : null, geomEps)
    ) {
      stack.push([ca, cb + 1]);
    }
    // A bounded run of near-collinear ops may be skipped on a side if doing so
    // realigns the sequences within `eps`. The skipped run's geometry must lie
    // within the *geometric* budget (`geomEps`) of the counterpart op it
    // realigns to, so a skip can never inflate the accepted error.
    for (let k = 1; k <= MAX_SKIP_RUN; k++) {
      if (
        opB &&
        ca + k < a.length &&
        opsMatch(a[ca + k], opB, eps) &&
        skipRunReconciles(a, ca, k, opB, geomEps)
      ) {
        stack.push([ca + k + 1, cb + 1]);
      }
      if (
        opA &&
        cb + k < b.length &&
        opsMatch(opA, b[cb + k], eps) &&
        skipRunReconciles(b, cb, k, opA, geomEps)
      ) {
        stack.push([ca + 1, cb + k + 1]);
      }
    }
  }
  return -1;
}

/**
 * Can the `k` ops of `ops` starting at `i` be dropped because the counterpart
 * op `target` (which the run realigns to) already draws their geometry? This is
 * true when every point of the skipped run lies within `eps` of the polyline
 * traced by `target` (for a `LINE`: its single segment; for a curve: a dense
 * sampling of it). Only then does dropping the run leave the rendered shape
 * within `eps` of the original.
 */
function skipRunReconciles(
  ops: ResolvedOp[],
  i: number,
  k: number,
  target: ResolvedOp,
  eps: number
): boolean {
  const first = ops[i];
  if (!first || first.kind === 'CLOSE' || first.kind === 'M') return false;
  const lastOp = ops[i + k - 1];
  if (!lastOp || lastOp.kind === 'CLOSE' || lastOp.kind === 'M') return false;

  const start = opStartPoint(first, ops, i);
  const end = opEndPoint(lastOp);
  if (!start || !end) return false;
  // A zero-length run is a no-op handled by `isSkippableOp`; don't double-handle.
  if (Math.hypot(end[0] - start[0], end[1] - start[1]) <= eps) return false;

  // Sample the counterpart op into a short polyline.
  const targetLine = sampleOpPolyline(target, start, end);
  if (!targetLine) return false;

  // Every point of every skipped op must be within `eps` of the target polyline.
  for (let m = i; m < i + k; m++) {
    const op = ops[m];
    if (op.kind === 'CLOSE' || op.kind === 'M') return false;
    const pts = op.points;
    for (let p = 0; p < pts.length; p += 2) {
      if (polylineDistance(pts[p], pts[p + 1], targetLine) > eps) return false;
    }
  }
  return true;
}

/**
 * Build a short polyline approximating `op`'s drawn geometry, anchored at the
 * pen point `start` (its `from` when known). Used to measure how far a skipped
 * run strays from the op that replaces it. Returns `null` for unsupported ops.
 */
function sampleOpPolyline(
  op: ResolvedOp,
  fallbackStart: [number, number],
  fallbackEnd: [number, number]
): Array<[number, number]> | null {
  if (op.kind === 'LINE') {
    const a = op.from ?? fallbackStart;
    return [a, [op.points[0], op.points[1]]];
  }
  if (op.kind === 'CUBIC' || op.kind === 'QUAD') {
    const start = op.from ?? fallbackStart;
    // opStartPoint may not have `from` for curves; derive start from the
    // caller-provided anchor when missing.
    const p = op.points;
    const out: Array<[number, number]> = [start];
    const N = 16;
    if (op.kind === 'CUBIC') {
      const [x1, y1, x2, y2, x3, y3] = p;
      for (let t = 1; t <= N; t++) {
        const u = t / N;
        const a = (1 - u) ** 3;
        const b = 3 * (1 - u) ** 2 * u;
        const c = 3 * (1 - u) * u * u;
        const d = u ** 3;
        out.push([
          a * start[0] + b * x1 + c * x2 + d * x3,
          a * start[1] + b * y1 + c * y2 + d * y3,
        ]);
      }
    } else {
      const [x1, y1, x3, y3] = p;
      for (let t = 1; t <= N; t++) {
        const u = t / N;
        const a = (1 - u) ** 2;
        const b = 2 * (1 - u) * u;
        const c = u * u;
        out.push([
          a * start[0] + b * x1 + c * x3,
          a * start[1] + b * y1 + c * y3,
        ]);
      }
    }
    return out;
  }
  // ARC and others: no reliable cheap polyline; fall back to endpoints only.
  void fallbackEnd;
  return null;
}

/** Distance from (px,py) to the nearest segment of a polyline. */
function polylineDistance(
  px: number,
  py: number,
  line: Array<[number, number]>
): number {
  if (line.length === 1) return Math.hypot(px - line[0][0], py - line[0][1]);
  let best = Infinity;
  for (let i = 0; i < line.length - 1; i++) {
    const d = pointToSegmentDistance(px, py, line[i], line[i + 1]);
    if (d < best) best = d;
  }
  return best;
}

/** The start pen point of `ops[i]` (using `from` when available, else the prior op's end). */
function opStartPoint(
  op: ResolvedOp,
  ops: ResolvedOp[],
  i: number
): [number, number] | null {
  if (op.from) return op.from;
  if (op.kind === 'M') return [op.points[0], op.points[1]];
  // Fall back to the previous op's endpoint.
  const prev = i > 0 ? ops[i - 1] : null;
  if (prev) return opEndPoint(prev);
  return null;
}

/** The end pen point of an op. */
function opEndPoint(op: ResolvedOp): [number, number] | null {
  if (op.kind === 'CLOSE') return null;
  if (op.kind === 'M') return [op.points[0], op.points[1]];
  return [op.points[op.points.length - 2], op.points[op.points.length - 1]];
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
   * The gate keeps coalescing both sides identically, so the source and the
   * (un-coalesced) candidate still compare equal.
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

  // Drop/coalesce and comparison decisions use the stated `tolerance` (the
  // geometric budget), applied identically to reference and candidate so they
  // are deterministic and monotonic. The comparison is Euclidean-per-point
  // (`opsMatch`) at exactly this budget, so no point — and therefore no drawn
  // curve, which lies in the convex hull of its control points — can deviate by
  // more than `tolerance` user units.
  const gateTol = tolerance;
  const referenceOps = coalesceLines(
    resolveOps(toAbsoluteSegments(original), gateTol),
    gateTol
  );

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
    // Resolve + coalesce the candidate identically to the reference and compare
    // drawn geometry within the geometric budget `gateTol`.
    const candidateOps = coalesceLines(
      resolveOps(toAbsoluteSegments(reparsed), gateTol),
      gateTol
    );
    if (!resolvedOpsEquivalent(referenceOps, candidateOps, gateTol)) {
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
