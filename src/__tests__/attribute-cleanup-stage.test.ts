/**
 * ED-SVGER-2026-03 Phase E (PR-E): semantic-safe attribute cleanup stage tests.
 *
 * Proves that the stage only performs transformations that are provably
 * semantics-preserving, edits the admitted source in place (preserving every
 * other byte), refuses unsafe or overlapping rewrites, and never throws.
 */
import { describe, it, expect } from '@jest/globals';
import {
  cleanupAttributesInSVG,
  shortenHexColor,
} from '../optimizers/attribute-cleanup-stage.js';
import { scanSVGSecurityBoundary } from '../security/svg-xml-safety.js';

const NS = 'xmlns="http://www.w3.org/2000/svg"';

describe('attribute-cleanup: shortenHexColor', () => {
  it('shortens #rrggbb when each channel pair repeats', () => {
    expect(shortenHexColor('#aabbcc')).toBe('#abc');
    expect(shortenHexColor('#FFFFFF')).toBe('#fff');
    expect(shortenHexColor('#00FF00')).toBe('#0f0');
  });

  it('lower-cases a hex that cannot be shortened', () => {
    expect(shortenHexColor('#ABCDEF')).toBe('#abcdef');
    expect(shortenHexColor('#123456')).toBe('#123456');
  });

  it('keeps already-short hex and lower-cases it', () => {
    expect(shortenHexColor('#AbC')).toBe('#abc');
    expect(shortenHexColor('#abc')).toBe('#abc');
  });

  it('never alters non-hex colour tokens', () => {
    expect(shortenHexColor('red')).toBe('red');
    expect(shortenHexColor('none')).toBe('none');
    expect(shortenHexColor('currentColor')).toBe('currentColor');
    expect(shortenHexColor('url(#paint)')).toBe('url(#paint)');
    expect(shortenHexColor('rgb(1,2,3)')).toBe('rgb(1,2,3)');
    expect(shortenHexColor('#ffff')).toBe('#ffff');
    expect(shortenHexColor('#gggggg')).toBe('#gggggg');
  });
});

describe('attribute-cleanup: colour shortening in presentation attributes', () => {
  it('shortens a shortenable hex fill', () => {
    const svg = `<svg ${NS}><rect fill="#AABBCC"/></svg>`;
    const result = cleanupAttributesInSVG(svg);
    expect(result.svg).toBe(`<svg ${NS}><rect fill="#abc"/></svg>`);
    expect(result.valuesRewritten).toBe(1);
    expect(result.changed).toBe(true);
  });

  it('shortens stroke and stop-color values', () => {
    const svg =
      `<svg ${NS}><linearGradient><stop offset="0" stop-color="#FFFFFF"/></linearGradient>` +
      `<path stroke="#0000FF"/></svg>`;
    const result = cleanupAttributesInSVG(svg);
    expect(result.svg).toContain('stop-color="#fff"');
    expect(result.svg).toContain('stroke="#00f"');
    expect(result.valuesRewritten).toBe(2);
  });

  it('does not touch colours inside a style attribute', () => {
    const svg = `<svg ${NS}><rect style="fill:#AABBCC"/></svg>`;
    const result = cleanupAttributesInSVG(svg);
    expect(result.svg).toBe(svg);
    expect(result.changed).toBe(false);
  });

  it('leaves whitespace-padded values untouched', () => {
    const svg = `<svg ${NS}><rect fill=" #AABBCC "/></svg>`;
    const result = cleanupAttributesInSVG(svg);
    expect(result.svg).toBe(svg);
  });

  it('can be disabled', () => {
    const svg = `<svg ${NS}><rect fill="#AABBCC"/></svg>`;
    const result = cleanupAttributesInSVG(svg, { shortenColors: false });
    expect(result.svg).toBe(svg);
  });
});

describe('attribute-cleanup: removing provably-default attributes', () => {
  it('removes initial-valued presentation attributes', () => {
    const svg = `<svg ${NS}><path fill-rule="nonzero" opacity="1" stroke-width="2" d="M0 0"/></svg>`;
    const result = cleanupAttributesInSVG(svg);
    expect(result.svg).toBe(
      `<svg ${NS}><path stroke-width="2" d="M0 0"/></svg>`
    );
    expect(result.attributesRemoved).toBe(2);
  });

  it('removes several initial-valued attributes without leaving double spaces', () => {
    const svg = `<svg ${NS}><path stroke-linecap="butt" stroke-linejoin="miter" stroke-miterlimit="4" d="M0 0"/></svg>`;
    const result = cleanupAttributesInSVG(svg);
    expect(result.svg).toBe(`<svg ${NS}><path d="M0 0"/></svg>`);
    expect(result.attributesRemoved).toBe(3);
  });

  it('keeps a non-initial value', () => {
    const svg = `<svg ${NS}><path stroke-linecap="round" d="M0 0"/></svg>`;
    const result = cleanupAttributesInSVG(svg);
    expect(result.svg).toBe(svg);
    expect(result.changed).toBe(false);
  });

  it('refuses when a local style attribute is present', () => {
    const svg = `<svg ${NS}><path style="fill:red" fill-opacity="1" d="M0 0"/></svg>`;
    const result = cleanupAttributesInSVG(svg);
    expect(result.svg).toBe(svg);
    expect(result.changed).toBe(false);
  });

  it('refuses when a local class attribute is present', () => {
    const svg = `<svg ${NS}><path class="a" opacity="1" d="M0 0"/></svg>`;
    const result = cleanupAttributesInSVG(svg);
    expect(result.svg).toBe(svg);
    expect(result.changed).toBe(false);
  });

  it('refuses when a document-level <style> element exists', () => {
    const svg = `<svg ${NS}><style>.a{opacity:0.5}</style><path opacity="1" d="M0 0"/></svg>`;
    const result = cleanupAttributesInSVG(svg);
    expect(result.svg).toBe(svg);
    expect(result.changed).toBe(false);
  });

  it('refuses when an ancestor sets the same property (would inherit it)', () => {
    const svg = `<svg ${NS}><g stroke-linejoin="round"><path stroke-linejoin="miter" d="M0 0"/></g></svg>`;
    const result = cleanupAttributesInSVG(svg);
    expect(result.svg).toBe(svg);
    expect(result.changed).toBe(false);
  });

  it('can be disabled', () => {
    const svg = `<svg ${NS}><path opacity="1" d="M0 0"/></svg>`;
    const result = cleanupAttributesInSVG(svg, {
      removeDefaultAttributes: false,
    });
    expect(result.svg).toBe(svg);
  });
});

describe('attribute-cleanup: collapsing empty groups', () => {
  it('collapses an empty <g></g> to <g/>', () => {
    const svg = `<svg ${NS}><g></g></svg>`;
    const result = cleanupAttributesInSVG(svg);
    expect(result.svg).toBe(`<svg ${NS}><g/></svg>`);
    expect(result.groupsCollapsed).toBe(1);
  });

  it('collapses a whitespace-only <g>', () => {
    const svg = `<svg ${NS}><g>   \n  </g></svg>`;
    const result = cleanupAttributesInSVG(svg);
    expect(result.svg).toBe(`<svg ${NS}><g/></svg>`);
  });

  it('collapses a group whose only attributes are defaults', () => {
    const svg = `<svg ${NS}><g opacity="1"></g></svg>`;
    const result = cleanupAttributesInSVG(svg);
    expect(result.svg).toBe(`<svg ${NS}><g/></svg>`);
  });

  it('does not collapse a group with element children', () => {
    const svg = `<svg ${NS}><g><path d="M0 0"/></g></svg>`;
    const result = cleanupAttributesInSVG(svg);
    expect(result.svg).toBe(svg);
    expect(result.groupsCollapsed).toBe(0);
  });

  it('does not collapse a group with significant text', () => {
    const svg = `<svg ${NS}><g>hello</g></svg>`;
    const result = cleanupAttributesInSVG(svg);
    expect(result.svg).toBe(svg);
  });

  it('can be disabled', () => {
    const svg = `<svg ${NS}><g></g></svg>`;
    const result = cleanupAttributesInSVG(svg, { collapseEmptyGroups: false });
    expect(result.svg).toBe(svg);
  });
});

describe('attribute-cleanup: preservation and safety guarantees', () => {
  it('preserves text, CDATA, comments, entities and other bytes', () => {
    const svg =
      `<svg ${NS}>` +
      `<!-- keep me -->` +
      `<title>  Version 1.234567  </title>` +
      `<desc>A &amp; B</desc>` +
      `<path fill="#AABBCC" d="M0 0"/>` +
      `<text xml:space="preserve"><![CDATA[ raw <x> ]]></text>` +
      `</svg>`;
    const result = cleanupAttributesInSVG(svg);
    expect(result.svg).toContain('<!-- keep me -->');
    expect(result.svg).toContain('<title>  Version 1.234567  </title>');
    expect(result.svg).toContain('<desc>A &amp; B</desc>');
    expect(result.svg).toContain('<![CDATA[ raw <x> ]]>');
    expect(result.svg).toContain('fill="#abc"');
  });

  it('returns the original source unchanged when admission fails', () => {
    const bad = '<svg><g></svg>';
    const result = cleanupAttributesInSVG(bad);
    expect(result.svg).toBe(bad);
    expect(result.changed).toBe(false);
    expect(result.fallbackReason).toMatch(/^not-admitted:/);
  });

  it('returns the original source unchanged for unsafe input', () => {
    const unsafe = `<svg ${NS}><script>alert(1)</script><path fill="#AABBCC"/></svg>`;
    const result = cleanupAttributesInSVG(unsafe);
    expect(result.svg).toBe(unsafe);
    expect(result.changed).toBe(false);
  });

  it('produces a document that still passes the security scanner', () => {
    const svg = `<svg ${NS}><rect fill="#AABBCC" opacity="1"/><g></g></svg>`;
    const result = cleanupAttributesInSVG(svg);
    expect(scanSVGSecurityBoundary(result.svg).findings).toHaveLength(0);
  });

  it('is idempotent: a second pass makes no further change', () => {
    const svg = `<svg ${NS}><rect fill="#AABBCC" opacity="1"/><g></g></svg>`;
    const once = cleanupAttributesInSVG(svg);
    const twice = cleanupAttributesInSVG(once.svg);
    expect(twice.svg).toBe(once.svg);
    expect(twice.changed).toBe(false);
  });

  it('does nothing to a document with no applicable cleanup', () => {
    const svg = `<svg ${NS}><path fill="url(#p)" d="M0 0"/></svg>`;
    const result = cleanupAttributesInSVG(svg);
    expect(result.svg).toBe(svg);
    expect(result.changed).toBe(false);
  });

  it('never removes non-default attributes', () => {
    const svg = `<svg ${NS}><path fill="#123456" opacity="0.5" stroke-width="3" d="M0 0"/></svg>`;
    const result = cleanupAttributesInSVG(svg);
    expect(result.svg).toBe(svg);
  });
});
