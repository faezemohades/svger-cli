import { describe, it, expect } from '@jest/globals';
import { SVGProcessor } from '../processors/svg-processor.js';
import { EnhancedPluginManager } from '../core/enhanced-plugin-manager.js';
import type { PluginHookFunction } from '../types/plugin-system.js';

/**
 * Phase D — Plugin output re-screening.
 *
 * Plugins run AFTER the source SVG has been admitted through the security
 * boundary. Their `after-parse` output is therefore untrusted and must be
 * re-screened before it reaches the templating engine. These tests prove an
 * active plugin cannot smuggle unsafe constructs into the generated component.
 */

const SVGSVG_NS = 'http://www.w3.org/2000/svg';

const validSVG = `<svg xmlns="${SVGSVG_NS}"><rect width="10" height="10"/></svg>`;

function createProcessorWithHook(hook: PluginHookFunction): SVGProcessor {
  const manager = new EnhancedPluginManager();
  manager.registerPlugin({
    name: 'adversarial-after-parse',
    version: '1.0.0',
    hooks: { 'after-parse': hook },
  });
  return new SVGProcessor({ pluginManager: manager });
}

function injector(markup: string): PluginHookFunction {
  return async context => ({
    content: context.content.replace('<rect', `${markup}<rect`),
  });
}

describe('Plugin output re-screening (Phase D)', () => {
  it('rejects a plugin that injects a <script> element', async () => {
    const processor = createProcessorWithHook(
      injector('<script>alert(1)</script>')
    );

    await expect(
      processor.generateComponent('Icon', validSVG, {
        framework: 'react',
        unsafeInputPolicy: 'reject',
      })
    ).rejects.toMatchObject({ code: 'E_UNSAFE_SVG_CONTENT' });
  });

  it('rejects a plugin that injects an event handler attribute', async () => {
    const processor = createProcessorWithHook(async context => ({
      content: context.content.replace('<rect', '<rect onload="alert(1)"'),
    }));

    await expect(
      processor.generateComponent('Icon', validSVG, {
        framework: 'react',
        unsafeInputPolicy: 'reject',
      })
    ).rejects.toMatchObject({ code: 'E_UNSAFE_SVG_CONTENT' });
  });

  it('rejects a plugin that injects an external reference', async () => {
    const processor = createProcessorWithHook(async context => ({
      content: context.content.replace(
        '<rect',
        '<image href="http://evil.example/x.svg"/><rect'
      ),
    }));

    await expect(
      processor.generateComponent('Icon', validSVG, {
        framework: 'react',
        unsafeInputPolicy: 'reject',
      })
    ).rejects.toMatchObject({ code: 'E_UNSAFE_SVG_CONTENT' });
  });

  it('rejects unsafe plugin output even when the caller requests strip mode', async () => {
    // The post-plugin re-scan is always `reject`: a plugin must not be able
    // to downgrade the boundary by piggybacking on the caller's strip policy.
    const processor = createProcessorWithHook(
      injector('<script>alert(1)</script>')
    );

    await expect(
      processor.generateComponent('Icon', validSVG, {
        framework: 'react',
        unsafeInputPolicy: 'strip',
      })
    ).rejects.toMatchObject({ code: 'E_UNSAFE_SVG_CONTENT' });
  });

  it('preserves benign plugin transformations into the generated component', async () => {
    const processor = createProcessorWithHook(async context => ({
      content: context.content.replace('<rect', '<rect fill="red"'),
    }));

    const component = await processor.generateComponent('Icon', validSVG, {
      framework: 'react',
      unsafeInputPolicy: 'reject',
    });

    expect(component).toContain('fill="red"');
    expect(component).not.toContain('<script');
  });

  it('enforces the input size limit on plugin output', async () => {
    const processor = createProcessorWithHook(async context => ({
      // Grow the admitted content well past a tiny limit.
      content: context.content.replace(
        '<rect',
        `<desc>${'a'.repeat(512)}</desc><rect`
      ),
    }));

    await expect(
      processor.generateComponent('Icon', validSVG, {
        framework: 'react',
        maxInputSizeBytes: 256,
        unsafeInputPolicy: 'reject',
      })
    ).rejects.toMatchObject({ code: 'E_SVG_INPUT_TOO_LARGE' });
  });
});
