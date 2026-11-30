/**
 * Tests for semantic visual validation (G1 corrective, Action A).
 *
 * These prove the `build --validate` correction:
 *  - Generated framework source is reduced to renderable SVG before comparison.
 *  - Non-renderable artifacts (barrels, vanilla builders) are excluded.
 *  - Zero comparisons fail closed instead of silently passing.
 *  - The comparison engine is actually invoked (via the injected comparator,
 *    which is wired to the real engine in the build path).
 */
import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';

import { ExitCode, DiagnosticError } from '../contracts/diagnostics.js';
import {
  validateGeneratedArtifacts,
  type ValidationArtifact,
} from '../validation/semantic-visual-validation.js';
import {
  extractRenderableSvg,
  isBarrelModule,
} from '../validation/svg-component-extraction.js';

const SOURCE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" fill="#3b82f6"/></svg>';

const FAITHFUL_REACT = `import React from 'react';
export const Circle = (props: any) => (
  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" {...props}>
    <circle cx="12" cy="12" r="9" fill="#3b82f6" />
  </svg>
);`;

describe('extractRenderableSvg', () => {
  it('extracts the SVG root from a React component and strips bindings', () => {
    const result = extractRenderableSvg(FAITHFUL_REACT);
    expect(result).not.toBeNull();
    expect(result!.svg.startsWith('<svg')).toBe(true);
    expect(result!.svg).toContain('viewBox="0 0 24 24"');
    expect(result!.svg).not.toContain('{...props}');
    expect(result!.svg).not.toContain('import React');
  });

  it('injects the SVG namespace when missing', () => {
    const result = extractRenderableSvg('<svg viewBox="0 0 8 8"><rect/></svg>');
    expect(result!.svg).toContain('xmlns="http://www.w3.org/2000/svg"');
  });

  it('extracts from a Vue SFC', () => {
    const sfc = `<template>
  <svg viewBox="0 0 24 24" :width="width"><path d="M0 0h24v24H0z" /></svg>
</template>
<script setup>const width = 24;</script>`;
    const result = extractRenderableSvg(sfc);
    expect(result!.svg).toContain('<path');
    expect(result!.svg).not.toContain(':width');
  });

  it('returns null for barrel modules', () => {
    const barrel = `export { Circle } from './Circle';`;
    expect(isBarrelModule(barrel)).toBe(true);
    expect(extractRenderableSvg(barrel)).toBeNull();
  });

  it('returns null for vanilla DOM-builder components (no svg)', () => {
    const vanilla = `export function Circle(){ const el = document.createElementNS('http://www.w3.org/2000/svg','svg'); return el; }`;
    expect(extractRenderableSvg(vanilla)).toBeNull();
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

  function artifact(content: string, name = 'Circle'): ValidationArtifact {
    return { name, source: sourcePath, content };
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
    // The comparison receives static SVG, not framework source.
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
    const barrel = artifact(`export { Circle } from './Circle';`, 'index');
    const report = await validateGeneratedArtifacts(
      [artifact(FAITHFUL_REACT), barrel],
      { compare: passingCompare }
    );
    expect(report.compared).toBe(1);
    expect(report.excluded).toContain('index');
  });

  it('fails closed with E_VALIDATION_NO_COMPARISONS when nothing is renderable', async () => {
    const barrel = artifact(`export { Circle } from './Circle';`, 'index');
    await expect(
      validateGeneratedArtifacts([barrel], { compare: passingCompare })
    ).rejects.toMatchObject({ code: 'E_VALIDATION_NO_COMPARISONS' });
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
    const barrel = artifact(`export { Circle } from './Circle';`, 'index');
    await expect(
      validateGeneratedArtifacts([barrel], { compare: passingCompare })
    ).rejects.toBeInstanceOf(DiagnosticError);
  });
});
