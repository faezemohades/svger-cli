/**
 * Regression tests for the validation contracts (Directive ED-SVGER-2026-01):
 *
 * - Directive 02: `build --validate` must invoke real validation or fail
 *   closed with a non-zero exit code. No silent bypass.
 * - Directive 03: `optimize --validate` must validate before committing,
 *   preserve originals on failure, and roll back partially written artifacts.
 * - Directive 04: mandatory plugin validation failures must be observable and
 *   must not be silently swallowed.
 */
import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';

import { BuildCommand } from '../commands/build-command.js';
import { OptimizeCommand } from '../commands/operational-commands.js';
import { EnhancedPluginManager } from '../core/enhanced-plugin-manager.js';
import { ExitCode, DiagnosticError } from '../contracts/diagnostics.js';
import { createBuildReport } from '../contracts/reporting.js';
import type { SVGCompiler } from '../compiler/create-svg-compiler.js';
import type { EnhancedPlugin } from '../types/plugin-system.js';
import { compareVisually } from '../utils/visual-diff.js';

jest.mock('../utils/visual-diff.js', () => ({
  compareVisually: jest.fn(),
}));

const mockedCompare = compareVisually as jest.MockedFunction<
  typeof compareVisually
>;

const SVG =
  '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>';

function tempDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'svger-validate-'));
}

// ---------------------------------------------------------------------------
// Directive 02 — build --validate
// ---------------------------------------------------------------------------
describe('BuildCommand --validate (Directive 02)', () => {
  let dir: string;
  let srcPath: string;
  let outPath: string;

  beforeEach(async () => {
    dir = await tempDir();
    srcPath = path.join(dir, 'Icon.svg');
    outPath = path.join(dir, 'Icon.tsx');
    await fs.writeFile(srcPath, SVG, 'utf8');
    await fs.writeFile(outPath, SVG, 'utf8');
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
    mockedCompare.mockReset();
  });

  function fakeCompiler(reportExit = ExitCode.Success): SVGCompiler {
    const artifact = {
      source: srcPath,
      output: outPath,
      componentName: 'Icon',
      status: 'created' as const,
      byteLength: SVG.length,
      sha256: 'deadbeef',
    };
    return {
      build: async () =>
        createBuildReport({ exitCode: reportExit, artifacts: [artifact] }),
      config: { explain: () => [] },
    } as unknown as SVGCompiler;
  }

  it('runs the visual comparison over generated artifacts', async () => {
    mockedCompare.mockResolvedValue({
      passed: true,
      mismatchCount: 0,
      mismatchPercent: 0,
      totalPixels: 100,
      message: 'ok',
    });
    const report = await new BuildCommand(fakeCompiler()).execute({
      src: srcPath,
      out: outPath,
      validate: true,
    } as never);
    expect(mockedCompare).toHaveBeenCalledTimes(1);
    expect(report.exitCode).toBe(ExitCode.Success);
  });

  it('fails with a non-zero exit code when validation is unavailable', async () => {
    mockedCompare.mockRejectedValue(
      new Error('Visual rasterization requires the optional sharp dependency')
    );
    const report = await new BuildCommand(fakeCompiler()).execute({
      src: srcPath,
      out: outPath,
      validate: true,
    } as never);
    expect(report.exitCode).not.toBe(ExitCode.Success);
    expect(report.status).toBe('failed');
    expect(report.diagnostics.map(d => d.code)).toContain(
      'E_VALIDATION_UNAVAILABLE'
    );
  });

  it('fails with VisualRegression when a diff threshold is exceeded', async () => {
    mockedCompare.mockResolvedValue({
      passed: false,
      mismatchCount: 50,
      mismatchPercent: 12.5,
      totalPixels: 400,
      message: 'Visual diff failed',
    });
    const report = await new BuildCommand(fakeCompiler()).execute({
      src: srcPath,
      out: outPath,
      validate: true,
    } as never);
    expect(report.exitCode).toBe(ExitCode.VisualRegression);
    expect(report.diagnostics.map(d => d.code)).toContain(
      'E_VISUAL_REGRESSION'
    );
  });

  it('does not invoke validation when --validate is absent', async () => {
    const report = await new BuildCommand(fakeCompiler()).execute({
      src: srcPath,
      out: outPath,
    } as never);
    expect(mockedCompare).not.toHaveBeenCalled();
    expect(report.exitCode).toBe(ExitCode.Success);
  });

  it('rejects --validate with planning-only modes', () => {
    const command = new BuildCommand(fakeCompiler());
    expect(() =>
      command.validate({
        src: srcPath,
        out: outPath,
        validate: true,
        mode: 'dry-run',
      } as never)
    ).toThrow(DiagnosticError);
  });
});

// ---------------------------------------------------------------------------
// Directive 03 — optimize --validate
// ---------------------------------------------------------------------------
describe('OptimizeCommand --validate (Directive 03)', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await tempDir();
    await fs.writeFile(path.join(dir, 'a.svg'), SVG, 'utf8');
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
    mockedCompare.mockReset();
  });

  function makeCommand(optimized = '<svg/>') {
    const service = { setOptimizerLevel: jest.fn() };
    const processor = {
      cleanSVGContent: jest.fn(async () => optimized),
    };
    const logger = { error: jest.fn(), info: jest.fn(), success: jest.fn() };
    const command = new OptimizeCommand(
      service as never,
      processor as never,
      logger as never
    );
    return command;
  }

  it('preserves the original file in-place when validation fails', async () => {
    mockedCompare.mockResolvedValue({
      passed: false,
      mismatchCount: 10,
      mismatchPercent: 40,
      totalPixels: 25,
      message: 'Visual diff failed',
    });
    const command = makeCommand('<svg><g/></svg>');
    const result = await command.execute({
      input: dir,
      output: dir,
      level: 'balanced',
      inPlace: true,
      validate: true,
    });
    const preserved = await fs.readFile(path.join(dir, 'a.svg'), 'utf8');
    expect(preserved).toBe(SVG);
    expect(result.failed).toBe(1);
    expect(result.exitCode).toBe(ExitCode.VisualRegression);
    // No staging/backup files should remain.
    const leftovers = (await fs.readdir(dir)).filter(f => f !== 'a.svg');
    expect(leftovers).toEqual([]);
  });

  it('writes the optimized file when validation passes', async () => {
    mockedCompare.mockResolvedValue({
      passed: true,
      mismatchCount: 0,
      mismatchPercent: 0,
      totalPixels: 25,
      message: 'ok',
    });
    const command = makeCommand('<svg/>');
    const result = await command.execute({
      input: dir,
      output: dir,
      level: 'balanced',
      inPlace: true,
      validate: true,
    });
    const updated = await fs.readFile(path.join(dir, 'a.svg'), 'utf8');
    expect(updated).toBe('<svg/>');
    expect(result.optimized).toBe(1);
    expect(result.exitCode).toBe(ExitCode.Success);
  });

  it('fails closed and leaves the file untouched when validation is unavailable', async () => {
    mockedCompare.mockRejectedValue(new Error('sharp not installed'));
    const command = makeCommand('<svg/>');
    const result = await command.execute({
      input: dir,
      output: dir,
      level: 'balanced',
      inPlace: true,
      validate: true,
    });
    const preserved = await fs.readFile(path.join(dir, 'a.svg'), 'utf8');
    expect(preserved).toBe(SVG);
    expect(result.failed).toBe(1);
    expect(result.exitCode).not.toBe(ExitCode.Success);
  });

  it('does not validate when --validate is absent (backwards compatible)', async () => {
    const command = makeCommand('<svg/>');
    const result = await command.execute({
      input: dir,
      output: dir,
      level: 'balanced',
      inPlace: true,
    });
    expect(mockedCompare).not.toHaveBeenCalled();
    expect(result.exitCode).toBe(ExitCode.Success);
  });
});

// ---------------------------------------------------------------------------
// Directive 04 — plugin validation integrity
// ---------------------------------------------------------------------------
describe('EnhancedPluginManager validation (Directive 04)', () => {
  let manager: EnhancedPluginManager;

  beforeEach(() => {
    manager = new EnhancedPluginManager();
  });

  function plugin(overrides: Partial<EnhancedPlugin> = {}): EnhancedPlugin {
    return {
      name: 'test-plugin',
      version: '1.0.0',
      description: 'test',
      hooks: {
        'after-serialize': async ctx => ({ content: ctx.content + '<!--x-->' }),
      },
      ...overrides,
    } as EnhancedPlugin;
  }

  it('a validation exception during a hook surfaces as a plugin failure (no swallow)', async () => {
    mockedCompare.mockRejectedValue(new Error('rasterizer unavailable'));
    manager.registerPlugin(
      plugin({
        validation: { enabled: true, maxDiffPercent: 1 } as never,
      })
    );
    await expect(
      manager.executeHook('after-serialize', {
        content: SVG,
        metadata: new Map(),
      } as never)
    ).rejects.toMatchObject({
      code: 'E_PLUGIN_VALIDATION_FAILED',
      exitCode: ExitCode.PluginFailure,
    });
    const metrics = manager.getMetrics();
    expect(metrics[metrics.length - 1].validationPassed).toBe(false);
  });

  it('rejects a plugin whose object-form validate() reports invalid', () => {
    const bad = plugin({
      validate: () => ({ valid: false, errors: ['missing configuration'] }),
    } as never);
    expect(() => manager.registerPlugin(bad)).toThrow(/failed validation/);
  });

  it('accepts a plugin whose object-form validate() reports valid', () => {
    const good = plugin({
      validate: () => ({ valid: true, errors: [] }),
    } as never);
    expect(() => manager.registerPlugin(good)).not.toThrow();
  });

  it('rejects a plugin whose validate() throws', () => {
    const bad = plugin({
      validate: () => {
        throw new Error('boom');
      },
    } as never);
    expect(() => manager.registerPlugin(bad)).toThrow(/failed validation/);
  });
});
