/**
 * Phase E — Behavioral tests for the Webpack integration.
 *
 * Drives the real plugin `apply` (beforeCompile) and the `svgerLoader` against
 * temp fixtures, asserting artifacts, security fail-closed behavior, and the
 * optimizationLevel/size policy plumbing added in Phase D.
 */

import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  jest,
} from '@jest/globals';
import path from 'path';
import fs from 'fs';
import {
  SvgerWebpackPlugin,
  svgerLoader,
} from '../../src/integrations/webpack.js';

const testDir = path.join(
  process.cwd(),
  'tests/test-integration-webpack-behavior'
);
const sourceDir = path.join(testDir, 'src/icons');
const outputDir = path.join(testDir, 'dist/components');

const SAFE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" fill="currentColor"/></svg>';

function writeFixture(name: string, content: string): string {
  const filePath = path.join(sourceDir, name);
  fs.writeFileSync(filePath, content, 'utf-8');
  return filePath;
}

function mockCompiler() {
  let beforeCompile: (() => Promise<void>) | undefined;
  return {
    hooks: {
      beforeCompile: {
        tapPromise: (_name: string, fn: () => Promise<void>) => {
          beforeCompile = fn;
        },
      },
      watchRun: { tapPromise: () => {} },
      done: { tap: () => {} },
      watchClose: { tap: () => {} },
    },
    options: { watch: false, context: testDir },
    context: testDir,
    async runBeforeCompile() {
      if (!beforeCompile) throw new Error('beforeCompile not registered');
      await beforeCompile();
    },
  } as any;
}

describe('Webpack integration (behavioral)', () => {
  beforeEach(() => {
    fs.rmSync(testDir, { recursive: true, force: true });
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.mkdirSync(outputDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  it('apply/beforeCompile generates component artifacts', async () => {
    writeFixture('Home.svg', SAFE_SVG);
    const plugin = new SvgerWebpackPlugin({
      source: sourceDir,
      output: outputDir,
      framework: 'react',
      typescript: true,
      generateIndex: false,
    });
    const compiler = mockCompiler();
    plugin.apply(compiler);
    await compiler.runBeforeCompile();

    expect(fs.readdirSync(outputDir)).toContain('Home.tsx');
  });

  it('apply/beforeCompile emits an index when generateIndex is on', async () => {
    writeFixture('Home.svg', SAFE_SVG);
    writeFixture('Star.svg', SAFE_SVG);
    const plugin = new SvgerWebpackPlugin({
      source: sourceDir,
      output: outputDir,
      framework: 'react',
      typescript: true,
      generateIndex: true,
    });
    const compiler = mockCompiler();
    plugin.apply(compiler);
    await compiler.runBeforeCompile();

    const index = fs.readFileSync(path.join(outputDir, 'index.ts'), 'utf-8');
    expect(index).toContain('Home');
    expect(index).toContain('Star');
  });

  it('threads svgerOptimizationLevel to the processor (plugin path)', async () => {
    const { svgProcessor } = await import(
      '../../src/processors/svg-processor.js'
    );
    const realProcess = svgProcessor.processSVGFile.bind(svgProcessor);
    const seen: Array<Record<string, unknown>> = [];
    const spy = jest
      .spyOn(svgProcessor, 'processSVGFile')
      .mockImplementation(async (p, out, options) => {
        seen.push({ ...(options as Record<string, unknown>) });
        return realProcess(p, out, options);
      });

    try {
      writeFixture('Threaded.svg', SAFE_SVG);
      const plugin = new SvgerWebpackPlugin({
        source: sourceDir,
        output: outputDir,
        framework: 'react',
        typescript: true,
        generateIndex: false,
        svgerOptimizationLevel: 'maximum',
      });
      const compiler = mockCompiler();
      plugin.apply(compiler);
      await compiler.runBeforeCompile();

      expect(seen.length).toBeGreaterThanOrEqual(1);
      expect(seen[0].optimizationLevel).toBe('maximum');
    } finally {
      spy.mockRestore();
    }
  });

  describe('svgerLoader', () => {
    function loaderContext(
      overrides: { hot?: boolean; options?: Record<string, unknown> } = {}
    ) {
      const result: { code?: string; error?: Error } = {};
      const ctx = {
        resourcePath: '/icons/Home.svg',
        hot: overrides.hot ?? false,
        getOptions: () => overrides.options ?? {},
        async: () => (err: Error | null, code?: string) => {
          if (err) result.error = err;
          else result.code = code;
        },
      };
      return { ctx, result };
    }

    it('transforms SVG into a React component', async () => {
      const { ctx, result } = loaderContext({
        options: { framework: 'react', typescript: true },
      });
      await svgerLoader.call(ctx, SAFE_SVG);
      expect(result.error).toBeUndefined();
      expect(result.code).toContain('Home');
      expect(result.code).toContain('svg');
    });

    it('appends HMR boilerplate when hot', async () => {
      const { ctx, result } = loaderContext({
        hot: true,
        options: { framework: 'react' },
      });
      await svgerLoader.call(ctx, SAFE_SVG);
      expect(result.code).toContain('module.hot');
    });

    it('rejects unsafe input via the callback error (fail closed)', async () => {
      const { ctx, result } = loaderContext({
        options: { framework: 'react' },
      });
      await svgerLoader.call(
        ctx,
        '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'
      );
      expect(result.error).toBeDefined();
      expect((result.error as { code?: string }).code).toBe(
        'E_UNSAFE_SVG_CONTENT'
      );
      expect(result.code).toBeUndefined();
    });

    it('enforces maxInputSizeBytes', async () => {
      const { ctx, result } = loaderContext({
        options: { framework: 'react', maxInputSizeBytes: 64 },
      });
      await svgerLoader.call(
        ctx,
        '<svg xmlns="http://www.w3.org/2000/svg"><desc>' +
          'x'.repeat(256) +
          '</desc></svg>'
      );
      expect(result.error).toBeDefined();
      expect((result.error as { code?: string }).code).toBe(
        'E_SVG_INPUT_TOO_LARGE'
      );
    });
  });
});
