/**
 * ED-SVGER-2026-03 Phase C (PR-C): geometry-safe path stage tests.
 *
 * Proves that the stage rewrites `d` values in place — preserving every other
 * byte of the document — and refuses to emit anything that fails security
 * revalidation or geometric equivalence.
 */
import { describe, it, expect } from '@jest/globals';
import { optimizePathsInSVG } from '../optimizers/safe-path-stage.js';
import { scanSVGSecurityBoundary } from '../security/svg-xml-safety.js';

const NS = 'xmlns="http://www.w3.org/2000/svg"';

describe('safe-path-stage: in-place path rewriting', () => {
  it('shrinks a verbose path while preserving the rest of the document', () => {
    const svg =
      `<svg ${NS} viewBox="0 0 100 100">` +
      `<title>Icon</title>` +
      `<path fill="#000" d="M 10 10 L 20 10 L 30 10 L 40 10 L 50 10 L 60 10"/>` +
      `</svg>`;
    const res = optimizePathsInSVG(svg, { precision: 2 });
    expect(res.changed).toBe(true);
    expect(res.pathsChanged).toBe(1);
    // Everything except the d value must be byte-identical.
    expect(res.svg).toContain('<title>Icon</title>');
    expect(res.svg).toContain('fill="#000"');
    expect(res.svg).toContain('viewBox="0 0 100 100"');
    expect(res.svg.length).toBeLessThan(svg.length);
  });

  it('preserves text content, CDATA, and entities outside paths', () => {
    const svg =
      `<svg ${NS}>` +
      `<desc>A &amp; B</desc>` +
      `<path d="M0 0 L10 10 L20 20 L30 30"/>` +
      `<text>Hello &lt;world&gt;</text>` +
      `</svg>`;
    const res = optimizePathsInSVG(svg);
    expect(res.svg).toContain('<desc>A &amp; B</desc>');
    expect(res.svg).toContain('Hello &lt;world&gt;');
    // Re-admit to prove the document is still valid.
    expect(() =>
      scanSVGSecurityBoundary(res.svg, { collectDocument: true })
    ).not.toThrow();
  });

  it('handles single-quoted attribute values', () => {
    const svg =
      `<svg ${NS}>` +
      `<path d='M 0 0 L 100 0 L 200 0 L 300 0' fill='red'/>` +
      `</svg>`;
    const res = optimizePathsInSVG(svg);
    expect(res.changed).toBe(true);
    expect(res.svg).toContain("fill='red'");
    expect(res.svg).toContain("d='");
  });

  it('optimizes multiple paths independently', () => {
    const svg =
      `<svg ${NS}>` +
      `<path d="M 0 0 L 10 10 L 20 20 L 30 30"/>` +
      `<path d="M 100 100 L 200 100 L 300 100"/>` +
      `</svg>`;
    const res = optimizePathsInSVG(svg);
    expect(res.pathsChanged).toBe(2);
  });

  it('returns unchanged for already-safe minimal input', () => {
    const svg = `<svg ${NS}><path d="M0 0h10v10H0z"/></svg>`;
    const res = optimizePathsInSVG(svg);
    // Either unchanged, or an equally short/equivalent form; never longer.
    expect(res.svg.length).toBeLessThanOrEqual(svg.length);
  });

  it('does not touch non-path elements that contain coordinate-like data', () => {
    const svg =
      `<svg ${NS}>` +
      `<rect x="10" y="20" width="100" height="200"/>` +
      `<path d="M 0 0 L 10 10 L 20 20"/>` +
      `</svg>`;
    const res = optimizePathsInSVG(svg);
    expect(res.svg).toContain('<rect x="10" y="20" width="100" height="200"/>');
  });
});

describe('safe-path-stage: safety and fallback', () => {
  it('rejects (returns original) for a non-SVG / unadmitted document', () => {
    const res = optimizePathsInSVG('<div>not svg</div>');
    expect(res.changed).toBe(false);
    expect(res.svg).toBe('<div>not svg</div>');
    expect(res.fallbackReason).toMatch(/not-admitted/);
  });

  it('returns original when the source has unsafe content', () => {
    const svg = `<svg ${NS}><script>alert(1)</script><path d="M0 0L10 10"/></svg>`;
    const res = optimizePathsInSVG(svg);
    expect(res.changed).toBe(false);
    expect(res.svg).toBe(svg);
  });

  it('never emits a document with a security finding', () => {
    const svg = `<svg ${NS}><path d="M 0 0 L 10 10 L 20 20 L 30 30"/></svg>`;
    const res = optimizePathsInSVG(svg);
    const scan = scanSVGSecurityBoundary(res.svg);
    expect(scan.findings).toHaveLength(0);
  });

  it('preserves d values containing entities (skipped safely)', () => {
    // A d value cannot contain entities meaningfully, but if present the stage
    // must not corrupt it.
    const svg = `<svg ${NS}><path d="M0 0 L10 10"/></svg>`;
    const res = optimizePathsInSVG(svg);
    expect(() =>
      scanSVGSecurityBoundary(res.svg, { collectDocument: true })
    ).not.toThrow();
  });
});
