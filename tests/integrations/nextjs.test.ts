/**
 * Phase E — Behavioral tests for the Next.js integration.
 *
 * Asserts the observable webpack configuration produced by `withSvger` and
 * `configureSvgImports`: plugin registration, SVG loader rule, SSR gating, and
 * preservation of user-supplied webpack hooks.
 */

import { describe, it, expect } from '@jest/globals';
import {
  withSvger,
  configureSvgImports,
  SvgerNextJsPlugin,
} from '../../src/integrations/nextjs.js';
import { SvgerWebpackPlugin } from '../../src/integrations/webpack.js';

function emptyWebpackConfig() {
  return { plugins: [], module: { rules: [] as unknown[] } };
}

describe('Next.js integration (behavioral)', () => {
  it('withSvger returns the base config keys and a webpack function', () => {
    const config = withSvger({ reactStrictMode: true });
    expect(config.reactStrictMode).toBe(true);
    expect(typeof config.webpack).toBe('function');
  });

  it('registers the SVGer webpack plugin and an SVG loader rule on client build', () => {
    const config = withSvger({
      svger: { source: './icons', output: './components', framework: 'react' },
    });
    const webpackConfig = emptyWebpackConfig();
    const result = config.webpack(webpackConfig, { isServer: false });

    const plugins = result.plugins as unknown[];
    expect(plugins.some(p => p instanceof SvgerWebpackPlugin)).toBe(true);

    const rules = result.module.rules as Array<{ test: RegExp }>;
    const svgRule = rules.find(r => r.test.test('icon.svg'));
    expect(svgRule).toBeDefined();
  });

  it('skips plugin registration on SSR when ssr is disabled', () => {
    const config = withSvger({
      svger: { source: './icons', output: './components', ssr: false },
    });
    const webpackConfig = emptyWebpackConfig();
    const result = config.webpack(webpackConfig, { isServer: true });

    const plugins = result.plugins as unknown[];
    expect(plugins.some(p => p instanceof SvgerWebpackPlugin)).toBe(false);
  });

  it('registers the plugin on SSR when ssr is not disabled', () => {
    const config = withSvger({
      svger: { source: './icons', output: './components' },
    });
    const webpackConfig = emptyWebpackConfig();
    const result = config.webpack(webpackConfig, { isServer: true });

    const plugins = result.plugins as unknown[];
    expect(plugins.some(p => p instanceof SvgerWebpackPlugin)).toBe(true);
  });

  it('prefers the svger-scoped webpack hook when provided', () => {
    let svgerHookCalled = false;
    const config = withSvger({
      svger: {
        webpack: () => {
          svgerHookCalled = true;
          return { customized: true };
        },
      },
    });
    const result = config.webpack(emptyWebpackConfig(), { isServer: false });
    expect(svgerHookCalled).toBe(true);
    expect(result).toEqual({ customized: true });
  });

  it('falls back to the base nextConfig webpack hook', () => {
    let baseHookCalled = false;
    const config = withSvger({
      webpack: () => {
        baseHookCalled = true;
        return { base: true };
      },
    });
    const result = config.webpack(emptyWebpackConfig(), { isServer: false });
    expect(baseHookCalled).toBe(true);
    expect(result).toEqual({ base: true });
  });

  it('SvgerNextJsPlugin is a webpack plugin', () => {
    const plugin = new SvgerNextJsPlugin({ source: './icons' });
    expect(plugin).toBeInstanceOf(SvgerWebpackPlugin);
    expect(typeof plugin.apply).toBe('function');
  });

  it('configureSvgImports appends an SVG loader rule', () => {
    const config = emptyWebpackConfig();
    configureSvgImports(config, { framework: 'preact', typescript: false });
    const rules = config.module.rules as Array<{
      test: RegExp;
      use: Array<{ loader: string; options: Record<string, unknown> }>;
    }>;
    const svgRule = rules.find(r => r.test.test('x.svg'));
    expect(svgRule).toBeDefined();
    expect(svgRule?.use[0].loader).toBe('svger-cli/webpack-loader');
    expect(svgRule?.use[0].options.framework).toBe('preact');
    expect(svgRule?.use[0].options.typescript).toBe(false);
  });
});
