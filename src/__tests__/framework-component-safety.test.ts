import { describe, it, expect } from '@jest/globals';
import { SVGProcessor } from '../processors/svg-processor.js';
import type { PerformanceEngine } from '../core/performance-engine.js';
import type { ComponentGenerationOptions } from '../types/index.js';

/**
 * `generateFrameworkComponent` re-screens optimizer output.
 *
 * The optimization step transforms already-admitted source and may itself
 * introduce unsafe constructs. Its output must be re-scanned (always in
 * 'reject' mode) and the *verified* result — never the raw optimizer output —
 * must be what reaches the templating engine.
 */

const SVGSVG_NS = 'http://www.w3.org/2000/svg';
const validSVG = `<svg xmlns="${SVGSVG_NS}"><rect width="10" height="10"/></svg>`;

function processorWithOptimizer(
  optimizeSVGContent: (content: string, level: string) => string
): SVGProcessor {
  const engine = { optimizeSVGContent } as unknown as PerformanceEngine;
  return new SVGProcessor({ performanceEngine: engine });
}

const baseOptions: ComponentGenerationOptions = {
  componentName: 'Icon',
  framework: 'react',
  typescript: true,
  unsafeInputPolicy: 'reject',
};

describe('generateFrameworkComponent optimizer re-screening', () => {
  it('rejects optimizer output that introduces a <script> element', async () => {
    const processor = processorWithOptimizer(
      () => `<svg xmlns="${SVGSVG_NS}"><script>alert(1)</script></svg>`
    );

    await expect(
      processor.generateFrameworkComponent('Icon', validSVG, baseOptions)
    ).rejects.toMatchObject({ code: 'E_UNSAFE_SVG_CONTENT' });
  });

  it('rejects optimizer output that introduces an event handler', async () => {
    const processor = processorWithOptimizer(
      () => `<svg xmlns="${SVGSVG_NS}"><rect onload="alert(1)"/></svg>`
    );

    await expect(
      processor.generateFrameworkComponent('Icon', validSVG, baseOptions)
    ).rejects.toMatchObject({ code: 'E_UNSAFE_SVG_CONTENT' });
  });

  it('rejects optimizer output even when the caller requests strip mode', async () => {
    const processor = processorWithOptimizer(
      () => `<svg xmlns="${SVGSVG_NS}"><script>alert(1)</script></svg>`
    );

    await expect(
      processor.generateFrameworkComponent('Icon', validSVG, {
        ...baseOptions,
        unsafeInputPolicy: 'strip',
      })
    ).rejects.toMatchObject({ code: 'E_UNSAFE_SVG_CONTENT' });
  });

  it('templates the verified optimizer output (not the raw output)', async () => {
    const processor = processorWithOptimizer(
      () =>
        `<svg xmlns="${SVGSVG_NS}"><rect data-from="optimizer" fill="red"/></svg>`
    );

    const component = await processor.generateFrameworkComponent(
      'Icon',
      validSVG,
      baseOptions
    );

    expect(component).toContain('data-from="optimizer"');
    expect(component).toContain('fill="red"');
    expect(component).not.toContain('<script');
  });
});
