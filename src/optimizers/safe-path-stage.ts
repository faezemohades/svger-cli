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
}

/** Walk the admitted element tree, collecting `<path d>` edits. */
function collectPathEdits(
  element: AdmittedSVGElement,
  source: string,
  options: ResolvedOptions,
  edits: SpanEdit[],
  counters: { pathsChanged: number; bytesSaved: number }
): void {
  if (element.name.localName === 'path') {
    const d = element.attributes.find(
      a => a.name.localName === 'd' && a.name.namespaceUri === null
    );
    if (d && d.valueSpan && !/[<&]/.test(d.value)) {
      const original = source.slice(d.valueSpan.start, d.valueSpan.end);
      // The raw value must be the exact same text we parsed (no entities).
      if (original === d.value) {
        const result = optimizePathData(original, {
          precision: options.precision,
          tolerance: options.tolerance,
          maxTokens: options.maxTokens,
          preservePrecision: options.preservePrecision,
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
      collectPathEdits(child, source, options, edits, counters);
    }
  }
}

const DEFAULT_OPTIONS: ResolvedOptions = {
  precision: 3,
  tolerance: 0.01,
  maxTokens: DEFAULT_MAX_PATH_TOKENS,
  // Default-safe: lossless (no coordinate rounding).
  preservePrecision: true,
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
  collectPathEdits(
    admitted.document.root,
    admitted.source,
    opts,
    edits,
    counters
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
