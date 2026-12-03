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
 * The kind of geometry a resolved operation draws.
 *
 * `OPEN` is a bare `M` at the START of the path that begins no drawing at all
 * (the spec: a trailing move-to with no following draw). A `M` that is followed
 * by a draw is a *subpath start* and is represented by the first op of that
 * subpath (which carries `subpathStart: true`). Encoded as its own kind so the
 * serialized traversal has no unused overlap.
 */
type ResolvedKind =
  | 'OPEN'
  | 'MOVE'
  | 'LINE'
  | 'CUBIC'
  | 'QUAD'
  | 'ARC'
  | 'CLOSE';

/**
 * One drawn operation, in absolute coordinates, independent of the
 * absolute/relative and L↔H↔V spelling. This is the *only* geometry the gate
 * reasons about: it is derived exactly (no sampling), so validation can be
 * sound.
 *
 * Every op is a closed-form primitive with an exact start and end point:
 *   - `MOVE`:  starts a subpath; `sub.path` is its start `[x,y]`.
 *   - `LINE`:  straight from `to.line.from` to `to.line.to`.
 *   - `CUBIC`: cubic Bézier `[c1x,c1y,c2x,c2y,eX,eY]` from the op's start.
 *   - `QUAD`:  quadratic Bézier `[cx,cy,eX,eY]` from the op's start.
 *   - `ARC`:   elliptical `[rx,ry,rotation,largeArc,sweep,eX,eY]` from the start.
 *   - `CLOSE`: straight from the op's start back to the subpath start.
 */
interface ResolvedOp {
  kind: ResolvedKind;
  start: [number, number];
  end: [number, number];
  /** The subpath start this op belongs to (for CLOSE and subpath anchoring). */
  sub: [number, number];
  /** True iff this op is the first of a (new) subpath. */
  subpathStart: boolean;
  /** True iff this op closes its subpath (only for CLOSE). */
  closesSubpath?: boolean;
  /**
   * Discriminated payload keyed by {@link kind} (present only for the
   * matching kind). Access via a cast after the `kind` check.
   */
  to?: ResolvedPayload;
}

/** Payload variants, each tagged by the primitive it describes. */
type ResolvedPayload =
  | { kind: 'LINE'; line: { from: [number, number]; to: [number, number] } }
  | { kind: 'CUBIC'; cubic: number[] }
  | { kind: 'QUAD'; quad: number[] }
  | { kind: 'ARC'; arc: number[] };

/**
 * Resolve a parsed path to its exact drawn-op sequence.
 *
 * This is a *pure, exact* translation: it never rounds, never samples and never
 * drops a segment. The only structural normalisation is that a straight segment
 * that ends exactly where it starts (a zero-length `L`/`H`/`V`, which draws
 * nothing) is dropped, and an explicit straight closing line that returns
 * exactly to the subpath start immediately before a `Z` is folded into that `Z`
 * (both draw the identical pixel). Every other op is preserved in order, so the
 * sequence fully describes *what the pen draws*.
 */
function resolveOps(segments: AbsSegment[], _tolerance: number): ResolvedOp[] {
  const ops: ResolvedOp[] = [];
  let x = 0;
  let y = 0;
  let subX = 0;
  let subY = 0;
  // Whether the current subpath has drawn anything since its `M`. A subpath is
  // only "open" (a drawable) once it has at least one drawing op.
  let hasDrawnInSub = false;
  // The subpath start of a just-seen `M`, materialised as a `MOVE` the moment
  // the subpath draws anything (or, if it never draws, as a trailing `OPEN`).
  let pendingMovePt: [number, number] | null = null;
  const exact = (ax: number, ay: number, bx: number, by: number): boolean =>
    ax === bx && ay === by;

  const flushPendingMove = (): void => {
    if (pendingMovePt) {
      const [mx, my] = pendingMovePt;
      ops.push({
        kind: 'MOVE',
        start: [mx, my],
        end: [mx, my],
        sub: [mx, my],
        subpathStart: true,
      });
      pendingMovePt = null;
    }
  };

  const emit = (op: ResolvedOp): void => {
    // When the first draw op of a subpath arrives, flush the pending MOVE first
    // so the subpath start is anchored in the traversal.
    flushPendingMove();
    ops.push(op);
  };

  for (const seg of segments) {
    const v = seg.values;
    switch (seg.type) {
      case 'M': {
        pendingMovePt = [v[0], v[1]];
        x = v[0];
        y = v[1];
        subX = x;
        subY = y;
        hasDrawnInSub = false;
        break;
      }
      case 'L': {
        const from: [number, number] = [x, y];
        const to: [number, number] = [v[0], v[1]];
        x = v[0];
        y = v[1];
        if (exact(from[0], from[1], to[0], to[1])) break;
        emit({
          kind: 'LINE',
          start: from,
          end: to,
          sub: [subX, subY],
          subpathStart: !hasDrawnInSub,
          to: { kind: 'LINE', line: { from, to } },
        });
        hasDrawnInSub = true;
        break;
      }
      case 'H': {
        const from: [number, number] = [x, y];
        const to: [number, number] = [v[0], y];
        x = v[0];
        if (exact(from[0], from[1], to[0], to[1])) break;
        emit({
          kind: 'LINE',
          start: from,
          end: to,
          sub: [subX, subY],
          subpathStart: !hasDrawnInSub,
          to: { kind: 'LINE', line: { from, to } },
        });
        hasDrawnInSub = true;
        break;
      }
      case 'V': {
        const from: [number, number] = [x, y];
        const to: [number, number] = [x, v[0]];
        y = v[0];
        if (exact(from[0], from[1], to[0], to[1])) break;
        emit({
          kind: 'LINE',
          start: from,
          end: to,
          sub: [subX, subY],
          subpathStart: !hasDrawnInSub,
          to: { kind: 'LINE', line: { from, to } },
        });
        hasDrawnInSub = true;
        break;
      }
      case 'C':
      case 'S': {
        const from: [number, number] = [x, y];
        const cubic = [v[0], v[1], v[2], v[3], v[4], v[5]];
        const to: [number, number] = [v[4], v[5]];
        x = to[0];
        y = to[1];
        emit({
          kind: 'CUBIC',
          start: from,
          end: to,
          sub: [subX, subY],
          subpathStart: !hasDrawnInSub,
          to: { kind: 'CUBIC', cubic },
        });
        hasDrawnInSub = true;
        break;
      }
      case 'Q':
      case 'T': {
        const from: [number, number] = [x, y];
        const quad = [v[0], v[1], v[2], v[3]];
        const to: [number, number] = [v[2], v[3]];
        x = to[0];
        y = to[1];
        emit({
          kind: 'QUAD',
          start: from,
          end: to,
          sub: [subX, subY],
          subpathStart: !hasDrawnInSub,
          to: { kind: 'QUAD', quad },
        });
        hasDrawnInSub = true;
        break;
      }
      case 'A': {
        const from: [number, number] = [x, y];
        const to: [number, number] = [v[5], v[6]];
        x = to[0];
        y = to[1];
        // Per SVG: an arc whose endpoints coincide draws nothing.
        if (exact(from[0], from[1], to[0], to[1])) break;
        emit({
          kind: 'ARC',
          start: from,
          end: to,
          sub: [subX, subY],
          subpathStart: !hasDrawnInSub,
          to: { kind: 'ARC', arc: [v[0], v[1], v[2], v[3], v[4]] },
        });
        hasDrawnInSub = true;
        break;
      }
      case 'Z': {
        // A straight segment that returns exactly to the subpath start is
        // implied by the close (`Z` draws the same line). Fold it into the close
        // so the traversal reflects what is drawn.
        const last = ops[ops.length - 1];
        if (
          last &&
          last.kind === 'LINE' &&
          !last.closesSubpath &&
          exact(last.end[0], last.end[1], subX, subY)
        ) {
          ops.pop();
        }
        flushPendingMove();
        ops.push({
          kind: 'CLOSE',
          start: [x, y],
          end: [subX, subY],
          sub: [subX, subY],
          subpathStart: false,
          closesSubpath: true,
        });
        x = subX;
        y = subY;
        hasDrawnInSub = false;
        break;
      }
    }
  }
  // A trailing move that never draws is a degenerate open that paints nothing.
  if (pendingMovePt) {
    const [mx, my] = pendingMovePt;
    ops.push({
      kind: 'OPEN',
      start: [mx, my],
      end: [mx, my],
      sub: [mx, my],
      subpathStart: false,
    });
  }
  return ops;
}

/**
 * Determine whether two parsed paths render equivalent geometry within
 * `tolerance` user units.
 *
 * Both paths are resolved to their exact drawn-op sequences (`resolveOps`),
 * which erase the absolute/relative and L↔H↔V spelling differences and drop
 * only pixel-identical zero-length segments and implied closing lines. The two
 * sequences are then compared by `drawnPathsWithinTolerance`, a SOUND,
 * fail-closed, linear-time checker that never samples (see its docs).
 */
export function pathsEquivalent(
  a: SafePathCommand[],
  b: SafePathCommand[],
  tolerance: number
): boolean {
  const rawA = resolveOps(toAbsoluteSegments(a), tolerance);
  const rawB = resolveOps(toAbsoluteSegments(b), tolerance);
  return drawnPathsWithinTolerance(rawA, rawB, tolerance);
}

/**
 * Work budget for the equivalence gate: point-to-polyline distance charges one
 * unit per (vertex, segment) pair, capped at a fixed multiple of the drawn-op
 * count. Representative inputs (one side reduced to few segments) stay linear;
 * adversarial quadratic inputs (two large turning-vertex polylines) exceed the
 * cap and fail closed (`false`) rather than run unbounded.
 */
const GATE_WORK_FACTOR = 16;

function euclid(ax: number, ay: number, bx: number, by: number): number {
  return Math.hypot(ax - bx, ay - by);
}

function isFinitePt(p: [number, number] | number[]): boolean {
  return Number.isFinite(p[0]) && Number.isFinite(p[1]);
}

/**
 * Reduce a maximal run of straight `LINE` ops to its *non-droppable* vertices:
 * the run's start point, then every vertex at which the ordered traversal
 * REVERSES or TURNS (the incoming and outgoing directions are not parallel),
 * then the run's end point.
 *
 * Within a straight run, all points lie on a single line. An interior vertex at
 * which the traversal keeps its direction (monotone collinear) lies *on* the
 * line between its neighbors — dropping it moves the drawn stroke by exactly
 * zero. A vertex at which the direction *changes* (a reversal/backtrack, or a
 * genuine corner between two collinear-but-differently-axial pieces) is a
 * turning point and is kept. Thus the reduced vertex chain reproduces the exact
 * drawn path (bit-for-bit, up to floating point) of the run, and two collinear
 * runs that were re-split differently reduce to the same chain.
 */
function reduceLineRun(run: ResolvedOp[]): Array<[number, number]> {
  const chain: Array<[number, number]> = [run[0].start];
  for (const op of run) chain.push(op.end);
  const keep: Array<[number, number]> = [chain[0]];
  for (let k = 1; k < chain.length - 1; k++) {
    const prev = chain[k - 1];
    const cur = chain[k];
    const next = chain[k + 1];
    const inX = cur[0] - prev[0];
    const inY = cur[1] - prev[1];
    const outX = next[0] - cur[0];
    const outY = next[1] - cur[1];
    const inLen = Math.hypot(inX, inY);
    const outLen = Math.hypot(outX, outY);
    if (inLen === 0 || outLen === 0) continue;
    // Parallel (same or opposite direction) ⇒ the vertex is collinear and
    // removable. Any other angle is a genuine turn ⇒ keep it.
    const cross = inX * outY - inY * outX;
    const dot = inX * outX + inY * outY;
    const parallel = Math.abs(cross) <= 1e-12 * inLen * outLen && dot > 0;
    if (!parallel) keep.push(cur);
  }
  const last = chain[chain.length - 1];
  keep.push(last);
  return keep;
}

/**
 * Group a drawn-op sequence into *subpath segments*: each subpath is preceded by
 * a `MOVE`/`OPEN` anchor and consists of zero or more geometric ops (lines,
 * curves, arcs) optionally ended by its own `CLOSE`.
 *
 * Within a subpath, straight-line ops are reduced (`reduceLineRun`) to their
 * turning-vertex chain, then re-expanded into canonical `LINE` primitives.
 * Curves and arcs stay as exact primitives. The reduced subpath drawing is
 * therefore a list of closed-form primitives that reproduce the exact drawn
 * geometry with no interior redundancy.
 */
interface ReducedSubpath {
  anchor: 'MOVE' | 'OPEN';
  start: [number, number];
  /** Ordered drawn primitives (LINE/CUBIC/QUAD/ARC) and a trailing CLOSE. */
  prims: ReducedPrim[];
}

type ReducedPrim =
  | { kind: 'LINE'; from: [number, number]; to: [number, number] }
  | { kind: 'CUBIC'; start: [number, number]; pts: number[] }
  | { kind: 'QUAD'; start: [number, number]; pts: number[] }
  | {
      kind: 'ARC';
      start: [number, number];
      end: [number, number];
      arc: number[];
    }
  | { kind: 'CLOSE' };

/**
 * Split a drawn-op list into reduced subpaths. Returns `{ subpaths }` on success
 * or `null` if the structure cannot be represented (which the caller treats as
 * a fail-closed `false`).
 */
function reduceIntoSubpaths(ops: ResolvedOp[]): ReducedSubpath[] | null {
  const subpaths: ReducedSubpath[] = [];
  let i = 0;
  while (i < ops.length) {
    const anchorOp = ops[i];
    if (anchorOp.kind !== 'MOVE' && anchorOp.kind !== 'OPEN') {
      // Geometry without a subpath anchor — cannot happen from resolveOps, but
      // stay fail-closed if it ever does.
      return null;
    }
    const anchor: 'MOVE' | 'OPEN' = anchorOp.kind;
    const start: [number, number] = anchorOp.start;
    i++;
    // Gather the ops of this subpath up to (and including) its CLOSE.
    const runOps: ResolvedOp[] = [];
    let closed = false;
    while (i < ops.length) {
      const op = ops[i];
      if (op.kind === 'MOVE' || op.kind === 'OPEN') break;
      runOps.push(op);
      i++;
      if (op.kind === 'CLOSE') {
        closed = true;
        break;
      }
    }
    const prims = reduceRunPrims(runOps);
    if (closed) prims.push({ kind: 'CLOSE' });
    subpaths.push({ anchor, start, prims });
  }
  return subpaths;
}

/**
 * Reduce a subpath's ops (between anchor and close) into primitives.
 *
 * Straight-line ops are collapsed into their *turning-vertex* chain
 * (`reduceLineRun`): monotone-collinear interior vertices are dropped (they lie
 * exactly on the retained segment, so point-to-polyline distance is unchanged),
 * while every turning vertex — a corner, reversal, or overshoot — is retained.
 * Curves and arcs are kept whole.
 */
function reduceRunPrims(ops: ResolvedOp[]): ReducedPrim[] {
  const out: ReducedPrim[] = [];
  let i = 0;
  while (i < ops.length) {
    const op = ops[i];
    if (op.kind === 'LINE') {
      // Collect the maximal straight run.
      let j = i;
      while (j < ops.length && ops[j].kind === 'LINE') j++;
      const chain = reduceLineRun(ops.slice(i, j));
      for (let k = 0; k + 1 < chain.length; k++) {
        out.push({ kind: 'LINE', from: chain[k], to: chain[k + 1] });
      }
      i = j;
      continue;
    }
    if (op.kind === 'CUBIC') {
      out.push({
        kind: 'CUBIC',
        start: op.start,
        pts: (op.to as { kind: 'CUBIC'; cubic: number[] }).cubic,
      });
    } else if (op.kind === 'QUAD') {
      out.push({
        kind: 'QUAD',
        start: op.start,
        pts: (op.to as { kind: 'QUAD'; quad: number[] }).quad,
      });
    } else if (op.kind === 'ARC') {
      out.push({
        kind: 'ARC',
        start: op.start,
        end: op.end,
        arc: (op.to as { kind: 'ARC'; arc: number[] }).arc,
      });
    }
    // CLOSE is handled by the subpath grouping layer, not here.
    i++;
  }
  return out;
}

/** Two points within `eps` (Euclidean). */
function near(a: [number, number], b: [number, number], eps: number): boolean {
  return euclid(a[0], a[1], b[0], b[1]) <= eps;
}

/** Euclidean distance from a point to a closed segment. */
function pointSegDist(
  p: [number, number],
  a: [number, number],
  b: [number, number]
): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return Math.hypot(p[0] - a[0], p[1] - a[1]);
  let t = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

/**
 * Distance from a point to a polyline (min over its segments). A single-vertex
 * polyline is treated as a point.
 */
function pointPolyDist(
  p: [number, number],
  poly: Array<[number, number]>
): number {
  if (poly.length === 0) return Infinity;
  if (poly.length === 1)
    return Math.hypot(p[0] - poly[0][0], p[1] - poly[0][1]);
  let best = Infinity;
  for (let i = 0; i + 1 < poly.length; i++) {
    const d = pointSegDist(p, poly[i], poly[i + 1]);
    if (d < best) best = d;
  }
  return best;
}

/**
 * The ordered *reversal/extremum* vertices of a straight polyline: every
 * interior vertex at which the traversal backtracks — 0→10→5 reverses at 10;
 * 0→10.5→10 overshoots and reverses at 10.5; an interior dip 0→4.25→2.75→7.25
 * reverses at 4.25 and again at 2.75. A monotone corner (0,0)→(10,0.08)→(30,0)
 * does NOT reverse and is not returned (its perpendicular offset is judged by
 * the Hausdorff certificate instead).
 *
 * These are exactly the vertices a geometry-preserving merge may never drop:
 * collapsing across a reversal changes *which pixels are visited in what order*
 * even though the set of covered points — and therefore the Hausdorff distance —
 * can be identical (a dip whose extent lies inside the chord has zero set-
 * Hausdorff but a different traversal). So they are matched by *vertex
 * coincidence*, not by "point lies on the other polyline": a dropped extremum
 * (e.g. 4.25 in the dip) is not a candidate vertex at all.
 */
function reversalVertices(
  poly: Array<[number, number]>
): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (let i = 1; i + 1 < poly.length; i++) {
    const prev = poly[i - 1];
    const cur = poly[i];
    const next = poly[i + 1];
    const inX = cur[0] - prev[0];
    const inY = cur[1] - prev[1];
    const outX = next[0] - cur[0];
    const outY = next[1] - cur[1];
    const inLen = Math.hypot(inX, inY);
    const outLen = Math.hypot(outX, outY);
    if (inLen === 0 || outLen === 0) continue;
    // A reversal is a backtrack along (near) collinear legs: cross ≈ 0 and the
    // outgoing step points opposite the incoming one (dot < 0).
    const cross = inX * outY - inY * outX;
    const dot = inX * outX + inY * outY;
    const collinear = Math.abs(cross) <= 1e-12 * inLen * outLen;
    if (collinear && dot < 0) out.push(cur);
  }
  return out;
}

/**
 * Every reversal vertex of `reversals` must *coincide* (within `eps`) with a
 * vertex of `verts`, matched in order (both are subsequences of the same
 * traversal, so a forward-scanning two-pointer is exact and linear). A vertex
 * that merely lies *on* the other polyline does not count — only an actual
 * vertex does — so a dropped interior extremum (which has zero set-Hausdorff)
 * is still rejected. Work is charged to the shared budget.
 */
function reversalsReachedByVertices(
  reversals: Array<[number, number]>,
  verts: Array<[number, number]>,
  eps: number,
  work: { count: number; cap: number }
): boolean {
  let j = 0;
  for (const r of reversals) {
    let matched = false;
    while (j < verts.length) {
      work.count++;
      if (work.count > work.cap) return false;
      if (near(r, verts[j], eps)) {
        matched = true;
        j++;
        break;
      }
      j++;
    }
    if (!matched) return false;
  }
  return true;
}

/**
 * Is `shorter` an ORDER-PRESERVING subsequence of `longer` within `eps`?
 *
 * Each vertex of `shorter` must coincide (within `eps`) with a distinct vertex
 * of `longer`, matched greedily forward so the *order* is preserved. This is a
 * needed certificate for the unequal-length (merge/re-split) branch of
 * `straightGroupsEquivalent`: a legitimate merge/re-split of a straight run
 * yields a shorter chain whose remaining vertices are exactly a subset, in
 * order, of the longer chain. A traversal-ORDER change — e.g. tracing a square
 * in a different route so the same point set is visited in a different order
 * (the SEC-INC-001 Finding 1 counterexample) — is NOT an ordered subsequence of
 * the reference and is rejected, even though both chains cover the same point
 * set (so set-Hausdorff alone would wrongly accept it).
 *
 * Greedy forward matching is exact for the "is there any order-preserving
 * embedding" question. Work is charged to the shared budget (fail-closed).
 */
function isOrderedSubsequenceWithin(
  shorter: Array<[number, number]>,
  longer: Array<[number, number]>,
  eps: number,
  work: { count: number; cap: number }
): boolean {
  let j = 0;
  for (const p of shorter) {
    let matched = false;
    while (j < longer.length) {
      work.count++;
      if (work.count > work.cap) return false;
      if (near(p, longer[j], eps)) {
        matched = true;
        j++;
        break;
      }
      j++;
    }
    if (!matched) return false;
  }
  return true;
}

/**
 * The ordered vertices of a straight-run primitive group (the `LINE`s between
 * two barriers, or the whole subpath if there are none). The first vertex is the
 * group's start; each subsequent vertex is a `LINE.to`.
 */
function lineGroupVertices(
  group: Array<Extract<ReducedPrim, { kind: 'LINE' }>>
): Array<[number, number]> {
  if (group.length === 0) return [];
  const pts: Array<[number, number]> = [group[0].from];
  for (const seg of group) pts.push(seg.to);
  return pts;
}

/**
 * Compare two *ordered straight polyline* groups under EXACT certificates (the
 * sound replacement for the old subsampled Hausdorff):
 *
 *   (1) **Reversal-vertex coincidence** (`reversalVertices` +
 *       `reversalsReachedByVertices`, both directions) — every backtrack
 *       extremum of each side must coincide with an actual *vertex* of the
 *       other side. This is required because set-Hausdorff alone cannot see an
 *       interior dip whose extent lies inside its own chord (e.g.
 *       `0→4.25→2.75→7.25` flattened to `0→7.25`): every source vertex still
 *       lies ON the chord, so the Hausdorff distance is zero, yet the traversal
 *       is different. Matching by vertex coincidence rejects a dropped extremum
 *       because it is not a vertex of the other side at all.
 *   (2) **Symmetric Hausdorff** — every vertex of each side must lie within
 *       `eps` of the other side's polyline (point-to-segment, exact). This bounds
 *       perpendicular excursions that the reversal certificate cannot see
 *       (e.g. `M0 0L10 0.08L30 0` vs its chord), and it is EXACT — no sampling —
 *       so a violation between two vertices can never be skipped.
 *   (3) **Ordered-subsequence certificate** (`isOrderedSubsequenceWithin`,
 *       both directions) — the shorter chain's vertices must appear, *in order*,
 *       as a subsequence of the longer chain's vertices. Certificates (1) and
 *       (2) are both *set*-based: they accept whenever the two polylines cover
 *       the same point *set* within the budget, regardless of traversal order.
 *       That is enough when the routes match, but it wrongly accepts a
 *       traversal-ORDER change that visits the same set of points in a different
 *       sequence — the SEC-INC-001 Finding 1 counterexample, where a square is
 *       retraced by a diagonal-first route (`M0 0L10 0L10 10L0 10` vs
 *       `M0 0L10 10L10 0L0 0L0 10`): after `reduceLineRun` the two chains have
 *       *unequal* lengths (4 vs 5), neither has reversal vertices, and every
 *       vertex of each lies on the other's polyline, so (1)+(2) pass. The
 *       ordered-subsequence check rejects it because the shorter chain's
 *       vertices are not an in-order subset of the longer chain. A legitimate
 *       merge/re-split only *removes* monotone-collinear interior vertices, so
 *       its surviving vertices ARE an ordered subsequence of the original — that
 *       case still passes.
 *
 * All certificates are exact; work is charged to the shared `work` budget
 * (fail-closed).
 */
function straightGroupsEquivalent(
  va: Array<[number, number]>,
  vb: Array<[number, number]>,
  eps: number,
  work: { count: number; cap: number }
): boolean {
  if (va.length === 0 || vb.length === 0) return va.length === vb.length;
  // Endpoints must coincide (a trailing backtrack changes where the group —
  // and the pen — ends, e.g. `0→5→10→5` vs `0→5→10`).
  if (
    !near(va[0], vb[0], eps) ||
    !near(va[va.length - 1], vb[vb.length - 1], eps)
  ) {
    return false;
  }
  // (1) Reversal-vertex coincidence, both directions.
  if (
    !reversalsReachedByVertices(reversalVertices(va), vb, eps, work) ||
    !reversalsReachedByVertices(reversalVertices(vb), va, eps, work)
  ) {
    return false;
  }
  // (2) Symmetric Hausdorff.
  //
  // Fast path (the common case: a representation-only change or per-vertex
  // rounding, so the vertex counts are equal after reduction): compare
  // vertex-to-vertex in order. This is an exact bound (it implies the symmetric
  // Hausdorff is within `eps`, and is itself required for a shape-preserving
  // correspondence) and runs in O(n). Two equal-length chains that match
  // vertex-for-vertex are, by construction, also an ordered subsequence of each
  // other, so certificate (3) is satisfied too and no extra check is needed.
  if (va.length === vb.length) {
    work.count += va.length;
    if (work.count > work.cap) return false;
    for (let k = 0; k < va.length; k++) {
      if (!near(va[k], vb[k], eps)) return false;
    }
    return true;
  }
  // General path (a legitimate merge/re-split shortens one side).
  //
  // (2) Exact symmetric Hausdorff: every vertex within `eps` of the other
  // polyline. One side is the reduced (short) chain, so this stays bounded.
  for (const p of va) {
    work.count += vb.length;
    if (work.count > work.cap) return false;
    if (pointPolyDist(p, vb) > eps) return false;
  }
  for (const p of vb) {
    work.count += va.length;
    if (work.count > work.cap) return false;
    if (pointPolyDist(p, va) > eps) return false;
  }
  // (3) Ordered-subsequence certificate, both directions. A legitimate merge
  // removes only monotone-collinear interior vertices, so the shorter chain is
  // an in-order subset of the longer. A traversal-ORDER change (same point set,
  // different route) is not, and is rejected.
  const shorter = va.length <= vb.length ? va : vb;
  const longer = va.length <= vb.length ? vb : va;
  if (!isOrderedSubsequenceWithin(shorter, longer, eps, work)) return false;
  return true;
}

/** CUBIC↔CUBIC / QUAD↔QUAD: same point count and every point within `eps`. */
function curvesEqual(
  a: { start: [number, number]; pts: number[] },
  b: { start: [number, number]; pts: number[] },
  eps: number
): boolean {
  if (a.pts.length !== b.pts.length) return false;
  if (!near(a.start, b.start, eps)) return false;
  for (let q = 0; q + 1 < a.pts.length; q += 2) {
    if (euclid(a.pts[q], a.pts[q + 1], b.pts[q], b.pts[q + 1]) > eps) {
      return false;
    }
  }
  return true;
}

/**
 * ARC↔ARC equivalence gate (SEC-INC-001 / Finding 2 containment).
 *
 * Containment rationale: difference in a single arc parameter *within* a
 * coordinate tolerance does NOT bound the rendered geometric deviation. Two
 * arcs whose radii, rotation, or endpoints differ by less than `eps` can sweep
 * visibly different curves (e.g. a radius pair just above/below the endpoint
 * distance crosses the SVG "scale up radii" special case and the drawn arc
 * changes shape entirely). A tolerance-based comparison therefore cannot
 * certify arc equivalence.
 *
 * To fail closed, an arc is treated as equivalent to the reference only when
 * its descriptor is **exactly** equal: identical endpoints, radii, rotation and
 * both flags, bit for bit. Any coordinate rounding or merge that perturbs an
 * arc — even by less than a tolerance step — is rejected, so the caller keeps
 * the original admitted path (`optLevel` conservative containment). This is a
 * deliberate restriction, not a redesign: the rewrite pipeline may still round
 * and re-encode arcs, but a rounded arc that is not bit-identical to the source
 * arc will simply not be selected.
 *
 * `eps` is retained in the signature for call-site symmetry and future use but
 * must NOT loosen arc equivalence; the `start`/`end`/descriptor are compared
 * exactly.
 */
function arcsEqual(
  a: { start: [number, number]; end: [number, number]; arc: number[] },
  b: { start: [number, number]; end: [number, number]; arc: number[] },
  _eps: number
): boolean {
  // Endpoints must be bit-identical (an arc endpoint is a positional
  // coordinate; combined with a differing radius the deviation is unbounded).
  if (a.start[0] !== b.start[0] || a.start[1] !== b.start[1]) return false;
  if (a.end[0] !== b.end[0] || a.end[1] !== b.end[1]) return false;
  if (a.arc.length !== b.arc.length) return false;
  // Radii, rotation, and flags must all be bit-identical.
  for (let k = 0; k < a.arc.length; k++) {
    if (a.arc[k] !== b.arc[k]) return false;
  }
  return true;
}

/**
 * Do two reduced subpaths draw the same geometry within `eps`?
 *
 * The two primitive lists are walked together. Consecutive `LINE` primitives are
 * grouped into straight polyline groups and compared by the two exact
 * certificates (`straightGroupsEquivalent`); `CUBIC`/`QUAD`/`ARC`/`CLOSE`
 * barriers must occur in the same order and match one-to-one (`curvesEqual`,
 * `arcsEqual`, `CLOSE`↔`CLOSE`). No sampling anywhere.
 */
function subpathsMatch(
  a: ReducedSubpath,
  b: ReducedSubpath,
  eps: number,
  work: { count: number; cap: number }
): boolean {
  if (a.anchor !== b.anchor) return false;
  if (!near(a.start, b.start, eps)) return false;
  const pa = a.prims;
  const pb = b.prims;
  let ia = 0;
  let ib = 0;
  while (ia < pa.length || ib < pb.length) {
    work.count++;
    if (work.count > work.cap) return false;
    const ka = ia < pa.length ? pa[ia].kind : 'END';
    const kb = ib < pb.length ? pb[ib].kind : 'END';
    if (ka === 'LINE' && kb === 'LINE') {
      // Gather the maximal straight group on each side.
      const ga: Array<Extract<ReducedPrim, { kind: 'LINE' }>> = [];
      while (ia < pa.length && pa[ia].kind === 'LINE') {
        ga.push(pa[ia] as Extract<ReducedPrim, { kind: 'LINE' }>);
        ia++;
      }
      const gb: Array<Extract<ReducedPrim, { kind: 'LINE' }>> = [];
      while (ib < pb.length && pb[ib].kind === 'LINE') {
        gb.push(pb[ib] as Extract<ReducedPrim, { kind: 'LINE' }>);
        ib++;
      }
      if (
        !straightGroupsEquivalent(
          lineGroupVertices(ga),
          lineGroupVertices(gb),
          eps,
          work
        )
      ) {
        return false;
      }
      continue;
    }
    // Barriers must align one-to-one.
    if (ka !== kb) return false;
    if (ka === 'CUBIC' || ka === 'QUAD') {
      if (
        !curvesEqual(
          pa[ia] as { start: [number, number]; pts: number[] },
          pb[ib] as { start: [number, number]; pts: number[] },
          eps
        )
      ) {
        return false;
      }
    } else if (ka === 'ARC') {
      if (
        !arcsEqual(
          pa[ia] as {
            start: [number, number];
            end: [number, number];
            arc: number[];
          },
          pb[ib] as {
            start: [number, number];
            end: [number, number];
            arc: number[];
          },
          eps
        )
      ) {
        return false;
      }
    } else if (ka === 'CLOSE') {
      // CLOSE↔CLOSE: the closing line is determined by the pen and subpath
      // start; both anchors already matched and the preceding geometry matched,
      // so the closing lines agree within `eps`.
    } else {
      // 'END' on both sides means both lists are exhausted simultaneously.
      return false;
    }
    ia++;
    ib++;
  }
  return true;
}

/**
 * Ordered, SOUND, fail-closed equivalence between two exact drawn-op sequences
 * within a single `tolerance` budget.
 *
 * Design (PR-G2B.2 review revision):
 *
 *   - No sampling anywhere. Each side is reduced to closed-form primitives and
 *     matched in subpath/primitive order. Straight runs are compared by an EXACT
 *     symmetric Hausdorff plus an exact reversal-structure certificate (see
 *     `straightGroupsEquivalent`); curves/arcs/closes must match one-to-one.
 *     A violation lying between two sample points can therefore never be skipped
 *     (the old subsampled-Hausdorff gate could — see the §1 counterexample).
 *   - The comparison is bounded: point-to-polyline work is charged against a
 *     deterministic budget (`GATE_WORK_FACTOR`) and exceeding it fails closed.
 *     On the representative inputs it is linear; adversarial quadratic inputs
 *     are rejected (fail-closed), never run unbounded.
 *   - It fails CLOSED: any structural doubt, any unsupported primitive, any
 *     non-finite coordinate, or any work-budget overflow returns `false`, so the
 *     caller keeps the original path. It never lowers fidelity to "fit".
 */
function drawnPathsWithinTolerance(
  a: ResolvedOp[],
  b: ResolvedOp[],
  tolerance: number
): boolean {
  if (!Number.isFinite(tolerance)) return false;
  const eps = tolerance + 1e-9;
  const cap = GATE_WORK_FACTOR * (a.length + b.length) + GATE_WORK_FACTOR;
  const work = { count: 0, cap };

  // Fail closed on non-finite geometry.
  for (const op of a) {
    if (!isFinitePt(op.start) || !isFinitePt(op.end)) return false;
  }
  for (const op of b) {
    if (!isFinitePt(op.start) || !isFinitePt(op.end)) return false;
  }

  const sa = reduceIntoSubpaths(a);
  const sb = reduceIntoSubpaths(b);
  if (!sa || !sb) return false;
  if (sa.length !== sb.length) return false;
  for (let i = 0; i < sa.length; i++) {
    if (!subpathsMatch(sa[i], sb[i], eps, work)) return false;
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
