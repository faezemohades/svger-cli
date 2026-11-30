/**
 * Regression tests for the Vite virtual-module pre-transpile pipeline.
 *
 * These guard the fix for the dev-server bug where `virtual:svger/<name>`
 * imports failed with "invalid JS syntax / jsx to preserve" because the standard
 * `\0`-marked virtual id was skipped by Vite's `createFilter`. The plugin now
 * pre-transpiles the component to plain JS in `load`; here we test the
 * framework-agnostic pieces that do not require a running Vite instance.
 */
import {
  stripTypeOnlySyntax,
  emitVirtualModule,
  resetVirtualModuleEngineForTesting,
} from '../integrations/virtual-module';
import { reactTemplate } from '../templates/ComponentTemplate';

const SAMPLE_SVG = '<svg viewBox="0 0 24 24"><path d="M1 2h3v4"/></svg>';

describe('virtual-module pre-transpile', () => {
  beforeEach(() => {
    resetVirtualModuleEngineForTesting();
  });

  describe('stripTypeOnlySyntax', () => {
    it('removes import type declarations but keeps value imports', () => {
      const src =
        'import type { SVGProps } from "react";\n' +
        'import { h } from "preact";\n' +
        'const X = 1;\n';
      const out = stripTypeOnlySyntax(src);
      expect(out).not.toMatch(/import type/);
      expect(out).toContain('import { h } from "preact";');
      expect(out).toContain('const X = 1;');
    });

    it('removes export type re-exports', () => {
      const src =
        'export type { Foo } from "./foo";\n' +
        'export type Bar = string;\n' +
        'export const y = 2;\n';
      const out = stripTypeOnlySyntax(src);
      expect(out).not.toMatch(/export type \{/);
      expect(out).toContain('export const y = 2;');
    });
  });

  describe('emitVirtualModule (no Vite available)', () => {
    // In the jest environment `vite` is a devDependency to the app but not
    // importable from this package; emitVirtualModule must degrade gracefully to
    // a type-stripped component rather than throwing.
    it('strips type-only imports from a generated React component', async () => {
      const component = reactTemplate({
        componentName: 'Home',
        svgContent: SAMPLE_SVG,
      });
      expect(component).toMatch(/import type \{ SVGProps \}/);

      const out = await emitVirtualModule({
        framework: 'react',
        typescript: true,
        componentSource: component,
        componentName: 'Home',
      });

      expect(['oxc', 'babel', 'none']).toContain(out.engine);
      expect(out.code).not.toMatch(/import type/);
      // The export contract must survive regardless of the engine used.
      expect(out.code).toMatch(/export default SvgHome/);
    });

    it('is deterministic for the same input', async () => {
      const component = reactTemplate({
        componentName: 'Icon',
        svgContent: SAMPLE_SVG,
      });
      const a = await emitVirtualModule({
        framework: 'react',
        typescript: false,
        componentSource: component,
        componentName: 'Icon',
      });
      resetVirtualModuleEngineForTesting();
      const b = await emitVirtualModule({
        framework: 'react',
        typescript: false,
        componentSource: component,
        componentName: 'Icon',
      });
      expect(a.code).toEqual(b.code);
    });
  });
});
