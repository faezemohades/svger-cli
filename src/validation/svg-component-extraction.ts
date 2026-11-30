/**
 * Semantic SVG extraction for generated component sources.
 *
 * A visual comparison must compare *renderable SVG markup* to *renderable SVG
 * markup*. Generated component files contain framework scaffolding (imports,
 * function/class declarations, `return (` wrappers, `<script>`/`<style>`
 * blocks, template literals, barrel re-exports, etc.) that must never be fed to
 * an SVG rasterizer. This module recovers the SVG root element from a generated
 * component's text so the comparison is semantically valid.
 *
 * It is intentionally dependency-light and deterministic: it does not attempt
 * to execute or fully parse framework code, only to locate the SVG root element
 * and its surrounding context (namespace attributes).
 */

/** A renderable SVG document recovered from a generated component. */
export interface ExtractedSvg {
  /** A self-contained SVG document suitable for rasterization. */
  svg: string;
}

const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';

/**
 * Return the index just past the matching closing `</name>` tag, given the
 * index of the opening `<name ...>` and the element name. Handles nested
 * same-name elements and self-closing tags. Returns -1 if unbalanced.
 */
function findElementEnd(
  source: string,
  openIndex: number,
  name: string
): number {
  const openRe = new RegExp(`<${name}\\b[^>]*?(/?)>`, 'giu');
  const closeRe = new RegExp(`</${name}\\s*>`, 'giu');
  let depth = 0;
  let cursor = openIndex;
  while (cursor < source.length) {
    openRe.lastIndex = cursor;
    closeRe.lastIndex = cursor;
    const o = openRe.exec(source);
    const c = closeRe.exec(source);
    if (!c) return -1;
    if (o && o.index < c.index) {
      // Self-closing tags do not increase depth.
      if (o[1] !== '/') depth++;
      cursor = o.index + o[0].length;
    } else {
      depth--;
      cursor = c.index + c[0].length;
      if (depth <= 0) return cursor;
    }
  }
  return -1;
}

/**
 * Return the opening-tag end index and whether it is self-closing.
 */
function openTagInfo(
  source: string,
  openIndex: number
): { end: number; selfClosing: boolean } | null {
  const gt = source.indexOf('>', openIndex);
  if (gt < 0) return null;
  const before = source.slice(openIndex, gt);
  return { end: gt + 1, selfClosing: before.trimEnd().endsWith('/') };
}

/** True when the opening `<svg ...>` tag already declares a namespace. */
function hasXmlns(openingTag: string): boolean {
  return /\sxmlns\s*=/iu.test(openingTag);
}

/** Inject the SVG namespace when the generated root omitted it. */
function ensureRootNamespace(svg: string): string {
  const openEnd = svg.indexOf('>');
  if (openEnd < 0) return svg;
  const openingTag = svg.slice(0, openEnd);
  if (hasXmlns(openingTag)) return svg;
  return `${openingTag} xmlns="${SVG_NAMESPACE}"${svg.slice(openEnd)}`;
}

/**
 * Remove framework bindings from start tags so the markup is static SVG.
 *
 * Generated components attach dynamic props to their SVG root (and sometimes
 * children) using framework-specific syntax. Those expressions are meaningless
 * to a rasterizer and would make the comparison fail or render incorrectly, so
 * they are stripped. Static attributes (`viewBox="0 0 24 24"`, `fill="red"`,
 * geometry) are preserved because they are the parts that must match visually.
 *
 * Handles: spread `{...props}`, Vue `:attr` / `v-*`, Angular `[attr]` /
 * `(event)` / `*dir`, Svelte `{prop}` / `attr={expr}`, React/JSX/Solid
 * `attr={expr}`, and Lit `${expr}`.
 */
function stripFrameworkBindings(svg: string): string {
  let out = svg;
  // Spread operators: {...props} / {...$$restProps}
  out = out.replace(/\{\s*\.\.\.[^}]*\}/gu, '');
  // Standalone brace expressions used as attributes: {style} {width}
  out = out.replace(/\s\{[^{}]*\}/gu, '');
  // Vue ( :attr="..." ) / Angular ( [attr]="..." (event)="..." *dir="..." )
  out = out.replace(/\s+[:@][\w.-]+="[^"]*"/gu, '');
  out = out.replace(
    /\s+v-(?:bind|model|on|if|for|show|slot|html|text)(?::[\w.-]+)?="[^"]*"/gu,
    ''
  );
  out = out.replace(/\s+\[[\w.-]+\]="[^"]*"/gu, '');
  out = out.replace(/\s+\([\w.-]+\)="[^"]*"/gu, '');
  out = out.replace(/\s+\*[\w.-]+="[^"]*"/gu, '');
  // JSX/Svelte attribute with a braced expression value: attr={expr}
  out = out.replace(/\s+[\w:-]+=\{[^{}]*\}/gu, '');
  // Lit template interpolation inside attribute values: "...${...}..."
  out = out.replace(/\$\{[^{}]*\}/gu, '');
  return out;
}

/**
 * Heuristically detect a barrel/re-export module (no renderable markup).
 */
export function isBarrelModule(source: string): boolean {
  const stripped = source
    .replace(/\/\*[\s\S]*?\*\//gu, '')
    .replace(/(^|[^:])\/\/[^\n]*/gu, '$1')
    .trim();
  if (stripped.length === 0) return true;
  return !stripped.includes('<svg') && /^export\s/iu.test(stripped);
}

/**
 * Extract a renderable SVG document from a generated component source.
 *
 * @param source Generated component text (TSX/JSX/Vue/Svelte/Angular/Lit/...).
 * @returns An SVG document, or `null` when no renderable `<svg>` root exists
 *          (e.g. barrel modules, vanilla DOM-builder components).
 */
export function extractRenderableSvg(source: string): ExtractedSvg | null {
  if (!source || !source.includes('<svg')) return null;
  if (isBarrelModule(source)) return null;

  const svgOpen = /<svg\b/giu;
  let match: RegExpExecArray | null;
  while ((match = svgOpen.exec(source)) !== null) {
    const openIndex = match.index;
    const info = openTagInfo(source, openIndex);
    if (!info) continue;

    const endIndex = info.selfClosing
      ? info.end
      : findElementEnd(source, openIndex, 'svg');
    if (endIndex < 0) continue;

    const staticSvg = stripFrameworkBindings(source.slice(openIndex, endIndex));
    return { svg: ensureRootNamespace(staticSvg) };
  }
  return null;
}
