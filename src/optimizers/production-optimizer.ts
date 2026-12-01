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
 *   aggressive  → basic-cleaning, numeric, safe-path(round→2, equivalence-gated)
 *   maximum     → basic-cleaning, numeric, safe-path(round→1, equivalence-gated)
 *
 * The `safe-path` stage is geometry-safe: it edits `<path d>` in place via
 * admitted source spans (never the lossy tree parser/serializer) and applies a
 * self-contained optimizer with a per-path geometric-equivalence gate. It is
 * gated to `aggressive`/`maximum` because the sealed `balanced`
 * semantic-preservation baseline requires the admitted `d` bytes to be
 * preserved verbatim (see docs/optimizer/PATH-OPTIMIZATION.md).
 */

import { OptimizerPipeline } from './optimizer-pipeline.js';
import { OptLevel, getDefaultOptConfig } from './types.js';
import { basicCleaningStage } from './basic-cleaner.js';
import { numericStage } from './advanced-stages.js';
import { optimizePathsInSVG } from './safe-path-stage.js';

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
      return optimizePathsInSVG(svg, {
        preservePrecision: false,
        precision,
        tolerance: 0.5 * Math.pow(10, -precision) + 1e-9,
      }).svg;
    });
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
