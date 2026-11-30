import path from 'path';
import { constants } from 'fs';
import { promises as fs } from 'fs';
import { randomUUID } from 'crypto';
import type { Command } from '../application/command.js';
import {
  DiagnosticError,
  ExitCode,
  exitCodeFromUnknown,
} from '../contracts/diagnostics.js';
import type { SVGService } from '../services/svg-service.js';
import type { ConfigService } from '../services/config.js';
import type { SVGProcessor } from '../processors/svg-processor.js';
import type {
  FrameworkOptions,
  FrameworkType,
  Logger,
  SVGConfig,
  UnsafeInputPolicy,
} from '../types/index.js';
import { FileSystem } from '../utils/native.js';
import {
  readSVGInputFile,
  resolveOutputArtifactPath,
} from '../security/input-safety.js';
import type { SVGCompiler } from '../compiler/create-svg-compiler.js';

const FRAMEWORKS = new Set<FrameworkType>([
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
  'basic',
  'balanced',
  'aggressive',
  'maximum',
]);

/**
 * Run the visual-diff engine fail-closed.
 *
 * Unlike `safeCompareVisually` (which returns `null` and only warns), an
 * unavailable rasterizer or comparison error is surfaced as a hard
 * `DiagnosticError` so `--validate` can never silently pass.
 */
async function runVisualValidation(
  before: string,
  after: string
): Promise<{ passed: boolean; message: string }> {
  try {
    const { compareVisually } = await import('../utils/visual-diff.js');
    return await compareVisually(before, after, {
      diff: { maxDiffPercent: 0.1 },
    });
  } catch (error) {
    throw new DiagnosticError(
      'E_VALIDATION_UNAVAILABLE',
      `--validate was requested but visual validation could not be performed: ${
        error instanceof Error ? error.message : String(error)
      }. Install compatible optional rasterization dependencies (see docs/OPTIONAL-DEPENDENCIES.md).`,
      { exitCode: ExitCode.VisualRegression }
    );
  }
}

export interface GenerateCommandOptions {
  svgFile: string;
  outDir: string;
  indexPath?: string;
  framework?: FrameworkType;
  frameworkOptions?: FrameworkOptions;
  optimize?: string;
  typescript?: boolean;
  maxInputSizeBytes?: number;
  unsafeInputPolicy?: UnsafeInputPolicy;
  signal?: AbortSignal;
}

export class GenerateCommand implements Command<GenerateCommandOptions, void> {
  public constructor(private readonly service: SVGService) {}

  public validate(options: GenerateCommandOptions): void {
    if (!options.svgFile || !options.outDir) {
      throw new DiagnosticError(
        'E_USAGE_GENERATE_PATHS',
        'Both SVG input and output paths are required.',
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
  }

  public execute(options: GenerateCommandOptions): Promise<void> {
    return this.service.generateSingle(options);
  }
}

export interface WatchCommandOptions {
  src: string;
  out: string;
  config?: Partial<SVGConfig>;
  maxInputSizeBytes?: number;
  unsafeInputPolicy?: UnsafeInputPolicy;
  signal?: AbortSignal;
}

export class WatchCommand implements Command<WatchCommandOptions, string> {
  public constructor(private readonly service: SVGService) {}

  public validate(options: WatchCommandOptions): void {
    if (!options.src || !options.out) {
      throw new DiagnosticError(
        'E_USAGE_WATCH_PATHS',
        'Both source and output paths are required.',
        { exitCode: ExitCode.UsageError }
      );
    }
  }

  public execute(options: WatchCommandOptions): Promise<string> {
    return this.service.startWatching(options);
  }
}

export interface FileLockCommandOptions {
  files: string[];
}

export class LockCommand implements Command<FileLockCommandOptions, void> {
  public constructor(private readonly service: SVGService) {}

  public validate(options: FileLockCommandOptions): void {
    if (options.files.length === 0) {
      throw new DiagnosticError('E_USAGE_LOCK_FILES', 'Files are required.', {
        exitCode: ExitCode.UsageError,
      });
    }
  }

  public async execute(options: FileLockCommandOptions): Promise<void> {
    this.service.lockService.lockFiles(options.files);
  }
}

export class UnlockCommand implements Command<FileLockCommandOptions, void> {
  public constructor(private readonly service: SVGService) {}

  public validate(options: FileLockCommandOptions): void {
    if (options.files.length === 0) {
      throw new DiagnosticError('E_USAGE_UNLOCK_FILES', 'Files are required.', {
        exitCode: ExitCode.UsageError,
      });
    }
  }

  public async execute(options: FileLockCommandOptions): Promise<void> {
    this.service.lockService.unlockFiles(options.files);
  }
}

export type ConfigCommandOptions =
  | { action: 'init' }
  | { action: 'show' }
  | { action: 'set'; keyValue: string };

export class ConfigCommand implements Command<ConfigCommandOptions, unknown> {
  public constructor(private readonly service: ConfigService) {}

  public validate(options: ConfigCommandOptions): void {
    if (options.action === 'set' && !options.keyValue.includes('=')) {
      throw new DiagnosticError(
        'E_CONFIG_SET_FORMAT',
        'Configuration assignment must use key=value.',
        { exitCode: ExitCode.UsageError }
      );
    }
  }

  public async execute(options: ConfigCommandOptions): Promise<unknown> {
    if (options.action === 'init') return this.service.initConfig();
    if (options.action === 'show') return this.service.readConfig();

    const separator = options.keyValue.indexOf('=');
    const key = options.keyValue.slice(0, separator);
    const rawValue = options.keyValue.slice(separator + 1);
    let value: string | number | boolean = rawValue;
    if (rawValue === 'true' || rawValue === 'false') {
      value = rawValue === 'true';
    } else if (rawValue.trim() !== '' && Number.isFinite(Number(rawValue))) {
      value = Number(rawValue);
    }
    this.service.setConfig(key, value);
    return { key, value };
  }
}

export interface ConfigExplainCommandOptions {
  path?: string;
}

export class ConfigExplainCommand
  implements
    Command<
      ConfigExplainCommandOptions,
      readonly { path: string; origin: string; value: unknown }[]
    >
{
  public constructor(private readonly compiler: SVGCompiler) {}

  public validate(_options: ConfigExplainCommandOptions): void {}

  public async execute(
    options: ConfigExplainCommandOptions
  ): Promise<readonly { path: string; origin: string; value: unknown }[]> {
    const entries = this.compiler.config.explain();
    return options.path
      ? entries.filter(entry => entry.path === options.path)
      : entries;
  }
}

export interface PluginsCommandOptions {
  load?: readonly string[];
}

export interface PluginCommandOperations {
  load(name: string): Promise<void>;
  list(): unknown;
}

export class PluginsCommand implements Command<PluginsCommandOptions, unknown> {
  public constructor(private readonly operations: PluginCommandOperations) {}

  public validate(options: PluginsCommandOptions): void {
    if (options.load?.some(name => name.length === 0)) {
      throw new DiagnosticError('E_PLUGIN_NAME', 'Plugin name is empty.', {
        exitCode: ExitCode.UsageError,
      });
    }
  }

  public async execute(options: PluginsCommandOptions): Promise<unknown> {
    for (const plugin of options.load ?? []) await this.operations.load(plugin);
    return this.operations.list();
  }
}

export interface OptimizeCommandOptions {
  input: string;
  output: string;
  level: string;
  inPlace?: boolean;
  validate?: boolean;
  maxInputSizeBytes?: number;
  unsafeInputPolicy?: UnsafeInputPolicy;
  signal?: AbortSignal;
}

export interface OptimizeCommandResult {
  optimized: number;
  failed: number;
  exitCode: ExitCode;
}

export class OptimizeCommand
  implements Command<OptimizeCommandOptions, OptimizeCommandResult>
{
  public constructor(
    private readonly service: SVGService,
    private readonly processor: SVGProcessor,
    private readonly logger: Logger
  ) {}

  public validate(options: OptimizeCommandOptions): void {
    if (!options.input) {
      throw new DiagnosticError(
        'E_USAGE_OPTIMIZE_INPUT',
        'Input is required.',
        {
          exitCode: ExitCode.UsageError,
        }
      );
    }
    if (!OPTIMIZATION_LEVELS.has(options.level)) {
      throw new DiagnosticError(
        'E_INVALID_OPTIMIZATION_LEVEL',
        `Unknown optimization level: ${options.level}`,
        { exitCode: ExitCode.InvalidConfiguration }
      );
    }
  }

  public async execute(
    options: OptimizeCommandOptions
  ): Promise<OptimizeCommandResult> {
    const inputDir = path.resolve(options.input);
    const outputDir = path.resolve(
      options.inPlace ? options.input : options.output
    );
    if (!(await FileSystem.exists(inputDir))) {
      throw new DiagnosticError(
        'E_OPTIMIZE_INPUT_NOT_FOUND',
        `Input directory not found: ${inputDir}`,
        { exitCode: ExitCode.FilesystemFailure, file: inputDir }
      );
    }
    this.service.setOptimizerLevel(options.level);
    await FileSystem.ensureDir(outputDir);
    const files = (await FileSystem.readDir(inputDir))
      .filter(file => /\.svg$/iu.test(file))
      .sort((left, right) => left.localeCompare(right, 'en'));
    let optimized = 0;
    let failed = 0;
    let exitCode = ExitCode.Success;
    const validate = options.validate === true;
    for (const file of files) {
      try {
        if (options.signal?.aborted) {
          throw Object.assign(new Error('Optimization was cancelled.'), {
            code: 'ABORT_ERR',
            cause: options.signal.reason,
          });
        }
        const inputPath = path.join(inputDir, file);
        const outputPath = resolveOutputArtifactPath(outputDir, file);
        const content = await readSVGInputFile(
          inputPath,
          options.maxInputSizeBytes,
          inputPath
        );
        const result = await this.processor.cleanSVGContent(content, {
          source: inputPath,
          maxInputSizeBytes: options.maxInputSizeBytes,
          unsafeInputPolicy: options.unsafeInputPolicy,
        });
        if (validate) {
          // Directive 03: validate before committing. On failure the original
          // file is preserved (in-place) or not written (separate output), and
          // any partially written artifact is rolled back.
          await this.commitValidatedOutput({
            source: content,
            optimized: result,
            outputPath,
            inPlace: options.inPlace === true,
            artifactName: file,
          });
        } else {
          await FileSystem.writeFile(outputPath, result, 'utf8');
        }
        optimized++;
      } catch (error) {
        failed++;
        if (exitCode === ExitCode.Success)
          exitCode = exitCodeFromUnknown(error);
        this.logger.error(`Failed to optimize ${file}:`, error);
      }
    }
    return { optimized, failed, exitCode };
  }

  /**
   * Write an optimized artifact through a staging file and only publish it once
   * visual validation has passed.
   *
   * - The result is first staged next to the destination (same filesystem, so
   *   the final rename is atomic). Staging/backup names are unique per
   *   invocation (pid + random suffix) and created exclusively, so two
   *   concurrent optimizations of the same file can never silently clobber each
   *   other's staging or back up the wrong content.
   * - A backup of the original destination is kept when overwriting in place.
   * - If validation fails, the staged file is removed, an in-place backup is
   *   restored, and a `DiagnosticError` is raised so the file counts as failed
   *   and the command exits non-zero.
   * - If rollback itself fails, the error is NOT swallowed: a recoverable backup
   *   is preserved and a non-zero, classified failure is reported so an operator
   *   can restore it explicitly.
   */
  private async commitValidatedOutput(params: {
    source: string;
    optimized: string;
    outputPath: string;
    inPlace: boolean;
    artifactName: string;
  }): Promise<void> {
    const { source, optimized, outputPath, inPlace, artifactName } = params;
    const comparison = await runVisualValidation(source, optimized);
    if (!comparison.passed) {
      throw new DiagnosticError(
        'E_VISUAL_REGRESSION',
        `Optimization of ${artifactName} failed visual validation: ${comparison.message}`,
        { exitCode: ExitCode.VisualRegression, file: outputPath }
      );
    }

    const directory = path.dirname(outputPath);
    const baseName = path.basename(outputPath);
    const uniqueSuffix = `${process.pid}.${randomUUID()}`;
    const stagingPath = path.join(
      directory,
      `.${baseName}.${uniqueSuffix}.staged`
    );
    const backupPath = path.join(directory, `.${baseName}.${uniqueSuffix}.bak`);

    let createdBackup = false;
    let published = false;
    try {
      // `wx` fails if the staging path already exists instead of silently
      // overwriting another concurrent writer's staged content.
      await fs.writeFile(stagingPath, optimized, {
        encoding: 'utf8',
        flag: 'wx',
      });
      if (inPlace && (await FileSystem.exists(outputPath))) {
        // `copyFile` writes a fresh backup at a unique path; `COPYFILE_EXCL`
        // guarantees we never overwrite an unrelated file that happens to share
        // the name.
        await fs.copyFile(outputPath, backupPath, constants.COPYFILE_EXCL);
        createdBackup = true;
      }
      await fs.rename(stagingPath, outputPath);
      published = true;
      if (createdBackup) {
        // Best-effort backup cleanup; the artifact is already published, so a
        // residual backup is harmless. Report (do not silently drop) a failure.
        try {
          await fs.unlink(backupPath);
        } catch (cleanupError) {
          this.logger.error(
            `Optimized ${artifactName} but could not remove backup ${backupPath}: ${
              cleanupError instanceof Error
                ? cleanupError.message
                : String(cleanupError)
            }`
          );
        }
      }
      return;
    } catch (error) {
      // The artifact was not (fully) published. Roll back deterministically and
      // NEVER swallow a restoration failure.
      const rollbackProblems: string[] = [];

      // Remove any staged file we created (best effort; harmless if absent).
      try {
        await fs.unlink(stagingPath);
      } catch (unlinkError) {
        if ((unlinkError as { code?: string }).code !== 'ENOENT') {
          rollbackProblems.push(
            `could not remove staging file ${stagingPath}: ${
              unlinkError instanceof Error
                ? unlinkError.message
                : String(unlinkError)
            }`
          );
        }
      }

      if (createdBackup && !published) {
        try {
          // Restore the original content from the preserved backup.
          await fs.rename(backupPath, outputPath);
          createdBackup = false;
        } catch (restoreError) {
          rollbackProblems.push(
            `could not restore original from ${backupPath}: ${
              restoreError instanceof Error
                ? restoreError.message
                : String(restoreError)
            }`
          );
        }
      }

      if (rollbackProblems.length > 0) {
        // Preserve the backup for manual recovery and surface a non-zero,
        // classified failure instead of a silent or generic error.
        throw new DiagnosticError(
          'E_OPTIMIZE_ROLLBACK_INCOMPLETE',
          `Optimization of ${artifactName} failed and rollback is incomplete (${rollbackProblems.join('; ')}).` +
            (createdBackup ? ` Backup preserved at ${backupPath}.` : ''),
          {
            exitCode: ExitCode.FilesystemFailure,
            file: outputPath,
            cause: error,
            metadata: {
              rollback: 'incomplete',
              backupPreserved: createdBackup,
              ...(createdBackup ? { backupPath } : {}),
            },
          }
        );
      }
      throw error;
    }
  }
}

export interface CleanCommandOptions {
  output: string;
}

export class CleanCommand implements Command<CleanCommandOptions, void> {
  public constructor(private readonly service: SVGService) {}

  public validate(options: CleanCommandOptions): void {
    if (!options.output) {
      throw new DiagnosticError('E_USAGE_CLEAN_OUTPUT', 'Output is required.', {
        exitCode: ExitCode.UsageError,
      });
    }
  }

  public execute(options: CleanCommandOptions): Promise<void> {
    return this.service.clean(options.output);
  }
}
