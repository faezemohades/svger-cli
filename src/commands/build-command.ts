import { readFile } from 'fs/promises';
import type { Command } from '../application/command.js';
import type { BuildRequest } from '../application/svg-compiler-application-service.js';
import {
  DiagnosticError,
  ExitCode,
  type Diagnostic,
} from '../contracts/diagnostics.js';
import type { BuildReport, ReportFormat } from '../contracts/reporting.js';
import type { SVGCompiler } from '../compiler/create-svg-compiler.js';
import type { VisualDiffResult } from '../utils/visual-diff.js';

type VisualComparator = (
  before: string,
  after: string,
  options?: { diff?: { maxDiffPercent?: number } }
) => Promise<VisualDiffResult>;

function failClosedUnavailable(
  report: BuildReport,
  error: unknown
): BuildReport {
  const reason = error instanceof Error ? error.message : String(error);
  return {
    ...report,
    status: 'failed',
    exitCode: ExitCode.VisualRegression,
    diagnostics: [
      ...report.diagnostics,
      {
        code: 'E_VALIDATION_UNAVAILABLE',
        severity: 'error',
        message: `--validate was requested but visual validation could not be performed: ${reason}. Install compatible optional rasterization dependencies (see docs/OPTIONAL-DEPENDENCIES.md).`,
      },
    ],
  };
}

const FRAMEWORKS = new Set([
  'react',
  'react-native',
  'vue',
  'svelte',
  'angular',
  'solid',
  'preact',
  'lit',
  'vanilla',
]);
const OPTIMIZATION_LEVELS = new Set([
  'none',
  'basic',
  'balanced',
  'aggressive',
  'maximum',
]);
const REPORT_FORMATS = new Set<ReportFormat>(['pretty', 'json', 'ndjson']);
const COLLISION_POLICIES = new Set(['error', 'first', 'last']);
const SYMLINK_POLICIES = new Set(['ignore', 'follow', 'error']);

export interface BuildCommandOptions extends BuildRequest {
  format?: ReportFormat;
  /**
   * When true the build must run a qualified visual-diff validation pass after
   * generation. If validation is requested but cannot be performed (e.g. the
   * optional rasterization dependencies are unavailable) the build fails closed
   * instead of silently skipping validation.
   */
  validate?: boolean;
  /** Maximum acceptable per-artifact visual difference percentage (default 0.1). */
  maxVisualDiffPercent?: number;
}

/** Typed build command; validation is guaranteed to precede execution. */
export class BuildCommand implements Command<BuildCommandOptions, BuildReport> {
  public constructor(private readonly compiler: SVGCompiler) {}

  public validate(options: BuildCommandOptions): void {
    if (options.validate === true) {
      // --validate can only be requested in a mode that produces components to
      // compare. Planning-only modes have nothing to validate against.
      if (options.mode && options.mode !== 'write') {
        throw new DiagnosticError(
          'E_VALIDATE_REQUIRES_WRITE_MODE',
          '--validate cannot be combined with --dry-run, --check, or --diff; it requires a write-mode build.',
          { exitCode: ExitCode.UsageError }
        );
      }
    }
    if (!options.src || !options.out) {
      throw new DiagnosticError(
        'E_USAGE_BUILD_PATHS',
        'Both source and output paths are required.',
        { exitCode: ExitCode.UsageError }
      );
    }
    if (options.framework && !FRAMEWORKS.has(options.framework)) {
      throw new DiagnosticError(
        'E_INVALID_FRAMEWORK',
        `Unknown framework: ${options.framework}`,
        { exitCode: ExitCode.InvalidConfiguration }
      );
    }
    if (options.optimize && !OPTIMIZATION_LEVELS.has(options.optimize)) {
      throw new DiagnosticError(
        'E_INVALID_OPTIMIZATION_LEVEL',
        `Unknown optimization level: ${options.optimize}`,
        { exitCode: ExitCode.InvalidConfiguration }
      );
    }
    if (options.format && !REPORT_FORMATS.has(options.format)) {
      throw new DiagnosticError(
        'E_INVALID_REPORT_FORMAT',
        `Unknown report format: ${options.format}`,
        { exitCode: ExitCode.UsageError }
      );
    }
    if (options.collision && !COLLISION_POLICIES.has(options.collision)) {
      throw new DiagnosticError(
        'E_INVALID_COLLISION_POLICY',
        `Unknown collision policy: ${options.collision}`,
        { exitCode: ExitCode.UsageError }
      );
    }
    if (options.symlinks && !SYMLINK_POLICIES.has(options.symlinks)) {
      throw new DiagnosticError(
        'E_INVALID_SYMLINK_POLICY',
        `Unknown symlink policy: ${options.symlinks}`,
        { exitCode: ExitCode.UsageError }
      );
    }
  }

  public async execute(options: BuildCommandOptions): Promise<BuildReport> {
    const report = await this.compiler.build(options);
    if (options.validate !== true) {
      return report;
    }
    return this.applyVisualValidation(options, report);
  }

  /**
   * Run a qualified visual-diff validation over the generated components.
   *
   * Contract (Directive 02):
   * - If the visual comparison engine is unavailable, the build FAILS CLOSED
   *   with `E_VALIDATION_UNAVAILABLE` and a non-zero exit code. It never reports
   *   success while silently skipping validation.
   * - If any artifact exceeds the diff threshold, the build fails with
   *   `E_VISUAL_REGRESSION` and `ExitCode.VisualRegression`.
   * - A failure of the build itself (already non-zero) is not masked.
   */
  private async applyVisualValidation(
    options: BuildCommandOptions,
    report: BuildReport
  ): Promise<BuildReport> {
    if (report.exitCode !== ExitCode.Success) {
      return report;
    }

    const artifacts = report.artifacts.filter(
      artifact => artifact.status !== 'skipped'
    );

    let compareVisually: VisualComparator;
    try {
      ({ compareVisually } = await import('../utils/visual-diff.js'));
    } catch (error) {
      return failClosedUnavailable(report, error);
    }

    const diagnostics: Diagnostic[] = [];
    for (const artifact of artifacts) {
      let comparison: VisualDiffResult;
      try {
        const [source, output] = await Promise.all([
          readFile(artifact.source, 'utf8'),
          readFile(artifact.output, 'utf8'),
        ]);
        comparison = await compareVisually(source, output, {
          diff: { maxDiffPercent: options.maxVisualDiffPercent ?? 0.1 },
        });
      } catch (error) {
        // Any inability to perform the comparison (missing rasterizer,
        // unsupported Node, render error) is a hard failure, not a skip.
        return failClosedUnavailable(report, error);
      }
      if (!comparison.passed) {
        diagnostics.push({
          code: 'E_VISUAL_REGRESSION',
          severity: 'error',
          message: `${artifact.componentName}: ${comparison.message}`,
          file: artifact.output,
        });
      }
    }

    if (diagnostics.length > 0) {
      return {
        ...report,
        status: 'failed',
        exitCode: ExitCode.VisualRegression,
        diagnostics: [...report.diagnostics, ...diagnostics],
      };
    }
    return report;
  }
}
