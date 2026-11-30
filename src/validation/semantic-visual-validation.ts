/**
 * Semantic visual validation for generated build output (G1 corrective, A).
 *
 * The v1 `build --validate` implementation (PR #22) compared the *raw* source
 * SVG with the *raw* generated component file. Generated components are
 * framework source (TSX/SFC/JSX/...) not SVG, so feeding them to an SVG
 * rasterizer is semantically invalid and cannot detect real regressions.
 *
 * This module performs an accurate comparison:
 *   1. Every generated artifact is reduced to the renderable `<svg>` root and
 *      stripped of framework bindings (`extractRenderableSvg`).
 *   2. Artifacts with no renderable SVG (barrels, vanilla DOM builders, `.ts`
 *      re-export modules) are excluded from the comparison set.
 *   3. If nothing remains to compare while SVG inputs existed, validation
 *      FAILS CLOSED instead of silently passing.
 *   4. Each remaining artifact is rasterized and compared against its source
 *      SVG using the real visual-diff engine.
 *
 * All failures are surfaced as `DiagnosticError` with stable codes so callers
 * abort the transaction before anything is published.
 */
import { readFile } from 'fs/promises';
import { DiagnosticError, ExitCode } from '../contracts/diagnostics.js';
import type { Diagnostic } from '../contracts/diagnostics.js';
import { extractRenderableSvg } from './svg-component-extraction.js';

/** A single generated artifact to validate. */
export interface ValidationArtifact {
  /** Display name (component name) used in diagnostics. */
  name: string;
  /** Portable/relative path of the original SVG source. */
  source: string;
  /** Generated component source text. */
  content: string;
}

export interface SemanticValidationOptions {
  /** Maximum acceptable per-artifact visual difference percentage (default 0.1). */
  maxDiffPercent?: number;
  /**
   * Performs the rasterized comparison. Injected so tests can prove the real
   * engine is exercised and so the build path owns dependency loading.
   */
  compare: (
    beforeSvg: string,
    afterSvg: string
  ) => Promise<{ passed: boolean; message: string; mismatchPercent: number }>;
}

export interface SemanticValidationReport {
  /** Number of artifacts that had a renderable SVG and were compared. */
  compared: number;
  /** Artifacts excluded because they carry no renderable SVG markup. */
  excluded: readonly string[];
  /** Per-artifact regression diagnostics (empty when all passed). */
  diagnostics: readonly Diagnostic[];
}

/**
 * Decide whether a generated file is a barrel/re-export module rather than a
 * single component. Barrels are already excluded by `extractRenderableSvg`
 * because they contain no `<svg`, but this explicit check keeps the intent
 * local and makes the zero-comparison guard precise.
 */
function isBarrelArtifact(name: string, content: string): boolean {
  return name === 'index' && !content.includes('<svg');
}

/**
 * Validate generated artifacts semantically.
 *
 * @throws DiagnosticError `E_VALIDATION_UNAVAILABLE` when the engine throws.
 * @throws DiagnosticError `E_VISUAL_REGRESSION` when any artifact regresses.
 * @throws DiagnosticError `E_VALIDATION_NO_COMPARISONS` when nothing renderable
 *   remains even though artifacts were produced (fail closed).
 */
export async function validateGeneratedArtifacts(
  artifacts: readonly ValidationArtifact[],
  options: SemanticValidationOptions
): Promise<SemanticValidationReport> {
  const maxDiffPercent = options.maxDiffPercent ?? 0.1;
  const excluded: string[] = [];
  const diagnostics: Diagnostic[] = [];
  let compared = 0;

  for (const artifact of artifacts) {
    if (isBarrelArtifact(artifact.name, artifact.content)) {
      excluded.push(artifact.name);
      continue;
    }
    const extracted = extractRenderableSvg(artifact.content);
    if (extracted === null) {
      // Non-renderable generated artifact (vanilla DOM builder, `.ts` barrel,
      // etc.). It has no visual contract, so it is excluded from comparison.
      excluded.push(artifact.name);
      continue;
    }

    let sourceSvg: string;
    try {
      sourceSvg = await readFile(artifact.source, 'utf8');
    } catch (error) {
      throw new DiagnosticError(
        'E_VALIDATION_SOURCE_UNAVAILABLE',
        `Unable to read source SVG for ${artifact.name}: ${
          error instanceof Error ? error.message : String(error)
        }`,
        {
          exitCode: ExitCode.VisualRegression,
          file: artifact.source,
          cause: error,
        }
      );
    }

    let comparison: {
      passed: boolean;
      message: string;
      mismatchPercent: number;
    };
    try {
      comparison = await options.compare(sourceSvg, extracted.svg);
    } catch (error) {
      // Rasterizer unavailable / render error: fail closed, never skip.
      throw new DiagnosticError(
        'E_VALIDATION_UNAVAILABLE',
        `--validate was requested but visual validation could not be performed for ${artifact.name}: ${
          error instanceof Error ? error.message : String(error)
        }. Install compatible optional rasterization dependencies (see docs/OPTIONAL-DEPENDENCIES.md).`,
        {
          exitCode: ExitCode.VisualRegression,
          file: artifact.source,
          cause: error,
        }
      );
    }

    compared++;
    if (!comparison.passed) {
      diagnostics.push({
        code: 'E_VISUAL_REGRESSION',
        severity: 'error',
        message: `${artifact.name}: ${comparison.message}`,
        file: artifact.source,
        metadata: {
          mismatchPercent: Number(comparison.mismatchPercent.toFixed(4)),
          maxDiffPercent,
        },
      });
    }
  }

  if (diagnostics.length > 0) {
    throw new DiagnosticError(
      'E_VISUAL_REGRESSION',
      diagnostics.map(diagnostic => diagnostic.message).join('; '),
      {
        exitCode: ExitCode.VisualRegression,
        metadata: {
          regressions: diagnostics.length,
          compared,
          excluded: excluded.length,
        },
      }
    );
  }

  if (compared === 0 && artifacts.length > 0) {
    throw new DiagnosticError(
      'E_VALIDATION_NO_COMPARISONS',
      '--validate produced no renderable SVG comparisons; refusing to report success without validating any output.',
      {
        exitCode: ExitCode.VisualRegression,
        metadata: {
          produced: artifacts.length,
          excluded: excluded.length,
        },
      }
    );
  }

  return Object.freeze({
    compared,
    excluded: Object.freeze(excluded),
    diagnostics: Object.freeze(diagnostics),
  });
}
