/**
 * Phase E — Behavioral tests for the Jest transformer/preset.
 *
 * The transformer runs synchronously, so it has an independent sync generation
 * path. These tests assert the produced CommonJS module shape, size/unsafe
 * enforcement, mock mode, and preset wiring.
 */

import { describe, it, expect } from '@jest/globals';
import {
  svgerJestTransformer,
  createJestTransformer,
  jestPreset,
} from '../../src/integrations/jest-preset.js';

const SAFE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" fill="currentColor"/></svg>';

function transform(
  svg: string,
  sourcePath: string,
  svger: Record<string, unknown> = {}
) {
  return svgerJestTransformer.process(svg, sourcePath, {
    transformerConfig: { svger },
  });
}

describe('Jest transformer (behavioral)', () => {
  it('emits CommonJS with module.exports and a .default alias', () => {
    const { code } = transform(SAFE_SVG, '/icons/Home.svg');
    expect(code).toContain('module.exports');
    expect(code).toContain('module.exports.default');
    expect(code).not.toMatch(/^\s*export default/m);
    expect(code).not.toMatch(/^\s*import\s/m);
  });

  it('derives a PascalCase component name from the path', () => {
    const { code } = transform(SAFE_SVG, '/icons/arrow-left.svg');
    expect(code).toContain('ArrowLeft');
  });

  it('honours the mock option', () => {
    const { code } = transform(SAFE_SVG, '/icons/Icon.svg', { mock: true });
    expect(code).toContain("require('react')");
    expect(code).toContain('module.exports = Icon');
    // A mock should not inline the real SVG geometry.
    expect(code).not.toContain('<circle');
  });

  it('rejects unsafe SVG input before generating (fail closed)', () => {
    const evil =
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
    expect(() => transform(evil, '/icons/Evil.svg')).toThrow();
  });

  it('enforces maxInputSizeBytes', () => {
    const big =
      '<svg xmlns="http://www.w3.org/2000/svg"><desc>' +
      'x'.repeat(512) +
      '</desc></svg>';
    expect(() =>
      transform(big, '/icons/Big.svg', { maxInputSizeBytes: 128 })
    ).toThrow();
  });

  it('createJestTransformer forwards preset options', () => {
    const transformer = createJestTransformer({ mock: true });
    const { code } = transformer.process(SAFE_SVG, '/icons/Mocked.svg', {});
    expect(code).toContain("require('react')");
    expect(code).toContain('module.exports = Mocked');
  });

  it('exposes a preset mapping .svg through the transformer', () => {
    expect(jestPreset.transform['\\.svg$']).toBeDefined();
    expect(jestPreset.moduleNameMapper['\\.svg$']).toBeDefined();
  });
});
