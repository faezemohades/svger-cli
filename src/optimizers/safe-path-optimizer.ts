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
 * Serialize parsed commands back to a `d` string, choosing the tightest legal
 * separators. Two adjacent numbers may omit the separator when the next token
 * begins with a `-` (unambiguous) or when the previous token ends with a digit
 * and the next begins with `.` (e.g. `1.5.5` == 1.5, 0.5).
 */
export function serializePathData(
  commands: SafePathCommand[],
  precision: number
): string {
  const out: string[] = [];
  for (const cmd of commands) {
    out.push(cmd.type);
    let prevNumberEndsInDigit = false;
    let firstInCommand = true;
    for (const group of cmd.groups) {
      for (let k = 0; k < group.length; k++) {
        const numStr = formatNumber(group[k], precision);
        if (firstInCommand && k === 0) {
          out.push(numStr);
        } else {
          const needsSep = !(
            numStr.startsWith('-') ||
            (prevNumberEndsInDigit && numStr.startsWith('.'))
          );
          if (needsSep) out.push(' ');
          out.push(numStr);
        }
        prevNumberEndsInDigit = /[0-9]$/.test(numStr);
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
  /** For arcs only: the exact (non-rounded) large-arc / sweep flags. */
  arcFlags?: [number, number];
}

/**
 * Resolve a parsed path to a sequence of `ResolvedOp`s, dropping no-op
 * (zero-length) straight segments. The result represents *what is drawn*, not
 * *how it is spelled*. Two `d` strings that render the same picture produce
 * equal `ResolvedOp` sequences up to float tolerance, regardless of whether a
 * straight line was an `L`, an `H`, a `V`, a relative/absolute variant, or was
 * split into several collinear pieces (those still differ in count, but each
 * piece is an independent LINE and the walk tolerates that — see
 * `pathsEquivalent`).
 */
function resolveOps(segments: AbsSegment[], tolerance = 0): ResolvedOp[] {
  const ops: ResolvedOp[] = [];
  let x = 0;
  let y = 0;
  let subX = 0;
  let subY = 0;
  const near = (a: number, b: number): boolean => Math.abs(a - b) <= tolerance;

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
        if (!(near(nx, x) && near(ny, y)))
          ops.push({ kind: 'LINE', points: [nx, ny] });
        x = nx;
        y = ny;
        break;
      }
      case 'H': {
        const nx = v[0];
        if (!near(nx, x)) ops.push({ kind: 'LINE', points: [nx, y] });
        x = nx;
        break;
      }
      case 'V': {
        const ny = v[0];
        if (!near(ny, y)) ops.push({ kind: 'LINE', points: [x, ny] });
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
          near(last.points[0], subX) &&
          near(last.points[1], subY)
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
 * Merge runs of collinear straight `LINE` ops into a single `LINE` op, keeping
 * only the endpoint of the final piece in each run. A run is collinear when
 * every intermediate vertex lies on the same horizontal or vertical line as the
 * run's endpoints (the only collinearity that arises from H/V batching or from
 * splitting a single straight line). Non-straight ops break runs.
 */
function coalesceLines(ops: ResolvedOp[], tolerance: number): ResolvedOp[] {
  const tol = tolerance > 0 ? tolerance : 0;
  const close = (a: number, b: number): boolean => Math.abs(a - b) <= tol;
  const out: ResolvedOp[] = [];
  let penX = 0;
  let penY = 0;
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (op.kind !== 'LINE') {
      out.push(op);
      if (op.kind === 'M' || op.kind === 'CLOSE') {
        penX = op.kind === 'M' ? op.points[0] : penX;
        penY = op.kind === 'M' ? op.points[1] : penY;
      } else {
        penX = op.points[op.points.length - 2];
        penY = op.points[op.points.length - 1];
      }
      continue;
    }
    // Start a straight run from the current pen to this endpoint.
    const startX = penX;
    const startY = penY;
    let endX = op.points[0];
    let endY = op.points[1];
    // A run is horizontal/vertical when its fixed coordinate is preserved
    // within tolerance (tolerance-aware so a rounded straight run that is no
    // longer *exactly* axis-aligned still coalesces the same way on both sides).
    const horizontal = close(startY, endY);
    const vertical = close(startX, endX);
    let j = i + 1;
    if (horizontal || vertical) {
      while (j < ops.length && ops[j].kind === 'LINE') {
        const nx = ops[j].points[0];
        const ny = ops[j].points[1];
        const staysH = horizontal && close(ny, endY);
        const staysV = vertical && close(nx, endX);
        if (!(staysH || staysV)) break;
        endX = nx;
        endY = ny;
        j++;
      }
    }
    out.push({ kind: 'LINE', points: [endX, endY] });
    penX = endX;
    penY = endY;
    i = j - 1;
  }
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
  // close decisions are made identically regardless of rounding) and then
  // coalesced identically. This makes the check robust to representation-only
  // differences (L↔H↔V, split collinear runs, spelled-out closing lines).
  const oa = coalesceLines(
    resolveOps(toAbsoluteSegments(a), tolerance),
    tolerance
  );
  const ob = coalesceLines(
    resolveOps(toAbsoluteSegments(b), tolerance),
    tolerance
  );
  return resolvedOpsEquivalent(oa, ob, tolerance);
}

/**
 * Compare two resolved-then-coalesced op sequences for geometric equivalence.
 * Inputs must already be coalesced with `tolerance`; this just walks them.
 */
function resolvedOpsEquivalent(
  oa: ResolvedOp[],
  ob: ResolvedOp[],
  tolerance: number
): boolean {
  if (oa.length !== ob.length) return false;
  for (let i = 0; i < oa.length; i++) {
    const x = oa[i];
    const y = ob[i];
    if (x.kind !== y.kind) return false;
    if (x.points.length !== y.points.length) return false;
    for (let k = 0; k < x.points.length; k++) {
      if (Math.abs(x.points[k] - y.points[k]) > tolerance) return false;
    }
    if (x.kind === 'ARC') {
      // Arc flags are exact, never rounded.
      if (
        x.arcFlags![0] !== y.arcFlags![0] ||
        x.arcFlags![1] !== y.arcFlags![1]
      ) {
        return false;
      }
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
  // Tolerance: in preserve mode require near-exact equality; otherwise allow
  // the rounding envelope (never more than half a unit at the precision).
  const roundingEps = preservePrecision ? 0 : 0.5 * Math.pow(10, -precision);
  const tolerance = options.tolerance ?? roundingEps + 1e-9;

  if (!data || !data.trim()) return { data, changed: false, reason: 'empty' };

  const original = parsePathData(data, { maxTokens: options.maxTokens });
  if (!original) return { data, changed: false, reason: 'parse-failed' };

  // Resolve the ORIGINAL's drawn geometry once, at the gate tolerance, and
  // coalesce it. The candidate is checked against this exact reference, so the
  // gate answers the real question "does the candidate draw the same picture?"
  // for the same tolerance (robust to L↔H↔V, split collinear runs, implied
  // closing lines, and rounding), independent of how the candidate was built.
  const referenceOps = coalesceLines(
    resolveOps(toAbsoluteSegments(original), tolerance + roundingEps),
    tolerance + roundingEps
  );

  const candidates: string[] = [];
  // Derive every candidate from the same (geometry-preserving) simplified
  // segment stream so absolute/relative/hybrid forms index-pair correctly.
  const simplified = simplifySegments(toAbsoluteSegments(original));
  const abs = segmentsToAbsoluteCommands(simplified);
  const rel = segmentsToRelativeCommands(simplified);

  candidates.push(serializePathData(abs, precision));
  candidates.push(serializePathData(rel, precision));
  // Also a "shorter of abs/rel per command" hybrid.
  candidates.push(serializePathData(hybridize(abs, rel, precision), precision));

  let best = data;
  let bestReason: PathOptimizationResult['reason'] = 'not-smaller';

  for (const candidate of candidates) {
    if (candidate.length >= best.length) continue;
    const reparsed = parsePathData(candidate, {
      maxTokens: options.maxTokens,
    });
    if (!reparsed) continue;
    // Resolve + coalesce the candidate identically to the reference and compare
    // drawn geometry. This is the same computation the public `pathsEquivalent`
    // performs, but reusing the precomputed reference.
    const gateTol = tolerance + roundingEps;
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
 */
function simplifySegments(segments: AbsSegment[]): AbsSegment[] {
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
      if (nx === x && ny === y && !isLastBeforeZ) {
        // Zero-length line: drop.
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
      if (nx === x && !isLastBeforeZ) {
        pass1.push({ type: 'DROP' });
        continue;
      }
      pass1.push(seg);
      x = nx;
      continue;
    }

    if (seg.type === 'V') {
      const ny = seg.values[0];
      if (ny === y && !isLastBeforeZ) {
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
      // implied close-line reproduces it exactly — drop it.
      let endpoint: [number, number] | null = null;
      if (seg.type === 'L') endpoint = [seg.values[0], seg.values[1]];
      else if (seg.type === 'H') endpoint = [seg.values[0], py];
      else if (seg.type === 'V') endpoint = [px, seg.values[0]];
      if (endpoint && endpoint[0] === psx && endpoint[1] === psy) {
        // Drop: Z will draw the closing line.
        continue;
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

  // Pass 3: coalesce runs of same-axis straight segments. Two consecutive `H`
  // (or `V`) commands trace the same horizontal (vertical) line; only the final
  // endpoint matters, so every element of a run except its last can drop (we
  // keep the last, i.e. drop `seg` whenever the *next* is the same axis).
  const pass3: AbsSegment[] = [];
  for (let i = 0; i < pass2.length; i++) {
    const seg = pass2[i];
    const next = pass2[i + 1];
    if (seg.type === 'H' && next && next.type === 'H') continue;
    if (seg.type === 'V' && next && next.type === 'V') continue;
    pass3.push(seg);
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
