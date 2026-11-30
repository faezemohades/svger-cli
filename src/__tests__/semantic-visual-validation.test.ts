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

// ---------------------------------------------------------------------------
// G1-REVIEW-04 — render-path binding and dynamic-color fallbacks.
// ---------------------------------------------------------------------------

describe('G1-REVIEW-04 Finding 1: SVG extraction is bound to the render path', () => {
  it('an unused matching SVG cannot validate a component that renders different content', async () => {
    // The file contains the *correct* circle SVG, but it is defined in a helper
    // that the exported component never returns. The exported component renders
    // a square. A textual hunter would match the circle and pass; render-path
    // binding must extract the square (so the regression is caught).
    const source = `const CorrectIcon = () => (
  <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" fill="#3b82f6" /></svg>
);

export const Circle = () => (
  <svg viewBox="0 0 24 24"><rect x="0" y="0" width="24" height="24" fill="#3b82f6" /></svg>
);`;
    const result = await extract(source, 'react');
    expect(result.kind).toBe('svg');
    if (result.kind !== 'svg') return;
    expect(result.svg).toContain('<rect');
    expect(result.svg).not.toContain('<circle');
  });

  it('end-to-end: an unused matching SVG does not rescue a wrong rendered square', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'svger-rp-'));
    const sourcePath = path.join(dir, 'Circle.svg');
    await fs.writeFile(sourcePath, SOURCE_SVG, 'utf8');
    const component = `const Correct = () => (
  <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" fill="#3b82f6" /></svg>
);
export const Circle = () => (
  <svg viewBox="0 0 24 24"><rect width="24" height="24" fill="#000" /></svg>
);`;
    const colorPresence = jest.fn(async (before: string, after: string) => {
      const ok = before.includes('#3b82f6') && after.includes('#3b82f6');
      return { passed: ok, message: 'compared', mismatchPercent: ok ? 0 : 100 };
    });
    try {
      await expect(
        validateGeneratedArtifacts(
          [
            {
              name: 'Circle',
              source: sourcePath,
              content: component,
              framework: 'react',
              typescript: true,
              extension: 'tsx',
            },
          ],
          { compare: colorPresence }
        )
      ).rejects.toMatchObject({ code: 'E_VISUAL_REGRESSION' });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('G1-REVIEW-04 Finding 2: dynamic color fallbacks are preserved', () => {
  it('resolves a literal fill fallback exactly (never drops the color)', async () => {
    const source = `export const C = ({ fill }: any) => (
  <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" fill={fill || "#3b82f6"} /></svg>
);`;
    const result = await extract(source, 'react');
    expect(result.kind).toBe('svg');
    if (result.kind !== 'svg') return;
    expect(result.svg).toContain('fill="#3b82f6"');
  });

  it('resolves a chained color fallback to its terminal literal', async () => {
    const source = `export const C = ({ color, fill }: any) => (
  <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" fill={color || fill || "#3b82f6"} /></svg>
);`;
    const result = await extract(source, 'react');
    expect(result.kind).toBe('svg');
    if (result.kind !== 'svg') return;
    expect(result.svg).toContain('fill="#3b82f6"');
  });

  it('classifies a non-literal color fallback as unsupported', async () => {
    const source = `export const C = ({ fill, theme }: any) => (
  <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" fill={fill || theme.primary} /></svg>
);`;
    const result = await extract(source, 'react');
    expect(result.kind).toBe('unsupported');
  });

  it('detects a changed default fill via comparison', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'svger-fill-'));
    const sourcePath = path.join(dir, 'Circle.svg');
    await fs.writeFile(sourcePath, SOURCE_SVG, 'utf8');
    // Default fill changed from #3b82f6 to #000: the extracted color differs.
    const component = `export const C = ({ fill }: any) => (
  <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" fill={fill || "#000000"} /></svg>
);`;
    const colorPresence = jest.fn(async (before: string, after: string) => {
      const ok = before.includes('#3b82f6') && after.includes('#3b82f6');
      return { passed: ok, message: 'compared', mismatchPercent: ok ? 0 : 100 };
    });
    try {
      await expect(
        validateGeneratedArtifacts(
          [
            {
              name: 'Circle',
              source: sourcePath,
              content: component,
              framework: 'react',
              typescript: true,
              extension: 'tsx',
            },
          ],
          { compare: colorPresence }
        )
      ).rejects.toMatchObject({ code: 'E_VISUAL_REGRESSION' });
      // The extracted "after" must carry the changed color, not the original.
      const [, after] = colorPresence.mock.calls[0];
      expect(after).toContain('#000000');
      expect(after).not.toContain('#3b82f6');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('classifies a changed-but-unresolvable default fill as E_VALIDATION_UNSUPPORTED', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'svger-fill2-'));
    const sourcePath = path.join(dir, 'Circle.svg');
    await fs.writeFile(sourcePath, SOURCE_SVG, 'utf8');
    const component = `export const C = ({ fill, palette }: any) => (
  <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" fill={fill || palette.primary} /></svg>
);`;
    try {
      await expect(
        validateGeneratedArtifacts(
          [
            {
              name: 'Circle',
              source: sourcePath,
              content: component,
              framework: 'react',
              typescript: true,
              extension: 'tsx',
            },
          ],
          {
            compare: jest.fn(async () => ({
              passed: true,
              message: 'ok',
              mismatchPercent: 0,
            })),
          }
        )
      ).rejects.toMatchObject({ code: 'E_VALIDATION_UNSUPPORTED' });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('G1-REVIEW-04 Evidence 2: component that stopped rendering SVG', () => {
  it('fails closed instead of silently excluding a non-SVG component when a sibling validates', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'svger-nosvg-'));
    const sourcePath = path.join(dir, 'Circle.svg');
    await fs.writeFile(sourcePath, SOURCE_SVG, 'utf8');
    const faithful = `export const Circle = () => (
  <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" fill="#3b82f6" /></svg>
);`;
    const stoppedRenderingSvg = `export const Broken = () => <div>no svg here</div>;`;
    const passing = jest.fn(async () => ({
      passed: true,
      message: 'ok',
      mismatchPercent: 0,
    }));
    try {
      await expect(
        validateGeneratedArtifacts(
          [
            {
              name: 'Circle',
              source: sourcePath,
              content: faithful,
              framework: 'react',
              typescript: true,
              extension: 'tsx',
            },
            {
              name: 'Broken',
              source: sourcePath,
              content: stoppedRenderingSvg,
              framework: 'react',
              typescript: true,
              extension: 'tsx',
            },
          ],
          { compare: passing }
        )
      ).rejects.toMatchObject({ code: 'E_VALIDATION_UNSUPPORTED' });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('G1-REVIEW-04 Evidence 4: default (no-flag) generation is unchanged', () => {
  it('the no-flag component propagates a changed default fill (regression is visible)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'svger-nf-'));
    const sourcePath = path.join(dir, 'Circle.svg');
    await fs.writeFile(sourcePath, SOURCE_SVG, 'utf8');
    // Shape of the generator output: the source fill is a default that props
    // may override. A changed default fill changes the rendered output.
    const original = `export const Circle = (props: any) => (
  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill={props.fill || "#3b82f6"} {...props}>
    <circle cx="12" cy="12" r="9" fill={props.fill || "#3b82f6"} />
  </svg>
);`;
    const changedDefault = original.split('#3b82f6').join('#000000');
    const colorPresence = jest.fn(async (before: string, after: string) => {
      const ok = before.includes('#3b82f6') === after.includes('#3b82f6');
      return { passed: ok, message: 'compared', mismatchPercent: ok ? 0 : 100 };
    });
    const artifact = (content: string): ValidationArtifact => ({
      name: 'Circle',
      source: sourcePath,
      content,
      framework: 'react',
      typescript: true,
      extension: 'tsx',
    });
    try {
      // Faithful default passes.
      const ok = await validateGeneratedArtifacts([artifact(original)], {
        compare: colorPresence,
      });
      expect(ok.compared).toBe(1);
      // Changed default fill is detected as a regression, not dropped.
      await expect(
        validateGeneratedArtifacts([artifact(changedDefault)], {
          compare: colorPresence,
        })
      ).rejects.toMatchObject({ code: 'E_VISUAL_REGRESSION' });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('G1-REVIEW-05 Defect 1: renderOf must not enter internal function bodies', () => {
  it('an inner helper that returns a matching SVG is NOT the component render', async () => {
    // The exported component returns a <div> (it does not render an SVG). An
    // inner function declaration returns a matching <svg>. Collecting returns
    // from inside the inner function would wrongly treat that SVG as the
    // component's render output. The render path is only the component's own
    // returns, so this is "non-renderable" and must NOT be accepted as SVG.
    // (On the pre-fix SHA this returned `kind: 'svg'` and could pass.)
    const source = `export const C = () => {
  function inner() { return <svg viewBox="0 0 24 24"><rect width="24" height="24" fill="#3b82f6" /></svg>; }
  return <div>not an svg</div>;
};`;
    const result = await extract(source, 'react');
    expect(result.kind).not.toBe('svg');
    expect(result.kind).toBe('excluded');
  });

  it('an inner expression function that returns SVG is not the component render', async () => {
    // The component returns `null`; an inner function expression returns a
    // matching SVG. Descending into the inner function body would mis-collect
    // that SVG as the render output.
    const source = `export const C = () => {
  const render = function () { return <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" fill="#3b82f6" /></svg>; };
  return null;
};`;
    const result = await extract(source, 'react');
    expect(result.kind).not.toBe('svg');
    expect(result.kind).toBe('excluded');
  });

  it('end-to-end: an unused inner-function SVG cannot rescue a non-rendering component', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'svger-inner-'));
    const sourcePath = path.join(dir, 'Circle.svg');
    await fs.writeFile(sourcePath, SOURCE_SVG, 'utf8');
    const component = `export const Circle = () => {
  const makeSvg = function () { return <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" fill="#3b82f6" /></svg>; };
  return <div>stopped rendering svg</div>;
};`;
    try {
      await expect(
        validateGeneratedArtifacts(
          [
            {
              name: 'Circle',
              source: sourcePath,
              content: component,
              framework: 'react',
              typescript: true,
              extension: 'tsx',
            },
          ],
          {
            compare: jest.fn(async () => ({
              passed: true,
              message: 'ok',
              mismatchPercent: 0,
            })),
          }
        )
      ).rejects.toMatchObject({ code: 'E_VALIDATION_UNSUPPORTED' });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('G1-REVIEW-05 Defect 2: every operand of a || chain is validated', () => {
  it('rejects a call expression on the left of a || chain as unsupported', async () => {
    // `getColor() || "x" || "#3b82f6"` — the left side of the chain contains a
    // call expression. The default value cannot be proven statically, so the
    // whole binding is unverifiable. (On the pre-fix SHA this resolved to
    // `#3b82f6` because the nested left chain was accepted wholesale.)
    const source = `export const C = ({ fill }: any) => (
  <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" fill={getColor() || "x" || "#3b82f6"} /></svg>
);`;
    const result = await extract(source, 'react');
    expect(result.kind).toBe('unsupported');
  });

  it('rejects a call expression in the middle of a || chain as unsupported', async () => {
    // `fill || foo.bar() || "#3b82f6"` — a non-reference, non-literal operand
    // in a non-terminal position makes the default unverifiable.
    const source = `export const C = ({ fill }: any) => (
  <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" fill={fill || foo.bar() || "#3b82f6"} /></svg>
);`;
    const result = await extract(source, 'react');
    expect(result.kind).toBe('unsupported');
  });

  it('still resolves a fully-reference chain to its terminal literal', async () => {
    // Valid chains (all references, terminal literal) must keep resolving so a
    // changed default continues to be detectable.
    const source = `export const C = ({ color, fill }: any) => (
  <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" fill={color || fill || "#3b82f6"} /></svg>
);`;
    const result = await extract(source, 'react');
    expect(result.kind).toBe('svg');
    if (result.kind !== 'svg') return;
    expect(result.svg).toContain('fill="#3b82f6"');
  });
});
