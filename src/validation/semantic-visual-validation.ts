/**
 * Semantic visual validation for generated build output (G1 corrective).
 *
 * The v1 `build --validate` implementation (PR #22) compared the *raw* source
 * SVG with the *raw* generated component file. Generated components are
 * framework source (TSX/SFC/JSX/...), not SVG, so feeding them to an SVG
 * rasterizer is semantically invalid and cannot detect real regressions.
 *
 * This module performs an accurate, structurally sound comparison:
 *   1. Every generated artifact is reduced to the SVG markup it actually
 *      renders via `extractComponentSvg` (framework parsers + source offsets,
 *      NOT a textual hunt). See svg-component-extraction.ts.
 *   2. Artifacts with no visual contract (barrels, `.ts` re-export modules,
 *      vanilla builders without an SVG root) are excluded from comparison.
 *   3. A file that structurally renders an SVG but whose markup cannot be
 *      statically verified is a HARD ERROR (`E_VALIDATION_UNSUPPORTED`): it is
 *      never silently excluded and never reported as a success.
 *   4. If nothing remains to compare while SVG inputs existed, validation
 *      FAILS CLOSED (`E_VALIDATION_NO_COMPARISONS`).
 *   5. Each remaining artifact is rasterized and compared against its source
 *      SVG using the real visual-diff engine.
 *
 * All failures are surfaced as `DiagnosticError` with stable codes so callers
 * abort the transaction (or the validation preflight) before anything is
 * published.
 */
import { readFile } from 'fs/promises';
import { DiagnosticError, ExitCode } from '../contracts/diagnostics.js';
import type { Diagnostic } from '../contracts/diagnostics.js';
import {
  extractComponentSvg,
  isBarrelModule,
} from './svg-component-extraction.js';

/** A single generated artifact to validate. */
export interface ValidationArtifact {
  /** Display name (component name) used in diagnostics. */
  name: string;
  /** Portable/relative path of the original SVG source. */
  source: string;
  /** Generated component source text. */
  content: string;
  /** Framework whose generator produced the component (e.g. `react`, `vue`). */
  framework: string;
  /** Whether the generated source is TypeScript. */
  typescript: boolean;
  /** Output file extension (without dot), e.g. `tsx`, `vue`, `ts`. */
  extension?: string;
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
  /** Artifacts excluded because they carry no visual contract. */
  excluded: readonly string[];
  /** Per-artifact regression diagnostics (empty when all passed). */
  diagnostics: readonly Diagnostic[];
}

function hasXmlns(source: string): boolean {
  return /\sxmlns\s*=/iu.test(source);
}

/** Root width/height the generator uses (source value, or `24`). */
function rootDimensions(sourceSvg: string): { width: string; height: string } {
  const open = /<svg\b([^>]*)>/iu.exec(sourceSvg);
  const attrs = open?.[1] ?? '';
  const read = (name: string): string | undefined => {
    const match = new RegExp(`\\s${name}\\s*=\\s*["']([^"']*)["']`, 'iu').exec(
      attrs
    );
    const value = match?.[1]?.trim();
    if (value === undefined || value.length === 0) return undefined;
    return value.replace(/px$/iu, '');
  };
  return { width: read('width') ?? '24', height: read('height') ?? '24' };
}

/**
 * Return a static renderable document from the source SVG (namespace injected
 * when missing) so the rasterizer always receives well-formed SVG.
 */
function sourceRenderDocument(sourceSvg: string): string {
  if (hasXmlns(sourceSvg)) return sourceSvg;
  const openEnd = sourceSvg.indexOf('>');
  if (openEnd < 0) return sourceSvg;
  return `${sourceSvg.slice(0, openEnd)} xmlns="http://www.w3.org/2000/svg"${sourceSvg.slice(
    openEnd
  )}`;
}

/**
 * A `.ts`/`.js` file that is a pure module (imports/exports only) has no
 * visually renderable output — it is a barrel/re-export. This check is kept
 * synchronous so callers can prefilter without parsing. A JSX/vanilla file with
 * a real component is not considered a module.
 */
export function isNonRenderableModule(
  content: string,
  extension: string | undefined
): boolean {
  if (extension !== 'ts' && extension !== 'js') return false;
  return isBarrelModule(content);
}

interface Resolved {
  artifact: ValidationArtifact;
  /** Static source SVG (before image). */
  source: string;
  /** Static renderable SVG reconstructed from the component (after image). */
  rendered: string;
}

/**
 * Validate generated artifacts semantically.
 *
 * @throws DiagnosticError `E_VALIDATION_UNSUPPORTED` when an artifact renders an
 *   SVG but its markup cannot be statically verified (fail closed).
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
  const resolved: Resolved[] = [];

  for (const artifact of artifacts) {
    if (isNonRenderableModule(artifact.content, artifact.extension)) {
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

    const dimensions = rootDimensions(sourceSvg);
    const extracted = await extractComponentSvg(
      artifact.content,
      artifact.framework,
      artifact.typescript,
      dimensions
    );
    if (extracted.kind === 'excluded') {
      // A barrel re-export carries no visual contract and is legitimately
      // skipped. But a component artifact (not a `.ts`/`.js` barrel, already
      // filtered above) that the extractor reaches *without finding an SVG on
      // the render path* is a component that stopped rendering SVG. Silently
      // excluding it would let a regression pass as long as any sibling
      // artifact validated — so this is a hard failure.
      if (extracted.reason === 'non-renderable') {
        throw new DiagnosticError(
          'E_VALIDATION_UNSUPPORTED',
          `--validate could not find an SVG on the render path of ${artifact.name}. The exported component no longer renders the SVG it was generated from; refusing to exclude it from validation.`,
          {
            exitCode: ExitCode.VisualRegression,
            file: artifact.source,
            metadata: { reason: extracted.reason },
          }
        );
      }
      excluded.push(artifact.name);
      continue;
    }
    if (extracted.kind === 'unsupported') {
      throw new DiagnosticError(
        'E_VALIDATION_UNSUPPORTED',
        `--validate could not verify the rendered markup of ${artifact.name}: ${extracted.reason}. Refusing to report a successful validation for output that cannot be statically confirmed.`,
        {
          exitCode: ExitCode.VisualRegression,
          file: artifact.source,
          metadata: { reason: extracted.reason },
        }
      );
    }
    resolved.push({
      artifact,
      source: sourceRenderDocument(sourceSvg),
      rendered: extracted.svg,
    });
  }

  const diagnostics: Diagnostic[] = [];
  let compared = 0;
  for (const { artifact, source, rendered } of resolved) {
    let comparison: {
      passed: boolean;
      message: string;
      mismatchPercent: number;
    };
    try {
      comparison = await options.compare(source, rendered);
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
