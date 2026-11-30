/**
 * Phase E — Behavioral tests for the built-in SVGer plugins.
 *
 * The built-in plugins (`optimize`, `color-theme`, `minify`) hook `after-parse`,
 * which sits inside the Phase D re-screening boundary. These tests assert both
 * their transform behavior and that their output survives re-screening when
 * driven through the real processor.
 */

import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import {
  builtInPlugins,
  registerBuiltInPlugins,
} from '../../src/plugins/builtins.js';
import { SVGProcessor } from '../../src/processors/svg-processor.js';
import { EnhancedPluginManager } from '../../src/core/enhanced-plugin-manager.js';
import { OptLevel, getDefaultOptConfig } from '../../src/optimizers/types.js';
import type { PluginHookContext } from '../../src/types/plugin-system.js';

function makeContext(
  content: string,
  metadata: Array<[string, unknown]> = []
): PluginHookContext {
  return {
    content,
    config: getDefaultOptConfig(OptLevel.BASIC),
    originalContent: content,
    metadata: new Map(metadata),
  };
}

function pluginByName(name: string) {
  const plugin = builtInPlugins.find(p => p.name === name);
  if (!plugin) throw new Error(`built-in plugin ${name} not found`);
  return plugin;
}

const SVG =
  '<svg xmlns="http://www.w3.org/2000/svg">\n  <rect width="10" height="10" fill="#FF0000"/>\n</svg>';

describe('Built-in SVGer plugins (behavioral)', () => {
  it('exposes the expected built-in plugin set', () => {
    expect(builtInPlugins.map(p => p.name).sort()).toEqual([
      'color-theme',
      'minify',
      'optimize',
    ]);
  });

  it('minify collapses inter-tag whitespace', async () => {
    const plugin = pluginByName('minify');
    const result = await plugin.hooks['after-parse']!(makeContext(SVG));
    expect(result.content).not.toContain('>\n');
    expect(result.content).toContain('><');
  });

  it('color-theme applies a metadata-driven palette swap', async () => {
    const plugin = pluginByName('color-theme');
    const result = await plugin.hooks['after-parse']!(
      makeContext(SVG, [['theme', { '#FF0000': '#00FF00' }]])
    );
    expect(result.content).toContain('#00FF00');
    expect(result.content).not.toContain('#FF0000');
  });

  it('color-theme is a no-op without a theme', async () => {
    const plugin = pluginByName('color-theme');
    const result = await plugin.hooks['after-parse']!(makeContext(SVG));
    expect(result.content).toBe(SVG);
  });

  it('optimize runs the processor cleaning pipeline', async () => {
    const plugin = pluginByName('optimize');
    const result = await plugin.hooks['after-parse']!(makeContext(SVG));
    expect(result.content).toContain('<svg');
    // The optimizer normalizes/trims the document.
    expect(result.content.length).toBeLessThanOrEqual(SVG.length);
  });

  it('registerBuiltInPlugins registers inactive plugins on a manager', () => {
    const manager = new EnhancedPluginManager();
    registerBuiltInPlugins(manager);
    expect(manager.pluginCount).toBe(builtInPlugins.length);
    // Registered but not active.
    expect(manager.activePluginCount).toBe(0);
    manager.clearPlugins();
  });

  describe('through the processor re-screening boundary', () => {
    let manager: EnhancedPluginManager;

    beforeEach(() => {
      manager = new EnhancedPluginManager();
    });

    afterEach(() => {
      manager.clearPlugins();
    });

    it('an active built-in plugin still yields a generated component', async () => {
      manager.registerPlugin(pluginByName('minify'));
      const processor = new SVGProcessor({ pluginManager: manager });

      const component = await processor.generateComponent('Icon', SVG, {
        framework: 'react',
        unsafeInputPolicy: 'reject',
      });

      expect(component).toContain('Icon');
      expect(component).toContain('<rect');
    });

    it('a full built-in plugin stack produces safe output', async () => {
      registerBuiltInPlugins(manager);
      manager.activatePlugin('optimize');
      manager.activatePlugin('minify');
      const processor = new SVGProcessor({ pluginManager: manager });

      const component = await processor.generateComponent('Icon', SVG, {
        framework: 'react',
        unsafeInputPolicy: 'reject',
      });

      expect(component).not.toContain('<script');
      expect(component).toContain('svg');
    });
  });
});
