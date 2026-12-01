/**
 * Semantic-safe attribute/color cleanup stage (ED-SVGER-2026-03 PR-E).
 *
 * Like `safe-path-stage.ts`, this stage NEVER round-trips the SVG through the
 * lossy `svg-tree-parser` / `tree-serializer`. It admits the source through the
 * security boundary, collects an ordered document with exact source spans, and
 * applies *in-place* byte edits to attribute values (and whole attributes) only
 * when the transformation is provably semantics-preserving.
 *
 * Implemented cleanups (all conservative):
 *
 *   1. **Shorten hex colours** in colour-valued presentation attributes
 *      (`#aabbcc` → `#abc`) and lower-case the digits of any remaining hex.
 *      The *rendered* colour is identical, so this is always safe.
 *
 *   2. **Remove redundant default presentation attributes** — but ONLY when
 *      doing so cannot change the computed value. An attribute whose value
 *      equals the SVG initial value can be dropped only if nothing else could
 *      supply a *different* value once it is removed:
 *        • the element carries no `style` and no `class` attribute (no local
 *          cascade override),
 *        • the document contains no `<style>` element at all (no stylesheet
 *          could target it), and
 *        • no *ancestor* element in the tree sets the same presentation
 *          property (otherwise the value would be inherited instead of the
 *          initial value).
 *      This is strict by construction; anything uncertain is left untouched.
 *
 *   3. **Collapse an empty `<g></g>`** (or `<g ...> </g>`) to `<g .../>` when
 *      the group has no children other than insignificant whitespace text.
 *      Pure structural shortening; rendering is identical.
 *
 * Failure policy (identical to the path stage): any admission / parse / rescan
 * problem yields the *original* source unchanged. This stage never throws and
 * never emits a partially cleaned or unsafe document.
 *
 * Wire-only-at-aggressive/maximum: the sealed `balanced`
 * semantic-preservation baseline requires the admitted source to be preserved
 * byte-for-byte at `balanced`, so this stage is not registered there.
 */

import { collectAdmittedSVGDocument } from '../security/input-safety.js';
import { scanSVGSecurityBoundary } from '../security/svg-xml-safety.js';
import type {
  AdmittedSVGAttribute,
  AdmittedSVGDocument,
  AdmittedSVGElement,
} from '../security/input-safety.js';

export interface AttributeCleanupOptions {
  /** Shorten/lower-case hex colours in colour presentation attributes. */
  shortenColors?: boolean;
  /** Remove redundant default-valued presentation attributes (guarded). */
  removeDefaultAttributes?: boolean;
  /** Collapse empty `<g>` elements to self-closing. */
  collapseEmptyGroups?: boolean;
}

export interface AttributeCleanupResult {
  /** The output SVG (equals input when nothing changed). */
  svg: string;
  /** Number of attribute-value rewrites applied. */
  valuesRewritten: number;
  /** Number of whole attributes removed. */
  attributesRemoved: number;
  /** Number of empty groups collapsed. */
  groupsCollapsed: number;
  /** Total bytes saved. */
  bytesSaved: number;
  /** True when the stage produced a byte-different, security-valid document. */
  changed: boolean;
  /** Reason the stage returned the original, when `changed === false`. */
  fallbackReason?: string;
}

interface SpanEdit {
  start: number;
  end: number;
  replacement: string;
}

interface ResolvedOptions {
  shortenColors: boolean;
  removeDefaultAttributes: boolean;
  collapseEmptyGroups: boolean;
}

/** Colour-valued presentation attributes (local names). */
const COLOR_ATTRIBUTES = new Set([
  'fill',
  'stroke',
  'stop-color',
  'flood-color',
  'lighting-color',
  'color',
]);

/**
 * SVG presentation attributes whose CSS *initial* value is known and stable.
 * Only these are candidates for default-attribute removal. We intentionally
 * exclude properties whose initial value is `auto` / context-dependent
 * (e.g. `marker-*`, `paint-order`, `stop-opacity`) to stay conservative.
 */
const INITIAL_VALUES: Record<string, string> = {
  'fill-opacity': '1',
  'stroke-opacity': '1',
  opacity: '1',
  'stroke-linecap': 'butt',
  'stroke-linejoin': 'miter',
  'stroke-miterlimit': '4',
  'stroke-dasharray': 'none',
  'stroke-dashoffset': '0',
  'fill-rule': 'nonzero',
};

/** Set of the presentation property names above (used for ancestor checks). */
const PRESENTATION_PROPERTIES = new Set(Object.keys(INITIAL_VALUES));

const HEX6 = /^#([0-9a-fA-F]{6})$/;
const HEX3 = /^#([0-9a-fA-F]{3})$/;

/**
 * Return the shortest, lower-cased hex rendering of a colour value, or the
 * original value unchanged when no safe shortening applies. Only pure
 * `#rrggbb` / `#rgb` hex tokens are touched; named colours, `rgb()`,
 * `url(...)`, `none`, `currentColor`, and keywords are never altered.
 */
export function shortenHexColor(value: string): string {
  const m6 = HEX6.exec(value);
  if (m6) {
    const hex = m6[1].toLowerCase();
    if (hex[0] === hex[1] && hex[2] === hex[3] && hex[4] === hex[5]) {
      return `#${hex[0]}${hex[2]}${hex[4]}`;
    }
    return `#${hex}`;
  }
  const m3 = HEX3.exec(value);
  if (m3) return `#${m3[1].toLowerCase()}`;
  return value;
}

function localName(attribute: AdmittedSVGAttribute): string {
  return attribute.name.localName;
}

function findAttribute(
  element: AdmittedSVGElement,
  name: string
): AdmittedSVGAttribute | undefined {
  return element.attributes.find(
    a => a.name.namespaceUri === null && a.name.localName === name
  );
}

/** True when the document contains any `<style>` element (conservative). */
function documentHasStyle(root: AdmittedSVGElement): boolean {
  if (root.name.localName.toLowerCase() === 'style') return true;
  for (const child of root.children) {
    if (child.kind === 'element' && documentHasStyle(child)) return true;
  }
  return false;
}

/** Presentation property names set directly on an element (local, no ns). */
function presentationPropsSetOn(element: AdmittedSVGElement): Set<string> {
  const set = new Set<string>();
  for (const attribute of element.attributes) {
    if (
      attribute.name.namespaceUri === null &&
      PRESENTATION_PROPERTIES.has(attribute.name.localName)
    ) {
      set.add(attribute.name.localName);
    }
  }
  return set;
}

/** True when nothing but insignificant whitespace exists between the tags. */
function elementHasOnlyWhitespace(
  element: AdmittedSVGElement,
  source: string
): boolean {
  for (const child of element.children) {
    if (child.kind === 'element') return false;
    const span = child.sourceSpan;
    const text = source.slice(span.start, span.end);
    if (child.kind !== 'text' || !/^\s*$/.test(text)) return false;
  }
  return true;
}

/**
 * Extend an attribute's removal span to swallow the single whitespace run that
 * separates it from the previous token, so removal does not leave a double
 * space. The scanner guarantees at least one whitespace char precedes every
 * non-first attribute.
 */
function removalSpan(
  source: string,
  attribute: AdmittedSVGAttribute
): { start: number; end: number } {
  let start = attribute.sourceSpan.start;
  while (start > 0 && /\s/.test(source[start - 1])) start--;
  return { start, end: attribute.sourceSpan.end };
}

interface WalkContext {
  source: string;
  options: ResolvedOptions;
  edits: SpanEdit[];
  counters: {
    valuesRewritten: number;
    attributesRemoved: number;
    groupsCollapsed: number;
  };
  hasStyle: boolean;
  /** Presentation properties set by any ancestor (local, no ns). */
  inheritedProps: Set<string>;
}

function applyValueRewrite(
  context: WalkContext,
  attribute: AdmittedSVGAttribute,
  nextValue: string
): void {
  const span = attribute.valueSpan;
  if (!span) return;
  const original = context.source.slice(span.start, span.end);
  if (original === nextValue) return;
  if (/[<&]/.test(nextValue)) return; // never introduce characters needing escapes
  context.edits.push({
    start: span.start,
    end: span.end,
    replacement: nextValue,
  });
  context.counters.valuesRewritten++;
}

function applyAttributeRemoval(
  context: WalkContext,
  attribute: AdmittedSVGAttribute
): void {
  const span = removalSpan(context.source, attribute);
  context.edits.push({ start: span.start, end: span.end, replacement: '' });
  context.counters.attributesRemoved++;
}

function considerColorShortening(
  context: WalkContext,
  element: AdmittedSVGElement
): void {
  if (!context.options.shortenColors) return;
  for (const attribute of element.attributes) {
    if (attribute.name.namespaceUri !== null) continue;
    if (!COLOR_ATTRIBUTES.has(localName(attribute))) continue;
    const span = attribute.valueSpan;
    if (!span) continue;
    const raw = context.source.slice(span.start, span.end);
    // Only rewrite when the raw text is exactly the decoded value (no entities).
    if (raw !== attribute.value) continue;
    if (raw.trim() !== raw) continue;
    const shortened = shortenHexColor(raw);
    if (shortened !== raw) applyValueRewrite(context, attribute, shortened);
  }
}

function considerDefaultRemoval(
  context: WalkContext,
  element: AdmittedSVGElement
): void {
  if (!context.options.removeDefaultAttributes) return;
  // A local style or class could override the presentation property, so a
  // removed default might not resolve to its initial value. Skip entirely.
  if (findAttribute(element, 'style') || findAttribute(element, 'class'))
    return;
  // A document-level <style> could target the element via type/id selectors.
  if (context.hasStyle) return;

  for (const attribute of element.attributes) {
    if (attribute.name.namespaceUri !== null) continue;
    const name = localName(attribute);
    const initial = INITIAL_VALUES[name];
    if (initial === undefined) continue;
    if (attribute.value !== initial) continue;
    // If an ancestor sets this property to a non-initial value, removing the
    // local attribute would let the inherited value win → not safe.
    if (context.inheritedProps.has(name)) continue;
    const span = attribute.valueSpan;
    if (!span) continue;
    const raw = context.source.slice(span.start, span.end);
    if (raw !== attribute.value) continue; // entities present → leave untouched
    applyAttributeRemoval(context, attribute);
  }
}

function considerGroupCollapse(
  context: WalkContext,
  element: AdmittedSVGElement
): void {
  if (!context.options.collapseEmptyGroups) return;
  if (element.name.localName.toLowerCase() !== 'g') return;
  if (!element.startTagSpan || !element.endTagSpan) return;
  // Already self-closing: startTagSpan === endTagSpan.
  if (
    element.startTagSpan.start === element.endTagSpan.start &&
    element.startTagSpan.end === element.endTagSpan.end
  ) {
    return;
  }
  if (!elementHasOnlyWhitespace(element, context.source)) return;
  const startTag = context.source.slice(
    element.startTagSpan.start,
    element.startTagSpan.end
  );
  if (/\/\s*>$/.test(startTag)) return; // defensive: already self-closed
  // Rewrite "…>" to "…/>", keeping everything up to the final '>'.
  const lastGt = element.startTagSpan.end - 1;
  if (context.source[lastGt] !== '>') return;
  // Drop the whitespace between the two tags as part of the same edit set:
  // replace ">" (of the start tag) through end of the end tag with "/>".
  const editStart = lastGt;
  const editEnd = element.endTagSpan.end;
  context.edits.push({ start: editStart, end: editEnd, replacement: '/>' });
  context.counters.groupsCollapsed++;
}

function walk(element: AdmittedSVGElement, context: WalkContext): void {
  considerColorShortening(context, element);
  considerDefaultRemoval(context, element);
  considerGroupCollapse(context, element);

  // Compute the set of presentation properties visible to descendants.
  const own = presentationPropsSetOn(element);
  const childInherited =
    own.size === 0
      ? context.inheritedProps
      : new Set([...context.inheritedProps, ...own]);

  for (const child of element.children) {
    if (child.kind === 'element') {
      walk(child, { ...context, inheritedProps: childInherited });
    }
  }
}

const DEFAULT_OPTIONS: ResolvedOptions = {
  shortenColors: true,
  removeDefaultAttributes: true,
  collapseEmptyGroups: true,
};

/**
 * Run the semantic-safe attribute cleanup stage on an admitted SVG document.
 * Returns the possibly-edited SVG plus diagnostics. Never throws.
 */
export function cleanupAttributesInSVG(
  svg: string,
  options: AttributeCleanupOptions = {}
): AttributeCleanupResult {
  const opts: ResolvedOptions = {
    shortenColors: options.shortenColors ?? DEFAULT_OPTIONS.shortenColors,
    removeDefaultAttributes:
      options.removeDefaultAttributes ??
      DEFAULT_OPTIONS.removeDefaultAttributes,
    collapseEmptyGroups:
      options.collapseEmptyGroups ?? DEFAULT_OPTIONS.collapseEmptyGroups,
  };

  let admitted: { source: string; document: AdmittedSVGDocument };
  try {
    admitted = collectAdmittedSVGDocument(svg);
  } catch (error) {
    return {
      svg,
      valuesRewritten: 0,
      attributesRemoved: 0,
      groupsCollapsed: 0,
      bytesSaved: 0,
      changed: false,
      fallbackReason: `not-admitted:${error instanceof Error ? error.name : 'error'}`,
    };
  }

  const context: WalkContext = {
    source: admitted.source,
    options: opts,
    edits: [],
    counters: {
      valuesRewritten: 0,
      attributesRemoved: 0,
      groupsCollapsed: 0,
    },
    hasStyle: documentHasStyle(admitted.document.root),
    inheritedProps: new Set(),
  };

  walk(admitted.document.root, context);

  if (context.edits.length === 0) {
    return {
      svg,
      valuesRewritten: 0,
      attributesRemoved: 0,
      groupsCollapsed: 0,
      bytesSaved: 0,
      changed: false,
    };
  }

  // Apply right-to-left so earlier spans stay valid. Guard against overlapping
  // edits (e.g. an attribute removal inside a collapsed group) — if any overlap,
  // abandon the cleanup and return the original.
  const edits = [...context.edits].sort((a, b) => b.start - a.start);
  let cursor = admitted.source.length;
  for (const edit of edits) {
    if (edit.end > cursor) {
      return {
        svg,
        valuesRewritten: 0,
        attributesRemoved: 0,
        groupsCollapsed: 0,
        bytesSaved: 0,
        changed: false,
        fallbackReason: 'overlapping-edits',
      };
    }
    cursor = edit.start;
  }

  let output = admitted.source;
  for (const edit of edits) {
    output =
      output.slice(0, edit.start) + edit.replacement + output.slice(edit.end);
  }

  // Re-validate: the rewrite must not introduce any security finding.
  try {
    const rescan = scanSVGSecurityBoundary(output);
    if (rescan.findings.length > 0) {
      return {
        svg,
        valuesRewritten: 0,
        attributesRemoved: 0,
        groupsCollapsed: 0,
        bytesSaved: 0,
        changed: false,
        fallbackReason: 'unsafe-after-rewrite',
      };
    }
  } catch (error) {
    return {
      svg,
      valuesRewritten: 0,
      attributesRemoved: 0,
      groupsCollapsed: 0,
      bytesSaved: 0,
      changed: false,
      fallbackReason: `rescan-failed:${error instanceof Error ? error.name : 'error'}`,
    };
  }

  return {
    svg: output,
    valuesRewritten: context.counters.valuesRewritten,
    attributesRemoved: context.counters.attributesRemoved,
    groupsCollapsed: context.counters.groupsCollapsed,
    bytesSaved: Math.max(0, svg.length - output.length),
    changed: output !== svg,
  };
}
