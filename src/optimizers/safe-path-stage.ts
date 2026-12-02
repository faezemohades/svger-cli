/**
 * Geometry-safe path-data optimization stage (ED-SVGER-2026-03 Phase C).
 *
 * Unlike the legacy `pathOptimizationStage` in `advanced-stages.ts`, this stage
 * NEVER round-trips the SVG through the lossy `svg-tree-parser` /
 * `tree-serializer`. Instead it:
 *
 *   1. Admits the source through the security boundary and collects the ordered
 *      XML document (source spans for every attribute value).
 *   2. Locates every `<path d="...">` and computes an optimized `d` with the
 *      self-contained `safe-path-optimizer` (per-path geometric equivalence
 *      gate).
 *   3. Applies ONLY the changed `d` value spans in place — no other bytes of
 *      the document are touched, so namespaces, text, CDATA, entities and
 *      structure are preserved byte-for-byte.
 *   4. Re-runs the security scanner on the result and refuses (returns the
 *      original) if the rewrite introduced any finding or failed admission.
 *
 * Failure policy: any parse/validation problem yields the *original admitted
 * source* unchanged. This stage never emits a partially optimized or unsafe
 * document, and never throws.
 */

import { collectAdmittedSVGDocument } from '../security/input-safety.js';
import { scanSVGSecurityBoundary } from '../security/svg-xml-safety.js';
import type {
  AdmittedSVGElement,
  AdmittedSVGDocument,
} from '../security/input-safety.js';
import {
  optimizePathData,
  DEFAULT_MAX_PATH_TOKENS,
} from './safe-path-optimizer.js';

export interface SafePathStageOptions {
  /** Fractional precision for path coordinates. */
  precision?: number;
  /** Geometric tolerance (user units) for the per-path equivalence gate. */
  tolerance?: number;
  /** Max numeric tokens parsed per path `d`. */
  maxTokens?: number;
  /**
   * Preserve all source numeric precision (lossless). When true, coordinates
   * are never rounded; only separator/relative/absolute savings apply. This is
   * the default-safe mode used by the `balanced` level.
   */
  preservePrecision?: boolean;
  /**
   * Detect `marker-start`/`marker-mid`/`marker-end` on (or inherited by) a
   * `<path>` and preserve every vertex of its `d`, so vertex-anchored markers
   * are never dropped by coalescing (PR-G2B Defect 2). Defaults to `true`.
   * When false, marker-bearing paths are optimized like any other (not
   * recommended — a monotone coalesce can erase a `marker-mid` anchor).
   */
  preserveMarkerVertices?: boolean;
}

export interface SafePathStageResult {
  /** The output SVG (equals input when nothing changed). */
  svg: string;
  /** Number of `<path>` elements whose `d` was rewritten. */
  pathsChanged: number;
  /** Total bytes saved on `d` attributes. */
  bytesSaved: number;
  /**
   * True when the stage produced a byte-different, security-valid document.
   * False means the original was returned (no change or safe fallback).
   */
  changed: boolean;
  /** Reason the stage returned the original, when `changed === false`. */
  fallbackReason?: string;
}

interface SpanEdit {
  start: number;
  end: number;
  replacement: string;
}

interface ResolvedOptions {
  precision: number;
  tolerance: number;
  maxTokens: number;
  preservePrecision: boolean;
  preserveMarkerVertices: boolean;
}

/** Presentation properties whose non-`none` value renders a vertex marker. */
const MARKER_PROPERTIES = ['marker-start', 'marker-mid', 'marker-end'] as const;

/**
 * Does a `marker-*` presentation value request a marker? SVG initial value is
 * `none`; any other (possibly `url(#id)`-bearing) value paints a marker.
 */
function isMarkerValue(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed !== 'none';
}

/**
 * Read the value of a `marker-start`/`marker-mid`/`marker-end` property from a
 * style declaration list (`style="marker-mid:url(#m)"`), returning the first
 * match. This is a deliberately small parser: it splits on `;` and `:`, lower-
 * cases property names, and trims. It only needs to recognise a marker
 * property's presence — over-detection is safe (it only keeps more vertices).
 */
function markerValueFromStyle(style: string): string | null {
  for (const decl of style.split(';')) {
    const colon = decl.indexOf(':');
    if (colon < 0) continue;
    const prop = decl.slice(0, colon).trim().toLowerCase();
    if (
      (MARKER_PROPERTIES as readonly string[]).includes(prop) &&
      isMarkerValue(decl.slice(colon + 1))
    ) {
      return decl.slice(colon + 1);
    }
  }
  return null;
}

/**
 * Does this element carry (or inline-style) a vertex-consuming marker?
 *
 * We check the element's own `marker-start`/`marker-mid`/`marker-end`
 * presentation attributes and inline `style`. Inheritance from ancestors,
 * `<style>` rules and `<marker>` defs is intentionally NOT resolved here: the
 * stage edits `d` spans in place, so a path whose marker is set purely through a
 * CSS class would require full cascade resolution. To stay conservative, when a
 * document contains any `<marker>` element or `<style>` element we already treat
 * it as "may carry markers" for safety — see `documentMayCarryMarkers`.
 */
function pathHasMarkers(element: AdmittedSVGElement): boolean {
  for (const attr of element.attributes) {
    if (attr.name.namespaceUri !== null) continue;
    const local = attr.name.localName;
    if (
      (MARKER_PROPERTIES as readonly string[]).includes(local) &&
      isMarkerValue(attr.value)
    ) {
      return true;
    }
    if (local === 'style' && markerValueFromStyle(attr.value) !== null) {
      return true;
    }
  }
  return false;
}

/**
 * Does the document contain constructs that can assign markers through the CSS
 * cascade (`<style>`) or define marker resources (`<marker>`)? When either is
 * present, a `<path>` may carry a marker even without an inline marker
 * attribute, so every path is treated as marker-bearing to be safe.
 */
function documentMayCarryMarkers(element: AdmittedSVGElement): boolean {
  if (element.name.localName === 'marker' || element.name.localName === 'style')
    return true;
  for (const child of element.children) {
    if (child.kind === 'element' && documentMayCarryMarkers(child)) return true;
  }
  return false;
}

/** Walk the admitted element tree, collecting `<path d>` edits. */
function collectPathEdits(
  element: AdmittedSVGElement,
  source: string,
  options: ResolvedOptions,
  edits: SpanEdit[],
  counters: { pathsChanged: number; bytesSaved: number },
  documentHasMarkers: boolean
): void {
  if (element.name.localName === 'path') {
    const d = element.attributes.find(
      a => a.name.localName === 'd' && a.name.namespaceUri === null
    );
    if (d && d.valueSpan && !/[<&]/.test(d.value)) {
      const original = source.slice(d.valueSpan.start, d.valueSpan.end);
      // The raw value must be the exact same text we parsed (no entities).
      if (original === d.value) {
        // A marker on this path, or any marker/style resource in the document,
        // means a vertex-coalescing rewrite could drop a painted marker. An
        // inline marker on the path is always detected; a document-level
        // `<marker>`/`<style>` conservatively treats every path as marker-
        // bearing (inheritance through the cascade is not resolved here).
        const preserveVertices =
          options.preserveMarkerVertices &&
          (pathHasMarkers(element) || documentHasMarkers);
        const result = optimizePathData(original, {
          precision: options.precision,
          tolerance: options.tolerance,
          maxTokens: options.maxTokens,
          preservePrecision: options.preservePrecision,
          preserveVertices,
        });
        if (result.changed && result.data.length < original.length) {
          // Guard against producing a value that would need escaping.
          if (!/[<&"]/.test(result.data)) {
            edits.push({
              start: d.valueSpan.start,
              end: d.valueSpan.end,
              replacement: result.data,
            });
            counters.pathsChanged++;
            counters.bytesSaved += original.length - result.data.length;
          }
        }
      }
    }
  }
  for (const child of element.children) {
    if (child.kind === 'element') {
      collectPathEdits(
        child,
        source,
        options,
        edits,
        counters,
        documentHasMarkers
      );
    }
  }
}

const DEFAULT_OPTIONS: ResolvedOptions = {
  precision: 3,
  tolerance: 0.01,
  maxTokens: DEFAULT_MAX_PATH_TOKENS,
  // Default-safe: lossless (no coordinate rounding).
  preservePrecision: true,
  // Default-safe: never drop a vertex a marker could paint to.
  preserveMarkerVertices: true,
};

/**
 * Run the geometry-safe path optimization stage on an admitted SVG document.
 * Returns the possibly-edited SVG plus diagnostics. Never throws.
 */
export function optimizePathsInSVG(
  svg: string,
  options: SafePathStageOptions = {}
): SafePathStageResult {
  const opts: ResolvedOptions = {
    precision: options.precision ?? DEFAULT_OPTIONS.precision,
    tolerance: options.tolerance ?? DEFAULT_OPTIONS.tolerance,
    maxTokens: options.maxTokens ?? DEFAULT_OPTIONS.maxTokens,
    preservePrecision:
      options.preservePrecision ?? DEFAULT_OPTIONS.preservePrecision,
    preserveMarkerVertices:
      options.preserveMarkerVertices ?? DEFAULT_OPTIONS.preserveMarkerVertices,
  };

  let admitted: { source: string; document: AdmittedSVGDocument };
  try {
    admitted = collectAdmittedSVGDocument(svg);
  } catch (error) {
    return {
      svg,
      pathsChanged: 0,
      bytesSaved: 0,
      changed: false,
      fallbackReason: `not-admitted:${error instanceof Error ? error.name : 'error'}`,
    };
  }

  const edits: SpanEdit[] = [];
  const counters = { pathsChanged: 0, bytesSaved: 0 };
  // Compute once: does the document define markers or CSS that could assign
  // them (so any path may be marker-bearing)? Off → treat no path as marked
  // (only inline marker attributes are then still honoured per path).
  const documentHasMarkers =
    opts.preserveMarkerVertices &&
    documentMayCarryMarkers(admitted.document.root);
  collectPathEdits(
    admitted.document.root,
    admitted.source,
    opts,
    edits,
    counters,
    documentHasMarkers
  );

  if (edits.length === 0) {
    return { svg, pathsChanged: 0, bytesSaved: 0, changed: false };
  }

  // Apply in-place, right-to-left so earlier spans stay valid.
  edits.sort((a, b) => b.start - a.start);
  let output = admitted.source;
  for (const edit of edits) {
    output =
      output.slice(0, edit.start) + edit.replacement + output.slice(edit.end);
  }

  // Re-validate: the rewrite must not introduce any security finding.
  try {
    const rescan = scanSVGSecurityBoundary(output);
    if (rescan.findings.length > 0) {
      return {
        svg,
        pathsChanged: 0,
        bytesSaved: 0,
        changed: false,
        fallbackReason: 'unsafe-after-rewrite',
      };
    }
  } catch (error) {
    return {
      svg,
      pathsChanged: 0,
      bytesSaved: 0,
      changed: false,
      fallbackReason: `rescan-failed:${error instanceof Error ? error.name : 'error'}`,
    };
  }

  return {
    svg: output,
    pathsChanged: counters.pathsChanged,
    bytesSaved: counters.bytesSaved,
    changed: output !== svg,
  };
}
