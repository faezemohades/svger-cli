/**
 * Single authoritative production optimizer wiring (ED-SVGER-2026-03, A3).
 *
 * Both the production `SVGProcessor` and the benchmark harness use this factory
 * so the "optimization level" has exactly one meaning everywhere. Previously the
 * benchmark re-implemented the wiring and drifted from production; that class of
 * divergence is what the architecture audit (§4) flagged.
 *
 * Stage selection per level (matrix):
 *
 *   none        → (no stages)
 *   basic       → basic-cleaning
 *   balanced    → basic-cleaning, numeric
 *   aggressive  → basic-cleaning, numeric, safe-path(round→2), attribute-cleanup
 *   maximum     → basic-cleaning, numeric, safe-path(round→1), attribute-cleanup
 *
 * The `safe-path` stage is geometry-safe: it edits `<path d>` in place via
 * admitted source spans (never the lossy tree parser/serializer) and applies a
 * self-contained optimizer with a per-path geometric-equivalence gate. It is
 * gated to `aggressive`/`maximum` because the sealed `balanced`
 * semantic-preservation baseline requires the admitted `d` bytes to be
 * preserved verbatim (see docs/optimizer/PATH-OPTIMIZATION.md).
 *
 * The `attribute-cleanup` stage (PR-E) is semantic-safe: it likewise edits the
 * admitted source in place, shortening hex colours and removing only provably
 * redundant default presentation attributes (guarded by local/ancestor/style
 * checks) and collapsing empty groups. It is gated to `aggressive`/`maximum`
 * for the same `balanced` byte-preservation reason (see
 * docs/optimizer/ATTRIBUTE-CLEANUP.md).
 */

import { OptimizerPipeline } from './optimizer-pipeline.js';
import { OptLevel, getDefaultOptConfig } from './types.js';
import { basicCleaningStage } from './basic-cleaner.js';
import { numericStage } from './advanced-stages.js';
import { optimizePathsInSVG } from './safe-path-stage.js';
import { cleanupAttributesInSVG } from './attribute-cleanup-stage.js';

/**
 * Populate `optimizer` with the standard production stages for `level`.
 * Returns the same pipeline instance for chaining.
 */
export function registerStandardStages(
  optimizer: OptimizerPipeline,
  level: OptLevel
): OptimizerPipeline {
  if (level !== OptLevel.NONE) {
    optimizer.registerStage('basic-cleaning', basicCleaningStage);
  }
  if (
    level === OptLevel.BALANCED ||
    level === OptLevel.AGGRESSIVE ||
    level === OptLevel.MAXIMUM
  ) {
    optimizer.registerStage('numeric', numericStage);
  }
  if (level === OptLevel.AGGRESSIVE || level === OptLevel.MAXIMUM) {
    optimizer.registerStage('safe-path', svg => {
      const precision = level === OptLevel.AGGRESSIVE ? 2 : 1;
      // The equivalence gate compares points by Euclidean distance with a
      // geometric budget of two coordinate-rounding steps (`2 * roundingEps`).
      // This admits a correctly-rounded point (worst case `sqrt(2)*roundingEps`
      // Euclidean) and an implied closing edge whose two endpoints each rounded
      // one step apart — while still bounding every point to `2*roundingEps`.
      const roundingEps = 0.5 * Math.pow(10, -precision);
      return optimizePathsInSVG(svg, {
        preservePrecision: false,
        precision,
        tolerance: 2 * roundingEps + 1e-9,
      }).svg;
    });
    optimizer.registerStage(
      'attribute-cleanup',
      svg =>
        cleanupAttributesInSVG(svg, {
          shortenColors: true,
          removeDefaultAttributes: true,
          collapseEmptyGroups: true,
        }).svg
    );
  }
  return optimizer;
}

/** Create a fully-wired production optimizer pipeline for `level`. */
export function createProductionOptimizer(
  level: OptLevel = OptLevel.BASIC
): OptimizerPipeline {
  return registerStandardStages(
    new OptimizerPipeline(getDefaultOptConfig(level)),
    level
  );
}
