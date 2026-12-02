/**
 * Phase E — Behavioral tests for the Rollup integration.
 *
 * Drives the real plugin hooks (`buildStart`, `load`, `transform`) against a
 * temp fixture and asserts the observable artifacts and the security/policy
 * plumbing (optimization level, size limit, unsafe rejection, export type).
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
import { svgerRollupPlugin } from '../../src/integrations/rollup.js';

const testDir = path.join(
  process.cwd(),
  'tests/test-integration-rollup-behavior'
);
const sourceDir = path.join(testDir, 'src/icons');
const outputDir = path.join(testDir, 'dist/components');

const SAFE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" fill="currentColor"/></svg>';
const UNSAFE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';

function writeFixture(name: string, content: string): string {
  const filePath = path.join(sourceDir, name);
  fs.writeFileSync(filePath, content, 'utf-8');
  return filePath;
}

describe('Rollup integration (behavioral)', () => {
  beforeEach(() => {
    fs.rmSync(testDir, { recursive: true, force: true });
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.mkdirSync(outputDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  it('buildStart processes SVG files into component artifacts', async () => {
    writeFixture('Home.svg', SAFE_SVG);
    const plugin = svgerRollupPlugin({
      source: sourceDir,
      output: outputDir,
      framework: 'react',
      typescript: true,
    });

    await plugin.buildStart();

    const files = fs.readdirSync(outputDir);
    expect(files).toContain('Home.tsx');
    const component = fs.readFileSync(
      path.join(outputDir, 'Home.tsx'),
      'utf-8'
    );
    expect(component).toContain('Home');
    expect(component).toContain('svg');
  });

  it('load transforms an on-disk SVG id into component code', async () => {
    const svgPath = writeFixture('Arrow.svg', SAFE_SVG);
    const plugin = svgerRollupPlugin({
      source: sourceDir,
      output: outputDir,
      framework: 'react',
      typescript: true,
    });

    const result = await plugin.load(svgPath);
    expect(result).toBeTruthy();
    expect(result.code).toContain('Arrow');
    expect(result.code).toContain('svg');
  });

  it('load emits a named export when exportType is "named"', async () => {
    const svgPath = writeFixture('Star.svg', SAFE_SVG);
    const plugin = svgerRollupPlugin({
      source: sourceDir,
      output: outputDir,
      framework: 'react',
      exportType: 'named',
    });

    const result = await plugin.load(svgPath);
    expect(result.code).toMatch(/export\s*\{\s*Star\s*\}/);
  });

  it('transform treats inline SVG content as untrusted input', async () => {
    const plugin = svgerRollupPlugin({
      source: sourceDir,
      output: outputDir,
      framework: 'react',
    });

    const badId = path.join(sourceDir, 'Evil.svg');
    await expect(plugin.transform(UNSAFE_SVG, badId)).rejects.toMatchObject({
      code: 'E_UNSAFE_SVG_CONTENT',
    });
  });

  it('honours maxInputSizeBytes on oversized transform input', async () => {
    const plugin = svgerRollupPlugin({
      source: sourceDir,
      output: outputDir,
      framework: 'react',
      maxInputSizeBytes: 64,
    });

    const bigId = path.join(sourceDir, 'Big.svg');
    const big =
      '<svg xmlns="http://www.w3.org/2000/svg"><desc>' +
      'x'.repeat(256) +
      '</desc></svg>';
    await expect(plugin.transform(big, bigId)).rejects.toMatchObject({
      code: 'E_SVG_INPUT_TOO_LARGE',
    });
  });

  it('does not intercept non-SVG modules', async () => {
    const plugin = svgerRollupPlugin({ source: sourceDir, output: outputDir });
    expect(await plugin.load('/tmp/app.tsx')).toBeUndefined();
    expect(await plugin.resolveId('/tmp/app.ts')).toBeUndefined();
  });

  it('threads svgerOptimizationLevel to the processor', async () => {
    // Observe the exact options forwarded to svgProcessor.generateComponent so
    // we can prove the integration resolves and forwards the policy rather
    // than relying on output-shape heuristics.
    const { svgProcessor } = await import(
      '../../src/processors/svg-processor.js'
    );
    const realGenerate = svgProcessor.generateComponent.bind(svgProcessor);
    const seen: Array<Record<string, unknown>> = [];
    const spy = jest
      .spyOn(svgProcessor, 'generateComponent')
      .mockImplementation(async (name, content, options) => {
        seen.push({ ...(options as Record<string, unknown>) });
        return realGenerate(name, content, options);
      });

    try {
      const plugin = svgerRollupPlugin({
        source: sourceDir,
        output: outputDir,
        framework: 'react',
        svgerOptimizationLevel: 'maximum',
      });
      const id = path.join(sourceDir, 'Threaded.svg');
      await plugin.transform(SAFE_SVG, id);

      expect(seen).toHaveLength(1);
      expect(seen[0].optimizationLevel).toBe('maximum');
    } finally {
      spy.mockRestore();
    }
  });
});
