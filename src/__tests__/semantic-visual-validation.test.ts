/**
 * Tests for semantic visual validation (G1 corrective, Action A / G1-REVIEW-03).
 *
 * These prove the `build --validate` correction:
 *  - Generated framework source is reduced to renderable SVG before comparison.
 *  - Non-renderable artifacts (barrels, vanilla builders) are excluded.
 *  - Zero comparisons fail closed instead of silently passing.
 *  - The comparison engine is actually invoked (via the injected comparator,
 *    which is wired to the real engine in the build path).
 *  - FALSE-PASS PROTECTION: markup in comments/strings/unreachable code or an
 *    unrelated fragment can never satisfy the comparison.
 *  - Unverifiable dynamic bindings are hard errors, never silent exclusions.
 */
import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  jest,
} from '@jest/globals';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';

import { ExitCode, DiagnosticError } from '../contracts/diagnostics.js';
import {
  validateGeneratedArtifacts,
  type ValidationArtifact,
} from '../validation/semantic-visual-validation.js';
import {
  extractComponentSvg,
  isBarrelModule,
  type RenderContext,
} from '../validation/svg-component-extraction.js';

const SOURCE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" fill="#3b82f6"/></svg>';

const CTX: RenderContext = { width: '24', height: '24' };

const FAITHFUL_REACT = `import React from 'react';
export const Circle = (props: any) => (
  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" {...props}>
    <circle cx="12" cy="12" r="9" fill="#3b82f6" />
  </svg>
);`;

async function extract(
  source: string,
  framework: string,
  typescript = true,
  ctx: RenderContext = CTX
) {
  return extractComponentSvg(source, framework, typescript, ctx);
}

describe('extractComponentSvg (structural, per-framework)', () => {
  it('extracts the SVG root from a React component and drops spreads', async () => {
    const result = await extract(FAITHFUL_REACT, 'react');
    expect(result.kind).toBe('svg');
    if (result.kind !== 'svg') return;
    expect(result.svg.startsWith('<svg')).toBe(true);
    expect(result.svg).toContain('viewBox="0 0 24 24"');
    expect(result.svg).not.toContain('{...props}');
    expect(result.svg).not.toContain('import React');
  });

  it('injects the SVG namespace when missing', async () => {
    const result = await extract(
      `const C = () => <svg viewBox="0 0 8 8"><rect/></svg>;`,
      'react'
    );
    expect(result.kind).toBe('svg');
    if (result.kind !== 'svg') return;
    expect(result.svg).toContain('xmlns="http://www.w3.org/2000/svg"');
  });

  it('extracts from a Vue SFC and resolves default width/height bindings', async () => {
    const sfc = `<template>
  <svg viewBox="0 0 24 24" :width="width" :height="height"><path d="M0 0h24v24H0z" /></svg>
</template>
<script setup>const width = 24;</script>`;
    const result = await extract(sfc, 'vue');
    expect(result.kind).toBe('svg');
    if (result.kind !== 'svg') return;
    expect(result.svg).toContain('<path');
    expect(result.svg).not.toContain(':width');
    expect(result.svg).toContain('width="24"');
    expect(result.svg).toContain('height="24"');
  });

  it('extracts a Lit svg-tagged template and resolves this.width/height', async () => {
    const lit = `import { LitElement, svg } from 'lit';
export class C extends LitElement {
  render() {
    return svg\`
      <svg viewBox="0 0 24 24" width="\${this.width}" height="\${this.height}">
        <circle cx="12" cy="12" r="9" fill="#3b82f6" />
      </svg>
    \`;
  }
}`;
    const result = await extract(lit, 'lit', false, {
      width: '32',
      height: '32',
    });
    expect(result.kind).toBe('svg');
    if (result.kind !== 'svg') return;
    expect(result.svg).toContain('width="32"');
    expect(result.svg).toContain('height="32"');
    expect(result.svg).toContain('<circle');
  });

  it('returns excluded for barrel modules', async () => {
    const barrel = `export { Circle } from './Circle';`;
    expect(isBarrelModule(barrel)).toBe(true);
    const result = await extract(barrel, 'react');
    expect(result.kind).toBe('excluded');
  });

  it('returns excluded for vanilla DOM-builder components without svg root', async () => {
    const vanilla = `export function Circle(){ return document.createElement('div'); }`;
    const result = await extract(vanilla, 'vanilla');
    expect(result.kind).toBe('excluded');
  });
});

describe('extractComponentSvg anti-false-pass protection', () => {
  it('ignores <svg> text inside comments', async () => {
    const source = `// <svg viewBox="0 0 24 24"><circle r="9"/></svg>
export const X = 1;`;
    const result = await extract(source, 'react');
    expect(result.kind).toBe('excluded');
  });

  it('ignores <svg> text inside string literals', async () => {
    const source = `export const doc = "<svg viewBox='0 0 24 24'><circle r='9'/></svg>";`;
    const result = await extract(source, 'react');
    expect(result.kind).toBe('excluded');
  });

  it('does not treat an escaped svg in an unrelated element as renderable', async () => {
    const unrelated = `export const Doc = () => <blockquote>&lt;svg&gt;</blockquote>;`;
    const result = await extract(unrelated, 'react');
    expect(result.kind).toBe('excluded');
  });

  it('treats an unverifiable dynamic geometry binding as unsupported, not excluded', async () => {
    const source = `export const C = ({ d }: any) => <svg viewBox="0 0 24 24"><path d={d}/></svg>;`;
    const result = await extract(source, 'react');
    expect(result.kind).toBe('unsupported');
  });

  it('rejects a corrupted component even when a valid svg exists only in a comment', async () => {
    // The primary svg renders a square, but a *comment* contains the correct
    // circle. A textual hunter would pick the circle; the structural extractor
    // must extract the rendered square (so the diff catches the regression).
    const source = `export const C = () => (
  <svg viewBox="0 0 24 24">
    {/* <circle cx="12" cy="12" r="9" fill="#3b82f6" /> */}
    <rect x="0" y="0" width="24" height="24" fill="#3b82f6" />
  </svg>
);`;
    const result = await extract(source, 'react');
    expect(result.kind).toBe('svg');
    if (result.kind !== 'svg') return;
    expect(result.svg).toContain('<rect');
    expect(result.svg).not.toContain('<circle');
  });
});

describe('validateGeneratedArtifacts', () => {
  let dir: string;
  let sourcePath: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'svger-semantic-'));
    sourcePath = path.join(dir, 'Circle.svg');
    await fs.writeFile(sourcePath, SOURCE_SVG, 'utf8');
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  function artifact(
    content: string,
    name = 'Circle',
    overrides: Partial<ValidationArtifact> = {}
  ): ValidationArtifact {
    return {
      name,
      source: sourcePath,
      content,
      framework: 'react',
      typescript: true,
      extension: 'tsx',
      ...overrides,
    };
  }

  const passingCompare = jest.fn(async () => ({
    passed: true,
    message: 'ok',
    mismatchPercent: 0,
  }));

  it('compares extracted component SVG and passes for a faithful component', async () => {
    const report = await validateGeneratedArtifacts(
      [artifact(FAITHFUL_REACT)],
      {
        compare: passingCompare,
      }
    );
    expect(report.compared).toBe(1);
    expect(passingCompare).toHaveBeenCalledTimes(1);
    const [before, after] = passingCompare.mock.calls[0];
    expect(before).toContain('<circle');
    expect(after).not.toContain('import React');
    expect(after).toContain('<circle');
  });

  it('throws E_VISUAL_REGRESSION when a component regresses', async () => {
    const failing = jest.fn(async () => ({
      passed: false,
      message: 'Visual diff failed',
      mismatchPercent: 97,
    }));
    await expect(
      validateGeneratedArtifacts([artifact(FAITHFUL_REACT)], {
        compare: failing,
      })
    ).rejects.toMatchObject({
      code: 'E_VISUAL_REGRESSION',
      exitCode: ExitCode.VisualRegression,
    });
  });

  it('excludes barrels but still compares real components', async () => {
    const barrel = artifact(`export { Circle } from './Circle';`, 'index', {
      extension: 'ts',
    });
    const report = await validateGeneratedArtifacts(
      [artifact(FAITHFUL_REACT), barrel],
      { compare: passingCompare }
    );
    expect(report.compared).toBe(1);
    expect(report.excluded).toContain('index');
  });

  it('fails closed with E_VALIDATION_NO_COMPARISONS when nothing is renderable', async () => {
    const barrel = artifact(`export { Circle } from './Circle';`, 'index', {
      extension: 'ts',
    });
    await expect(
      validateGeneratedArtifacts([barrel], { compare: passingCompare })
    ).rejects.toMatchObject({ code: 'E_VALIDATION_NO_COMPARISONS' });
    expect(passingCompare).not.toHaveBeenCalled();
  });

  it('fails closed with E_VALIDATION_UNSUPPORTED for unverifiable markup', async () => {
    const dynamic = `export const C = ({ d }: any) => <svg viewBox="0 0 24 24"><path d={d}/></svg>;`;
    await expect(
      validateGeneratedArtifacts([artifact(dynamic)], {
        compare: passingCompare,
      })
    ).rejects.toMatchObject({ code: 'E_VALIDATION_UNSUPPORTED' });
    expect(passingCompare).not.toHaveBeenCalled();
  });

  it('fails closed with E_VALIDATION_UNAVAILABLE when the engine throws', async () => {
    const unavailable = jest.fn(async () => {
      throw new Error('sharp not installed');
    });
    await expect(
      validateGeneratedArtifacts([artifact(FAITHFUL_REACT)], {
        compare: unavailable,
      })
    ).rejects.toMatchObject({ code: 'E_VALIDATION_UNAVAILABLE' });
  });

  it('surfaces the thrown DiagnosticError instance for callers', async () => {
    const barrel = artifact(`export { Circle } from './Circle';`, 'index', {
      extension: 'ts',
    });
    await expect(
      validateGeneratedArtifacts([barrel], { compare: passingCompare })
    ).rejects.toBeInstanceOf(DiagnosticError);
  });

  it('never passes a corrupted component because of an unrelated svg fragment', async () => {
    const corrupted = `export const C = () => (
  <svg viewBox="0 0 24 24">
    {/* <circle cx="12" cy="12" r="9" fill="#3b82f6" /> */}
    <rect x="0" y="0" width="24" height="24" fill="#000" />
  </svg>
);`;
    const colorPresence = jest.fn(async (before: string, after: string) => {
      const ok = before.includes('#3b82f6') && after.includes('#3b82f6');
      return { passed: ok, message: 'compared', mismatchPercent: ok ? 0 : 100 };
    });
    await expect(
      validateGeneratedArtifacts([artifact(corrupted)], {
        compare: colorPresence,
      })
    ).rejects.toMatchObject({ code: 'E_VISUAL_REGRESSION' });
  });
});
