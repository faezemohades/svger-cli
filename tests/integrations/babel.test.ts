/**
 * Phase E — Behavioral tests for the Babel integration.
 *
 * Exercises the real Babel visitor (`Program.enter`, `ImportDeclaration`,
 * `CallExpression`) with lightweight fake NodePaths, plus pre-build SVG
 * processing and the security/policy plumbing.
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
import { svgerBabelPlugin } from '../../src/integrations/babel.js';

const testDir = path.join(
  process.cwd(),
  'tests/test-integration-babel-behavior'
);
const sourceDir = path.join(testDir, 'src/icons');
const outputDir = path.join(testDir, 'dist/components');

const SAFE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/></svg>';

function writeFixture(name: string, content: string): string {
  const filePath = path.join(sourceDir, name);
  fs.writeFileSync(filePath, content, 'utf-8');
  return filePath;
}

interface FakeImportNode {
  source: { value: string };
}
interface FakeCallNode {
  callee: { type: string };
  arguments: Array<{ type: string; value: string }>;
}

function importPath(value: string) {
  const node: FakeImportNode = { source: { value } };
  return { node };
}

function callPath(value: string) {
  const node: FakeCallNode = {
    callee: { type: 'Import' },
    arguments: [{ type: 'StringLiteral', value }],
  };
  return { node };
}

describe('Babel integration (behavioral)', () => {
  beforeEach(() => {
    fs.rmSync(testDir, { recursive: true, force: true });
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.mkdirSync(outputDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  it('rewrites static SVG import specifiers to component paths', () => {
    const plugin = svgerBabelPlugin(null, {
      source: sourceDir,
      output: outputDir,
      framework: 'react',
      typescript: true,
      processOnInit: false,
    });

    const nodePath = importPath('./icons/home.svg');
    plugin.visitor.ImportDeclaration(nodePath);

    expect(nodePath.node.source.value).toMatch(/Home(\.tsx)?$/);
    expect(nodePath.node.source.value).not.toMatch(/\.svg$/);
  });

  it('rewrites dynamic import() SVG specifiers', () => {
    const plugin = svgerBabelPlugin(null, {
      source: sourceDir,
      output: outputDir,
      framework: 'react',
      typescript: true,
      processOnInit: false,
    });

    const nodePath = callPath('./icons/arrow.svg');
    plugin.visitor.CallExpression(nodePath);

    expect(nodePath.node.arguments[0].value).toMatch(/Arrow(\.tsx)?$/);
    expect(nodePath.node.arguments[0].value).not.toMatch(/\.svg$/);
  });

  it('leaves non-SVG imports untouched', () => {
    const plugin = svgerBabelPlugin(null, {
      source: sourceDir,
      output: outputDir,
      processOnInit: false,
    });

    const nodePath = importPath('./util/helpers');
    plugin.visitor.ImportDeclaration(nodePath);
    expect(nodePath.node.source.value).toBe('./util/helpers');
  });

  it('does not rewrite imports when transformImports is false', () => {
    const plugin = svgerBabelPlugin(null, {
      source: sourceDir,
      output: outputDir,
      transformImports: false,
      processOnInit: false,
    });

    const nodePath = importPath('./icons/home.svg');
    plugin.visitor.ImportDeclaration(nodePath);
    expect(nodePath.node.source.value).toBe('./icons/home.svg');
  });

  it('Program.enter processes SVGs into artifacts', async () => {
    writeFixture('Home.svg', SAFE_SVG);
    const plugin = svgerBabelPlugin(null, {
      source: sourceDir,
      output: outputDir,
      framework: 'react',
      typescript: true,
    });

    await plugin.visitor.Program.enter();

    expect(fs.readdirSync(outputDir)).toContain('Home.tsx');
  });

  it('Program.enter rejects unsafe SVG input (fail closed)', async () => {
    writeFixture(
      'Evil.svg',
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'
    );
    const plugin = svgerBabelPlugin(null, {
      source: sourceDir,
      output: outputDir,
      framework: 'react',
      typescript: true,
    });

    await expect(plugin.visitor.Program.enter()).rejects.toMatchObject({
      code: 'E_UNSAFE_SVG_CONTENT',
    });
    // No partial artifact should be committed for the unsafe file.
    expect(fs.existsSync(path.join(outputDir, 'Evil.tsx'))).toBe(false);
  });

  it('threads svgerOptimizationLevel to the processor', async () => {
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
      writeFixture('Threaded.svg', SAFE_SVG);
      const plugin = svgerBabelPlugin(null, {
        source: sourceDir,
        output: outputDir,
        framework: 'react',
        typescript: true,
        svgerOptimizationLevel: 'aggressive',
      });
      await plugin.visitor.Program.enter();

      expect(seen.length).toBeGreaterThanOrEqual(1);
      expect(seen[0].optimizationLevel).toBe('aggressive');
    } finally {
      spy.mockRestore();
    }
  });
});
