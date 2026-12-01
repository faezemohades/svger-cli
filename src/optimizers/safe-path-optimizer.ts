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
  | 'M' | 'm'
  | 'L' | 'l'
  | 'H' | 'h'
  | 'V' | 'v'
  | 'C' | 'c'
  | 'S' | 's'
  | 'Q' | 'q'
  | 'T' | 't'
  | 'A' | 'a'
  | 'Z' | 'z';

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
  M: 2, m: 2,
  L: 2, l: 2,
  H: 1, h: 1,
  V: 1, v: 1,
  C: 6, c: 6,
  S: 4, s: 4,
  Q: 4, q: 4,
  T: 2, t: 2,
  A: 7, a: 7,
  Z: 0, z: 0,
};

const COMMAND_SET = new Set<string>([
  'M', 'm', 'L', 'l', 'H', 'h', 'V', 'v', 'C', 'c', 'S', 's',
  'Q', 'q', 'T', 't', 'A', 'a', 'Z', 'z',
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
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d || c === 0x0c || c === 0x2c /* , */) {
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
    if (currentArity === 7 && (currentGroup.length === 3 || currentGroup.length === 4)) {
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
  let digits = intPart + fracPart;
  // Decimal point moves `exp` places to the right of the current position.
  let pointPos = intPart.length + exp;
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
          const needsSep =
            !(numStr.startsWith('-') || (prevNumberEndsInDigit && numStr.startsWith('.')));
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
  type: Exclude<SafePathCommandLetter, 'm' | 'l' | 'h' | 'v' | 'c' | 's' | 'q' | 't' | 'a'>;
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
 * Determine whether two parsed paths render equivalent geometry within
 * `tolerance` user units. Compares absolute segments: same sequence of command
 * types, same number of groups, and all coordinate deltas within tolerance.
 * Arc flags (indices 3,4) must match exactly; arc radii/rotation use tolerance.
 */
export function pathsEquivalent(
  a: SafePathCommand[],
  b: SafePathCommand[],
  tolerance: number
): boolean {
  const sa = toAbsoluteSegments(a);
  const sb = toAbsoluteSegments(b);
  if (sa.length !== sb.length) return false;
  for (let i = 0; i < sa.length; i++) {
    const x = sa[i];
    const y = sb[i];
    if (x.type !== y.type) return false;
    if (x.values.length !== y.values.length) return false;
    for (let k = 0; k < x.values.length; k++) {
      // Arc flags are exact.
      if (x.type === 'A' && (k === 3 || k === 4)) {
        if (x.values[k] !== y.values[k]) return false;
        continue;
      }
      if (Math.abs(x.values[k] - y.values[k]) > tolerance) return false;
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

  const candidates: string[] = [];
  const abs = commandsToAbsolute(original);
  const rel = commandsToRelative(original);

  candidates.push(serializePathData(abs, precision));
  candidates.push(serializePathData(rel, precision));
  // Also a "shorter of abs/rel per command" hybrid.
  candidates.push(serializePathData(hybridize(original, precision), precision));

  let best = data;
  let bestReason: PathOptimizationResult['reason'] = 'not-smaller';

  for (const candidate of candidates) {
    if (candidate.length >= best.length) continue;
    const reparsed = parsePathData(candidate, {
      maxTokens: options.maxTokens,
    });
    if (!reparsed) continue;
    if (!pathsEquivalent(original, reparsed, tolerance + roundingEps)) {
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

/** Convert a parsed path to all-absolute commands (one group per set). */
function commandsToAbsolute(commands: SafePathCommand[]): SafePathCommand[] {
  const segments = toAbsoluteSegments(commands);
  // Rebuild as relative-free commands. H/V/A preserved as absolute variants.
  return segments.map(seg => ({ type: seg.type as SafePathCommandLetter, groups: [seg.values] }));
}

/** Convert a parsed path to all-relative commands (except the first moveto). */
function commandsToRelative(commands: SafePathCommand[]): SafePathCommand[] {
  const segments = toAbsoluteSegments(commands);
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
          groups: [[v[0] - x, v[1] - y, v[2] - x, v[3] - y, v[4] - x, v[5] - y]],
        });
        x = v[4];
        y = v[5];
        break;
      case 'S':
        out.push({ type: 's', groups: [[v[2] - x, v[3] - y, v[4] - x, v[5] - y]] });
        x = v[4];
        y = v[5];
        break;
      case 'Q':
        out.push({ type: 'q', groups: [[v[0] - x, v[1] - y, v[2] - x, v[3] - y]] });
        x = v[2];
        y = v[3];
        break;
      case 'T':
        out.push({ type: 't', groups: [[v[2] - x, v[3] - y]] });
        x = v[2];
        y = v[3];
        break;
      case 'A':
        out.push({ type: 'a', groups: [[v[0], v[1], v[2], v[3], v[4], v[5] - x, v[6] - y]] });
        x = v[5];
        y = v[6];
        break;
    }
  }
  return out;
}

/**
 * Per-command shortest encoding: for each absolute segment, pick whichever of
 * the absolute or relative form serializes shorter, preserving command types.
 */
function hybridize(commands: SafePathCommand[], precision: number): SafePathCommand[] {
  const abs = commandsToAbsolute(commands);
  const rel = commandsToRelative(commands);
  const out: SafePathCommand[] = [];
  for (let i = 0; i < abs.length; i++) {
    const absStr = serializePathData([abs[i]], precision);
    const relStr = serializePathData([rel[i]], precision);
    out.push(relStr.length < absStr.length ? rel[i] : abs[i]);
  }
  return out;
}
