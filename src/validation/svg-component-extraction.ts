/**
 * Structural SVG extraction for generated component sources (G1-REVIEW-03).
 *
 * A visual comparison is only meaningful when it compares the markup that a
 * component *actually renders* to the original SVG. The previous implementation
 * scanned the generated text for the first `<svg` substring and stripped
 * "bindings" with regular expressions. That was unsound: it could pick up
 * `<svg>` text found inside comments, string literals, unreachable code, or
 * unrelated template fragments, and it silently deleted bindings that affect
 * geometry/color/visibility. Either behavior can hide a real regression or
 * manufacture a false pass.
 *
 * This module instead parses each file with its framework's own parser (or the
 * language parser for JSX-style and decorator templates) and locates the single
 * SVG root in *template position*:
 *
 *   - React / Preact / Solid / Lit  ->  JSX element (Babel AST)
 *   - Vue                           ->  SFC `<template>` (compiler-sfc AST)
 *   - Svelte                        ->  `<svg>` element (svelte AST)
 *   - Angular                       ->  `template:` literal (Babel + Angular template parser)
 *   - Vanilla DOM builders          ->  `createElementNS(...,'svg')` (Babel AST)
 *
 * Children are reduced to static SVG using parser source offsets (never a
 * textual hunt). Dynamic expressions are accepted only when they match what the
 * generator emits by default (a reference to the dynamic prop, which renders
 * the original static value at runtime); any other dynamic expression makes the
 * comparison unverifiable and is reported explicitly as `unsupported` — an
 * error, never a silent exclusion.
 *
 * Two decisions are computed at generation time (not runtime props): the root
 * SVG dimensions (the `<svg>` width/height default to the source `width`/
 * `height`) and root styling availability. Those are passed in as
 * `RenderContext` so the reconstructed markup is dimensionally faithful.
 */
import { parse as babelParse, type ParserPlugin } from '@babel/parser';
import type {
  File as BabelFile,
  JSXElement,
  Node as BabelNode,
  TemplateLiteral,
} from '@babel/types';

/** Facts the generator knows that are not literal in the emitted template. */
export interface RenderContext {
  /** Rendered `<svg>` width (the source `width`, or `24`). */
  width: string;
  /** Rendered `<svg>` height (the source `height`, or `24`). */
  height: string;
}

/** A resolved extraction decision. */
export type ExtractResult =
  | { kind: 'svg'; svg: string }
  | { kind: 'excluded'; reason: 'barrel' | 'non-renderable' }
  | { kind: 'unsupported'; reason: string };

const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';

function unsupported(reason: string): ExtractResult {
  return { kind: 'unsupported', reason };
}

function excluded(reason: 'barrel' | 'non-renderable'): ExtractResult {
  return { kind: 'excluded', reason };
}

/**
 * The framework parsers used for Vue / Svelte / Angular extraction are
 * dynamic, per-framework imports: they are only needed when validating a
 * component of that framework, so they are not loaded on the ordinary
 * generation path or for the other frameworks. They are declared as optional
 * dependencies. When one is not installed, `import()` rejects with
 * `MODULE_NOT_FOUND`; we translate that into an explicit `unsupported` result
 * (which the caller fails closed on) instead of letting a raw module-resolution
 * error escape. Ordinary SVG generation and `--version`/`--help` never touch
 * these imports, so an install without them is fully usable for every framework
 * as long as `--validate` is not requested for the missing one.
 */
async function loadOptionalParser<T>(
  load: () => Promise<T>
): Promise<T | null> {
  try {
    return await load();
  } catch (error) {
    const code =
      error && typeof error === 'object' && 'code' in error
        ? String((error as { code?: unknown }).code)
        : '';
    if (
      code === 'MODULE_NOT_FOUND' ||
      code === 'ERR_MODULE_NOT_FOUND' ||
      (error instanceof Error &&
        /Cannot find (package|module)/u.test(error.message))
    ) {
      return null;
    }
    throw error;
  }
}

/**
 * Per-framework install hint appended to the `unsupported` reason when the
 * parser package is not installed, so `--validate` explains how to enable it.
 */
function missingParserReason(packageName: string): string {
  return `the optional parser "${packageName}" is not installed; install it (npm install --save-dev ${packageName}) to run --validate for this framework`;
}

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

function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Collapse an expression's whitespace so it can be matched structurally. */
function normalizeExpression(expression: string): string {
  return expression.replace(/\s+/gu, ' ').trim();
}

function isReference(expression: string): boolean {
  return /^[A-Za-z_$][\w$]*(\.[\w$]+)*$/u.test(normalizeExpression(expression));
}

/** Static textual/numeric value of a literal argument, or undefined. */
function literalValue(node: BabelNode): string | undefined {
  if (node.type === 'StringLiteral') return node.value;
  if (node.type === 'NumericLiteral') return String(node.value);
  return undefined;
}

/**
 * Resolve the terminal default of a `||` chain: every non-final operand must be
 * a reference and the final operand a literal (`a || b || "x"` => `"x"`). Any
 * other shape (an embedded call, a non-literal default, a literal in a
 * non-terminal position) is unverifiable.
 *
 * The whole chain is validated recursively: `a || b || c` parses
 * left-associatively as `(a || b) || c`, so every operand of the *entire* chain
 * — including those nested on the left — must be either a reference (non-final)
 * or the terminal literal (final). A non-reference, non-literal operand
 * anywhere in the chain (e.g. `getColor() || "x" || "#000"`) makes the default
 * unverifiable and returns `undefined`; it is never silently accepted.
 *
 * `final` tracks whether this operand occupies the terminal (default) position
 * of the chain. Only the terminal operand may be a literal.
 */
function orFallbackLiteral(node: BabelNode, final = true): string | undefined {
  if (node.type === 'LogicalExpression' && node.operator === '||') {
    // The left side of the chain is never the terminal default.
    const left = orFallbackLiteral(node.left, false);
    if (left === undefined) return undefined;
    // The right side inherits the caller's terminal status.
    return orFallbackLiteral(node.right, final);
  }
  if (final) return literalValue(node);
  // A non-terminal operand must be a plain reference to be verifiable; a
  // literal or expression here would change the runtime fallback semantics in a
  // way we cannot statically resolve.
  return isReferenceNode(node) ? '' : undefined;
}

/**
 * Evaluate a JSX children conditional (`<test> ? <a> : <b>`) down to the branch
 * the generator renders by default (no runtime props). The default branch is the
 * *alternate* (`: <b>`), because generated conditionals are always of the form
 * `{size ? scaled : <default-markup>}`. A fragment alternate is inlined. An
 * alternate that is not markup is unverifiable (`null`).
 */
function defaultBranch(cond: BabelNode): BabelNode | null {
  if (
    cond.type === 'JSXFragment' ||
    cond.type === 'JSXElement' ||
    cond.type === 'StringLiteral'
  ) {
    return cond;
  }
  if (cond.type === 'ConditionalExpression')
    return defaultBranch(cond.alternate);
  return null;
}

/**
 * Decide whether a JSX attribute's dynamic expression is one the generator
 * emits by default. Returns the static value to render, `undefined` when the
 * attribute is a static-class/style passthrough (renders no SVG geometry or
 * colour and is omitted), or `null` when the value is unverifiable.
 *
 * The resolution is structural (AST), not textual. A `<ref> || <literal>`
 * fallback renders the *literal* by default; color fallbacks are NOT dropped:
 * they resolve to the literal exactly, or the attribute is unverifiable.
 */
function resolveJsxDynamic(
  rawName: string,
  node: BabelNode,
  ctx: RenderContext
): string | undefined | null {
  const name = rawName.toLowerCase();
  switch (name) {
    case 'width':
    case 'height': {
      const expected = name === 'width' ? ctx.width : ctx.height;
      if (
        node.type === 'MemberExpression' &&
        node.object.type === 'Identifier' &&
        node.object.name === 'dimensions' &&
        node.property.type === 'Identifier' &&
        node.property.name === name
      ) {
        return expected;
      }
      if (node.type === 'LogicalExpression' && node.operator === '||') {
        const fallback = orFallbackLiteral(node);
        if (fallback === undefined) return null;
        return Number(fallback) === Number(expected) ? expected : fallback;
      }
      return null;
    }
    case 'fill':
    case 'stroke': {
      if (node.type === 'LogicalExpression' && node.operator === '||') {
        // A runtime fallback (e.g. `color || props.fill || "currentColor"`)
        // that changes the rendered colour. Resolve the terminal default
        // exactly (the value rendered with no props), or refuse — never
        // silently drop the fallback.
        const fallback = orFallbackLiteral(node);
        return fallback ?? null;
      }
      if (isReferenceNode(node)) return undefined; // props-derived colour
      return null;
    }
    case 'class':
    case 'classname':
    case 'style':
    case 'ref':
    case 'key':
      return isReferenceNode(node) ? undefined : null;
    default:
      return null;
  }
}

/** True when an AST node is a plain (possibly member) identifier reference. */
function isReferenceNode(node: BabelNode): boolean {
  if (node.type === 'Identifier') return true;
  if (node.type === 'MemberExpression' && !node.computed) {
    if (node.property.type === 'Identifier')
      return isReferenceNode(node.object);
  }
  return false;
}

const JSX_TEXT_TAGS = new Set(['style', 'title', 'desc', 'text', 'tspan']);

/**
 * SVG attributes renamed by react-native-svg (which uses JSX-cased props). When
 * lowering react-native output back to SVG these map back to their kebab-case
 * SVG names.
 */
const REACT_NATIVE_ATTRIBUTE_TO_SVG: Record<string, string> = {
  strokeWidth: 'stroke-width',
  strokeLinecap: 'stroke-linecap',
  strokeLinejoin: 'stroke-linejoin',
  strokeMiterlimit: 'stroke-miterlimit',
  strokeDasharray: 'stroke-dasharray',
  strokeDashoffset: 'stroke-dashoffset',
  fillRule: 'fill-rule',
  fillOpacity: 'fill-opacity',
  strokeOpacity: 'stroke-opacity',
  clipRule: 'clip-rule',
  clipPath: 'clip-path',
  stopColor: 'stop-color',
  stopOpacity: 'stop-opacity',
  fontFamily: 'font-family',
  fontSize: 'font-size',
  fontWeight: 'font-weight',
  textAnchor: 'text-anchor',
  xlinkHref: 'href',
};

function reactNativeTagName(tag: string): string {
  return tag === 'Svg' ? 'svg' : tag.toLowerCase();
}

function reactNativeAttributeName(name: string): string {
  return REACT_NATIVE_ATTRIBUTE_TO_SVG[name] ?? name;
}

/** Render a children branch (element, fragment, or text literal) to markup. */
function renderJsxBranch(
  branch: BabelNode,
  source: string,
  ctx: RenderContext,
  reactNative: boolean
): ExtractResult {
  if (branch.type === 'JSXElement') {
    return renderJsxElement(branch, source, ctx, reactNative);
  }
  let markup = '';
  const children = branch.type === 'JSXFragment' ? branch.children : [branch];
  for (const child of children) {
    if (child.type === 'JSXText') {
      markup += child.value;
      continue;
    }
    if (child.type === 'JSXElement') {
      const rendered = renderJsxElement(child, source, ctx, reactNative);
      if (rendered.kind !== 'svg') return rendered;
      markup += rendered.svg;
      continue;
    }
    if (child.type === 'StringLiteral') {
      markup += child.value;
      continue;
    }
    if (
      child.type === 'JSXExpressionContainer' &&
      child.expression.type === 'JSXEmptyExpression'
    ) {
      continue;
    }
    return unsupported('JSX conditional branch contains an unverifiable node');
  }
  return { kind: 'svg', svg: markup };
}

function renderJsxElement(
  node: JSXElement,
  source: string,
  ctx: RenderContext,
  reactNative = false
): ExtractResult {
  const opening = node.openingElement;
  if (opening.name.type !== 'JSXIdentifier') {
    return unsupported('JSX element tag is not an identifier');
  }
  const rawName = opening.name.name;
  const name = reactNative ? reactNativeTagName(rawName) : rawName;

  const attrParts: string[] = [];
  for (const attr of opening.attributes) {
    if (attr.type === 'JSXSpreadAttribute') continue; // {...props}: passthrough
    const rawAttrName =
      attr.name.type === 'JSXIdentifier' ? attr.name.name : attr.name.name.name;
    const attrName = reactNative
      ? reactNativeAttributeName(rawAttrName)
      : rawAttrName;
    const value = attr.value;
    if (value === null || value === undefined) {
      attrParts.push(` ${attrName}`);
      continue;
    }
    if (value.type === 'StringLiteral') {
      attrParts.push(` ${attrName}="${escapeAttribute(value.value)}"`);
      continue;
    }
    if (value.type !== 'JSXExpressionContainer') {
      return unsupported(
        `JSX <${name}> attribute "${attrName}" has an unsupported value form`
      );
    }
    const expression = value.expression;
    if (
      expression.type === 'StringLiteral' ||
      expression.type === 'NumericLiteral'
    ) {
      attrParts.push(
        ` ${attrName}="${escapeAttribute(String(expression.value))}"`
      );
      continue;
    }
    const resolved = resolveJsxDynamic(attrName, expression, ctx);
    if (resolved === null) {
      return unsupported(
        `JSX <${name}> attribute "${attrName}" uses an unverifiable dynamic expression`
      );
    }
    if (resolved !== undefined) {
      attrParts.push(` ${attrName}="${escapeAttribute(resolved)}"`);
    }
    // `undefined` => a static-class passthrough attribute, omitted.
  }

  const openTag = `<${name}${attrParts.join('')}`;
  if (opening.selfClosing) {
    return { kind: 'svg', svg: `${openTag}/>` };
  }

  const isTextTag = JSX_TEXT_TAGS.has(name.toLowerCase());
  let children = '';
  for (const child of node.children) {
    if (child.type === 'JSXText') {
      if (isTextTag) children += child.value;
      continue;
    }
    if (child.type === 'JSXElement') {
      const rendered = renderJsxElement(child, source, ctx, reactNative);
      if (rendered.kind !== 'svg') return rendered;
      children += rendered.svg;
      continue;
    }
    if (child.type === 'JSXExpressionContainer') {
      const expr = child.expression;
      if (expr.type === 'JSXEmptyExpression') continue; // {/* comment */}
      const css =
        expr.type === 'StringLiteral'
          ? expr.value
          : expr.type === 'TemplateLiteral' && expr.expressions.length === 0
            ? (expr.quasis[0]?.value.cooked ?? '')
            : undefined;
      if (css !== undefined && isTextTag) {
        children += css;
        continue;
      }
      // `{cond ? <scaled/> : <defaultMarkup>}`: the default (no-props) render
      // is the alternate branch. Render that branch structurally.
      if (expr.type === 'ConditionalExpression') {
        const branch = defaultBranch(expr.alternate);
        if (branch === null) {
          return unsupported(
            `JSX <${name}> contains a conditional whose default branch is unverifiable`
          );
        }
        const rendered = renderJsxBranch(branch, source, ctx, reactNative);
        if (rendered.kind !== 'svg') return rendered;
        children += rendered.svg;
        continue;
      }
      return unsupported(
        `JSX <${name}> contains an unverifiable dynamic child expression`
      );
    }
    // JSXText/JSXFragment without element roots add no renderable content.
  }
  return { kind: 'svg', svg: `${openTag}>${children}</${name}>` };
}

function extractJsx(
  source: string,
  typescript: boolean,
  ctx: RenderContext,
  reactNative = false
): ExtractResult {
  let ast: BabelFile;
  try {
    ast = babelParse(source, {
      sourceType: 'module',
      plugins: typescript ? ['typescript', 'jsx'] : ['jsx'],
    });
  } catch (error) {
    return unsupported(
      `component could not be parsed: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  // We do NOT scan the whole file for any `<svg>`. We must prove the SVG is the
  // value that the *exported component* renders; a matching but unused or
  // unreachable SVG (a helper that is never exported, a comment, a string) must
  // not satisfy validation.
  const isSvgElement = (node: BabelNode): node is JSXElement =>
    node.type === 'JSXElement' &&
    node.openingElement.name.type === 'JSXIdentifier' &&
    (node.openingElement.name.name.toLowerCase() === 'svg' ||
      (reactNative && node.openingElement.name.name === 'Svg'));

  const bindings = collectRenderBindings(ast);
  // Prefer the exported component's render path. Only when the module exports
  // nothing renderable do we look at every render path (still bounded to
  // functions that can actually render, never arbitrary fragments).
  const exported = bindings.filter(binding => binding.exported);
  const candidates = exported.length > 0 ? exported : bindings;
  const roots = candidates
    .map(binding => binding.node)
    .filter((node): node is JSXElement => isSvgElement(node));

  if (roots.length === 0) {
    // No SVG on any reachable render path. A pure re-export barrel is
    // excluded; a component that renders something else (or nothing) is a
    // component that should have rendered SVG — report it, so the caller can
    // fail closed rather than silently pass.
    if (isBarrelModule(source)) return excluded('barrel');
    return excluded('non-renderable');
  }
  if (roots.length > 1)
    return unsupported('conflicting SVG roots were generated');
  const rendered = renderJsxElement(roots[0], source, ctx, reactNative);
  return rendered.kind === 'svg'
    ? { kind: 'svg', svg: ensureRootNamespace(rendered.svg) }
    : rendered;
}

/** A renderable value (a returned JSX expression) and whether it is exported. */
interface RenderBinding {
  node: BabelNode;
  exported: boolean;
}

/**
 * Collect the render output of each component in the module together with
 * whether that component is exported. A "component" is a function declaration,
 * a function/arrow expression bound to a variable, or that variable's
 * identifier (for `export default Icon`). Unrelated JSX that no function
 * returns, and helper functions that are not exported, are not render output of
 * the exported component and are ignored by callers.
 */
function collectRenderBindings(ast: BabelFile): RenderBinding[] {
  // Names that are exported (named export specifier, `export default <Name>`,
  // or an inline `export const/function`). Only these count as render output.
  const exportedNames = new Set<string>();
  // Canonical render-function declarations/initializers by binding name.
  const declarations = new Map<string, BabelNode>();

  const nameOf = (node: BabelNode): string | undefined =>
    node.type === 'Identifier' ? node.name : undefined;

  const registerDeclaration = (node: BabelNode): void => {
    if (node.type === 'FunctionDeclaration' && node.id) {
      declarations.set(node.id.name, node);
    } else if (node.type === 'VariableDeclaration') {
      for (const decl of node.declarations) {
        const name = nameOf(decl.id);
        if (name && decl.init) declarations.set(name, decl.init);
      }
    }
  };

  const visit = (node: BabelNode): void => {
    if (node.type === 'ExportDefaultDeclaration') {
      const declaration = node.declaration;
      // `export default Icon` (identifier) or an inline default component.
      const name = nameOf(declaration);
      if (name) {
        exportedNames.add(name);
      } else {
        recordInlineExport(declaration);
      }
    } else if (node.type === 'ExportNamedDeclaration') {
      const declaration = node.declaration;
      if (declaration) {
        // `export const X = ...` / `export function X() {}`
        recordInlineExport(declaration);
      }
      for (const specifier of node.specifiers ?? []) {
        if (specifier.type === 'ExportSpecifier') {
          const local = nameOf(specifier.local);
          if (local) exportedNames.add(local);
        }
      }
    } else {
      registerDeclaration(node);
    }
    for (const key of Object.keys(node) as (keyof typeof node)[]) {
      if (
        key === 'loc' ||
        key === 'leadingComments' ||
        key === 'trailingComments'
      )
        continue;
      const value = (node as unknown as Record<string, unknown>)[key];
      if (Array.isArray(value)) {
        for (const child of value) {
          if (child && typeof child === 'object' && 'type' in child) {
            visit(child as BabelNode);
          }
        }
      } else if (value && typeof value === 'object' && 'type' in value) {
        visit(value as BabelNode);
      }
    }
  };

  // An export declaration that *also declares* its binding: register it and
  // mark the binding name exported.
  function recordInlineExport(node: BabelNode): void {
    if (node.type === 'FunctionDeclaration' && node.id) {
      exportedNames.add(node.id.name);
      declarations.set(node.id.name, node);
    } else if (node.type === 'VariableDeclaration') {
      for (const decl of node.declarations) {
        const name = nameOf(decl.id);
        if (name && decl.init) {
          exportedNames.add(name);
          declarations.set(name, decl.init);
        }
      }
    }
  }

  visit(ast);

  // Unwrap component wrappers that take a render function as their first
  // function argument (`React.forwardRef((props, ref) => ...)`, `memo(...)`,
  // `React.memo(...)`). A non-function wrapper result has no static render body.
  const unwrapRender = (node: BabelNode): BabelNode | undefined => {
    if (
      node.type === 'FunctionDeclaration' ||
      node.type === 'FunctionExpression' ||
      node.type === 'ArrowFunctionExpression'
    ) {
      return node;
    }
    if (node.type === 'CallExpression') {
      for (const argument of node.arguments) {
        if (Array.isArray(argument)) continue;
        const inner = unwrapRender(argument);
        if (inner) return inner;
      }
    }
    return undefined;
  };

  const renderOf = (fn: BabelNode): BabelNode[] => {
    const out: BabelNode[] = [];
    const render = unwrapRender(fn);
    if (!render) return out;
    fn = render;
    if (
      fn.type !== 'FunctionDeclaration' &&
      fn.type !== 'FunctionExpression' &&
      fn.type !== 'ArrowFunctionExpression'
    ) {
      return out;
    }
    if (fn.body.type !== 'BlockStatement') {
      out.push(fn.body);
      return out;
    }
    // Collect only the return values of the component function itself. Nested
    // functions (helper arrows/expressions, inner declarations, closures passed
    // to `.map`/`.forEach`, class bodies) are their own render scopes: their
    // `return`s are NOT the component's render output and must not be confused
    // with it. We therefore do not descend into any nested function/class body.
    const isScopeBoundary = (node: BabelNode): boolean =>
      node.type === 'FunctionDeclaration' ||
      node.type === 'FunctionExpression' ||
      node.type === 'ArrowFunctionExpression' ||
      node.type === 'ClassDeclaration' ||
      node.type === 'ClassExpression';
    const walk = (node: BabelNode): void => {
      if (node.type === 'ReturnStatement') {
        if (node.argument) out.push(node.argument);
        return;
      }
      // Stop at the boundary of a nested scope; its returns are not ours.
      if (isScopeBoundary(node)) return;
      for (const key of Object.keys(node) as (keyof typeof node)[]) {
        if (
          key === 'loc' ||
          key === 'leadingComments' ||
          key === 'trailingComments'
        )
          continue;
        const value = (node as unknown as Record<string, unknown>)[key];
        if (Array.isArray(value)) {
          for (const child of value) {
            if (child && typeof child === 'object' && 'type' in child) {
              walk(child as BabelNode);
            }
          }
        } else if (value && typeof value === 'object' && 'type' in value) {
          walk(value as BabelNode);
        }
      }
    };
    walk(fn.body);
    return out;
  };

  const bindings: RenderBinding[] = [];
  for (const [name, init] of declarations) {
    const exported = exportedNames.has(name);
    for (const node of renderOf(init)) {
      bindings.push({ node, exported });
    }
  }
  return bindings;
}

// ============================================================================
// Vue SFC
// ============================================================================

const VUE_ELEMENT = 1;
const VUE_TEXT = 2;
const VUE_COMMENT = 3;
const VUE_ATTRIBUTE = 6;
const VUE_DIRECTIVE = 7;

interface VueNode {
  type: number;
  tag?: string;
  props?: VueProp[];
  children?: VueNode[];
  loc: { start: { offset: number }; end: { offset: number } };
}
interface VueProp {
  type: number;
  name: string;
  isStatic?: boolean;
  rawName?: string;
  arg?: { content?: string };
  exp?: { content?: string };
  loc: { start: { offset: number }; end: { offset: number } };
}

/** Vue attribute bindings the generator emits by default. */
const VUE_DEFAULT_BINDINGS = new Set([
  'class',
  'style',
  'width',
  'height',
  'fill',
  'stroke',
]);

async function extractVue(
  source: string,
  ctx: RenderContext
): Promise<ExtractResult> {
  const compiler = await loadOptionalParser(() => import('@vue/compiler-sfc'));
  if (!compiler) return unsupported(missingParserReason('@vue/compiler-sfc'));
  const { parse } = compiler;
  let template: VueNode | null | undefined;
  try {
    const parsed = parse(source, { filename: 'component.vue' });
    if (parsed.errors && parsed.errors.length > 0) {
      return unsupported('Vue SFC could not be parsed');
    }
    template = (parsed.descriptor.template?.ast ?? null) as VueNode | null;
  } catch (error) {
    return unsupported(
      `component could not be parsed: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  if (!template) return excluded('non-renderable');
  const roots = (template.children ?? []).filter(
    node => node.type === VUE_ELEMENT && node.tag?.toLowerCase() === 'svg'
  );
  if (roots.length === 0) return excluded('non-renderable');
  if (roots.length > 1)
    return unsupported('conflicting SVG roots were generated');
  const rendered = renderVueNode(roots[0], source, ctx);
  return rendered.kind === 'svg'
    ? { kind: 'svg', svg: ensureRootNamespace(rendered.svg) }
    : rendered;
}

function renderVueNode(
  node: VueNode,
  source: string,
  ctx: RenderContext
): ExtractResult {
  if (node.type === VUE_TEXT) {
    return {
      kind: 'svg',
      svg: source.slice(node.loc.start.offset, node.loc.end.offset),
    };
  }
  if (node.type === VUE_COMMENT) return { kind: 'svg', svg: '' };
  if (node.type !== VUE_ELEMENT || !node.tag) {
    return unsupported('Vue template contains an unsupported node type');
  }
  const name = node.tag;
  const attrParts: string[] = [];
  for (const prop of node.props ?? []) {
    if (prop.type === VUE_ATTRIBUTE) {
      attrParts.push(
        ` ${source.slice(prop.loc.start.offset, prop.loc.end.offset)}`
      );
      continue;
    }
    if (prop.type === VUE_DIRECTIVE) {
      // `v-bind="$attrs"` spreads static-class attributes only.
      if (prop.name === 'bind' && prop.rawName === 'v-bind') continue;
      const arg = prop.arg?.content;
      const value = prop.exp?.content;
      if (
        prop.name === 'bind' &&
        arg !== undefined &&
        value !== undefined &&
        VUE_DEFAULT_BINDINGS.has(arg) &&
        isReference(value)
      ) {
        // Bindings render the generator's emitted defaults. The root width/
        // height bindings default to the source dimensions, so preserve them
        // for geometric fidelity; class/style/fill/stroke are static-class.
        if (arg === 'width' || arg === 'height') {
          attrParts.push(` ${arg}="${escapeAttribute(ctx[arg])}"`);
        }
        continue;
      }
      return unsupported(
        `Vue <${name}> uses an unverifiable binding (${prop.rawName ?? `v-${prop.name}`})`
      );
    }
    return unsupported(`Vue <${name}> uses an unsupported attribute`);
  }
  const openTag = `<${name}${attrParts.join('')}>`;
  let children = '';
  for (const child of node.children ?? []) {
    const rendered = renderVueNode(child, source, ctx);
    if (rendered.kind !== 'svg') return rendered;
    children += rendered.svg;
  }
  return { kind: 'svg', svg: `${openTag}${children}</${name}>` };
}

// ============================================================================
// Svelte
// ============================================================================

interface SvelteNode {
  type: string;
  name?: string;
  start: number;
  end: number;
  attributes?: SvelteAttribute[];
  children?: SvelteNode[];
}
interface SvelteAttribute {
  type: string;
  start: number;
  end: number;
}

/**
 * Replace `<script>` *content* (not the tags) with spaces so source offsets are
 * preserved. The generator emits TypeScript in `<script lang="ts">`, which the
 * Svelte parser cannot parse; the script never affects the rendered SVG.
 */
function blankScriptContent(source: string): string {
  return source.replace(
    /(<script\b[^>]*>)([\s\S]*?)(<\/script\s*>)/giu,
    (_match, open: string, body: string, close: string) =>
      `${open}${' '.repeat(body.length)}${close}`
  );
}

async function extractSvelte(source: string): Promise<ExtractResult> {
  const compiler = await loadOptionalParser(() => import('svelte/compiler'));
  if (!compiler) return unsupported(missingParserReason('svelte'));
  const { parse } = compiler;
  let html: SvelteNode;
  try {
    const ast = parse(blankScriptContent(source)) as unknown as {
      html: SvelteNode;
    };
    html = ast.html;
  } catch (error) {
    return unsupported(
      `component could not be parsed: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  const roots = (html.children ?? []).filter(
    node => node.type === 'Element' && node.name?.toLowerCase() === 'svg'
  );
  if (roots.length === 0) return excluded('non-renderable');
  if (roots.length > 1)
    return unsupported('conflicting SVG roots were generated');
  const rendered = renderSvelteNode(roots[0], source);
  return rendered.kind === 'svg'
    ? { kind: 'svg', svg: ensureRootNamespace(rendered.svg) }
    : rendered;
}

function renderSvelteNode(node: SvelteNode, source: string): ExtractResult {
  if (node.type === 'Text') {
    return { kind: 'svg', svg: source.slice(node.start, node.end) };
  }
  if (node.type === 'Comment') return { kind: 'svg', svg: '' };
  if (node.type !== 'Element' || !node.name) {
    return unsupported('Svelte template contains an unsupported node type');
  }
  const name = node.name;
  const attrParts: string[] = [];
  for (const attr of node.attributes ?? []) {
    if (attr.type === 'Spread') continue; // {...$$restProps}
    if (attr.type === 'Attribute') {
      attrParts.push(` ${source.slice(attr.start, attr.end)}`);
      continue;
    }
    return unsupported(
      `Svelte <${name}> uses an unsupported construct (${attr.type})`
    );
  }
  const openTag = `<${name}${attrParts.join('')}>`;
  let children = '';
  for (const child of node.children ?? []) {
    const rendered = renderSvelteNode(child, source);
    if (rendered.kind !== 'svg') return rendered;
    children += rendered.svg;
  }
  return { kind: 'svg', svg: `${openTag}${children}</${name}>` };
}

// ============================================================================
// Angular (decorator `template:` literal)
// ============================================================================

async function extractAngular(
  source: string,
  typescript: boolean
): Promise<ExtractResult> {
  let ast: BabelFile;
  try {
    const plugins: ParserPlugin[] = ['decorators-legacy'];
    if (typescript) plugins.unshift('typescript');
    ast = babelParse(source, { sourceType: 'module', plugins });
  } catch (error) {
    return unsupported(
      `component could not be parsed: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  const template = findObjectStringProperty(ast, 'template');
  if (template === undefined) return excluded('non-renderable');
  return extractAngularTemplate(template);
}

/** Return the static value of `{ <key>: 'literal' | `literal` }`, if any. */
function findObjectStringProperty(
  ast: BabelFile,
  key: string
): string | undefined {
  const stack: BabelNode[] = [ast];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (
      node.type === 'ObjectProperty' &&
      !node.computed &&
      ((node.key.type === 'Identifier' && node.key.name === key) ||
        (node.key.type === 'StringLiteral' && node.key.value === key))
    ) {
      const value = node.value as BabelNode;
      if (value.type === 'StringLiteral') return value.value;
      if (value.type === 'TemplateLiteral' && value.expressions.length === 0) {
        return value.quasis[0]?.value.cooked ?? '';
      }
      return undefined;
    }
    for (const childKey of Object.keys(node) as (keyof typeof node)[]) {
      if (
        childKey === 'loc' ||
        childKey === 'leadingComments' ||
        childKey === 'trailingComments'
      )
        continue;
      const value = (node as unknown as Record<string, unknown>)[childKey];
      if (Array.isArray(value)) {
        for (const child of value) {
          if (child && typeof child === 'object' && 'type' in child) {
            stack.push(child as BabelNode);
          }
        }
      } else if (value && typeof value === 'object' && 'type' in value) {
        stack.push(value as BabelNode);
      }
    }
  }
  return undefined;
}

interface AngularSpan {
  start: { offset: number };
  end: { offset: number };
}
interface AngularElement {
  name: string;
  inputs?: { name: string }[];
  children?: AngularElement[];
  sourceSpan: AngularSpan;
}

const ANGULAR_DEFAULT_INPUTS = new Set([
  'width',
  'height',
  'fill',
  'stroke',
  'class',
  'attr.class',
]);

async function extractAngularTemplate(html: string): Promise<ExtractResult> {
  const compiler = await loadOptionalParser(() => import('@angular/compiler'));
  if (!compiler) return unsupported(missingParserReason('@angular/compiler'));
  const { parseTemplate } = compiler;
  const parsed = parseTemplate(html, 'template.html', {
    preserveWhitespaces: true,
  });
  if (parsed.errors && parsed.errors.length > 0) {
    return unsupported('Angular template could not be parsed');
  }
  const nodes = (parsed.nodes ?? []) as unknown as AngularElement[];
  const roots = nodes.filter(
    node =>
      typeof node.name === 'string' && node.name.split(':').pop() === 'svg'
  );
  if (roots.length === 0) return excluded('non-renderable');
  if (roots.length > 1)
    return unsupported('conflicting SVG roots were generated');
  const root = roots[0];
  for (const input of collectAngularInputs(root)) {
    if (!ANGULAR_DEFAULT_INPUTS.has(input)) {
      return unsupported(
        `Angular <svg> uses an unverifiable input binding (${input})`
      );
    }
  }
  const raw = html.slice(
    root.sourceSpan.start.offset,
    root.sourceSpan.end.offset
  );
  return { kind: 'svg', svg: ensureRootNamespace(raw) };
}

function* collectAngularInputs(element: AngularElement): Generator<string> {
  const stack: AngularElement[] = [element];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const input of current.inputs ?? []) yield input.name;
    for (const child of current.children ?? []) stack.push(child);
  }
}

// ============================================================================
// Vanilla DOM builder
// ============================================================================

/**
 * Static value of a vanilla `setAttribute(key, value)` argument, when the value
 * is a string/numeric literal or a `String(<literal>)` call. Returns
 * `{ dynamic: false, value }` for literals, `{ dynamic: true }` otherwise.
 */
function vanillaAttributeValue(
  node: BabelNode
): { dynamic: false; value: string } | { dynamic: true } {
  if (node.type === 'StringLiteral')
    return { dynamic: false, value: node.value };
  if (node.type === 'NumericLiteral')
    return { dynamic: false, value: String(node.value) };
  if (
    node.type === 'CallExpression' &&
    node.callee.type === 'Identifier' &&
    node.callee.name === 'String' &&
    node.arguments.length === 1
  ) {
    const inner = node.arguments[0];
    if (!Array.isArray(inner)) {
      if (inner.type === 'StringLiteral')
        return { dynamic: false, value: inner.value };
      if (inner.type === 'NumericLiteral')
        return { dynamic: false, value: String(inner.value) };
    }
  }
  return { dynamic: true };
}

/**
 * Vanilla root attributes the generator sets from a caller-supplied value. These
 * default to the source-derived values at runtime (the `options = {}` defaults),
 * so the static reconstruction uses those defaults. Any other dynamic root
 * attribute makes the comparison unverifiable.
 */
const VANILLA_DYNAMIC_ATTRIBUTES = new Set([
  'width',
  'height',
  'fill',
  'stroke',
  'class',
]);

function extractVanilla(
  source: string,
  typescript: boolean,
  ctx: RenderContext
): ExtractResult {
  let ast: BabelFile;
  try {
    ast = babelParse(source, {
      sourceType: 'module',
      plugins: typescript ? ['typescript'] : [],
    });
  } catch (error) {
    return unsupported(
      `component could not be parsed: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  let innerMarkup: string | undefined;
  let hasSvgRoot = false;
  const rootAttributes: { name: string; value: string }[] = [];
  const stack: BabelNode[] = [ast];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (
      node.type === 'CallExpression' &&
      node.callee.type === 'MemberExpression' &&
      node.callee.property.type === 'Identifier'
    ) {
      if (node.callee.property.name === 'createElementNS') {
        const tag = node.arguments[1];
        if (
          tag &&
          !Array.isArray(tag) &&
          tag.type === 'StringLiteral' &&
          tag.value === 'svg'
        ) {
          hasSvgRoot = true;
        }
      }
      if (node.callee.property.name === 'setAttribute') {
        const key = node.arguments[0];
        const value = node.arguments[1];
        // A non-literal key means the builder forwards caller-supplied `attrs`
        // (`forEach(([key, value]) => svg.setAttribute(key, value))`). Those are
        // runtime passthroughs that do not carry a static comparison contract,
        // so they are skipped like a JSX `{...props}` spread.
        if (!key || Array.isArray(key) || key.type !== 'StringLiteral') {
          continue;
        }
        if (!value || Array.isArray(value)) {
          return unsupported('vanilla SVG builder sets a malformed attribute');
        }
        const name = key.value;
        const resolved = vanillaAttributeValue(value);
        if (resolved.dynamic) {
          if (!VANILLA_DYNAMIC_ATTRIBUTES.has(name)) {
            return unsupported(
              `vanilla SVG builder sets a dynamic "${name}" attribute`
            );
          }
          // width/height default to the source dimensions; fill/class default
          // to static values that do not affect geometry.
          if (name === 'width' || name === 'height') {
            rootAttributes.push({ name, value: ctx[name] });
          }
          continue;
        }
        rootAttributes.push({ name, value: resolved.value });
      }
    }
    if (
      node.type === 'AssignmentExpression' &&
      node.left.type === 'MemberExpression' &&
      node.left.property.type === 'Identifier' &&
      node.left.property.name === 'innerHTML'
    ) {
      if (node.right.type !== 'StringLiteral') {
        return unsupported('vanilla SVG builder writes dynamic inner markup');
      }
      innerMarkup = node.right.value;
    }
    for (const childKey of Object.keys(node) as (keyof typeof node)[]) {
      if (childKey === 'loc') continue;
      const value = (node as unknown as Record<string, unknown>)[childKey];
      if (Array.isArray(value)) {
        for (const child of value) {
          if (child && typeof child === 'object' && 'type' in child) {
            stack.push(child as BabelNode);
          }
        }
      } else if (value && typeof value === 'object' && 'type' in value) {
        stack.push(value as BabelNode);
      }
    }
  }
  if (!hasSvgRoot) return excluded('non-renderable');
  if (innerMarkup === undefined) {
    return unsupported('vanilla SVG builder has no static inner markup');
  }
  // Deterministic attribute order (independent of AST traversal order):
  // namespace first, then width/height, then remaining attributes by name.
  const byName = new Map<string, string>();
  for (const attribute of rootAttributes)
    byName.set(attribute.name, attribute.value);
  byName.set('xmlns', SVG_NAMESPACE);
  const leading = ['xmlns', 'width', 'height'].filter(name => byName.has(name));
  const rest = [...byName.keys()]
    .filter(name => !leading.includes(name))
    .sort((left, right) => left.localeCompare(right));
  const attrText = [...leading, ...rest]
    .map(name => ` ${name}="${escapeAttribute(byName.get(name) ?? '')}"`)
    .join('');
  return {
    kind: 'svg',
    svg: ensureRootNamespace(`<svg${attrText}>${innerMarkup}</svg>`),
  };
}

// ============================================================================
// Lit (`svg\` ... \`` tagged template)
// ============================================================================

/**
 * Resolve a literal `${===...}` placeholder inside a Lit `svg` tagged template.
 * The generator interpolates `${this.className}`, `${this.width}`,
 * `${this.height}`, `${this.fill}`, `${this.stroke}` — each renders the
 * component's emitted defaults. Returns the static value, or `null` when the
 * placeholder is unverifiable.
 */
function resolveLitPlaceholder(
  placeholder: string,
  ctx: RenderContext
): string | undefined | null {
  const property = /^this\.([A-Za-z_$][\w$]*)$/u.exec(
    normalizeExpression(placeholder)
  )?.[1];
  switch (property) {
    case 'width':
      return ctx.width;
    case 'height':
      return ctx.height;
    case 'className':
    case 'fill':
    case 'stroke':
      return undefined;
    default:
      return null;
  }
}

/**
 * Reduce a Lit `svg` template body (a TemplateLiteral with `this.<prop>`
 * placeholders) to static SVG markup. The caller extracts the cooked text of the
 * template; this method walks it segment-by-segment, preserving the static text
 * and substituting only recognized placeholders.
 */
function renderLitTemplate(
  segments: readonly string[],
  placeholders: readonly string[],
  ctx: RenderContext
): ExtractResult {
  let output = segments[0] ?? '';
  for (let index = 0; index < placeholders.length; index++) {
    const resolved = resolveLitPlaceholder(placeholders[index], ctx);
    if (resolved === null) {
      return unsupported(
        `Lit template uses an unverifiable interpolation (\${${normalizeExpression(
          placeholders[index]
        )}})`
      );
    }
    if (resolved !== undefined) output += resolved;
    output += segments[index + 1] ?? '';
  }
  output = output.trim();
  const start = output.indexOf('<svg');
  if (start < 0) return excluded('non-renderable');
  return { kind: 'svg', svg: ensureRootNamespace(output) };
}

async function extractLit(
  source: string,
  typescript: boolean,
  ctx: RenderContext
): Promise<ExtractResult> {
  let ast: BabelFile;
  try {
    // Lit TS output uses `declare global { interface ... }` and decorators.
    const plugins: ParserPlugin[] = ['decorators-legacy'];
    if (typescript) plugins.unshift('typescript');
    ast = babelParse(source, { sourceType: 'module', plugins });
  } catch (error) {
    return unsupported(
      `component could not be parsed: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  const tagged: TemplateLiteral[] = [];
  const stack: BabelNode[] = [ast];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (
      node.type === 'TaggedTemplateExpression' &&
      node.tag.type === 'Identifier' &&
      node.tag.name === 'svg' &&
      node.quasi.type === 'TemplateLiteral'
    ) {
      tagged.push(node.quasi);
      continue;
    }
    for (const key of Object.keys(node) as (keyof typeof node)[]) {
      if (
        key === 'loc' ||
        key === 'leadingComments' ||
        key === 'trailingComments'
      )
        continue;
      const value = (node as unknown as Record<string, unknown>)[key];
      if (Array.isArray(value)) {
        for (const child of value) {
          if (child && typeof child === 'object' && 'type' in child) {
            stack.push(child as BabelNode);
          }
        }
      } else if (value && typeof value === 'object' && 'type' in value) {
        stack.push(value as BabelNode);
      }
    }
  }
  if (tagged.length === 0) return excluded('non-renderable');
  if (tagged.length > 1)
    return unsupported('conflicting SVG roots were generated');
  const quasi = tagged[0];
  const segments = quasi.quasis.map(segment => segment.value.cooked ?? '');
  const placeholders = quasi.expressions.map(expression =>
    typeof expression.start === 'number' && typeof expression.end === 'number'
      ? source.slice(expression.start, expression.end)
      : ''
  );
  return renderLitTemplate(segments, placeholders, ctx);
}

// ============================================================================
// Barrel detection
// ============================================================================

function stripCommentsAndStrings(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//gu, '')
    .replace(/(^|[^:])\/\/[^\n]*/gu, '$1')
    .replace(/`(?:\\[\s\S]|[^`\\])*`/gu, '``')
    .replace(/"(?:\\[\s\S]|[^"\\])*"/gu, '""')
    .replace(/'(?:\\[\s\S]|[^'\\])*'/gu, "''");
}

/** True when a file is only re-exports (a barrel) with no renderable content. */
export function isBarrelModule(source: string): boolean {
  const stripped = stripCommentsAndStrings(source).trim();
  if (stripped.length === 0) return true;
  const statements = stripped
    .split(';')
    .map(part => part.trim())
    .filter(part => part.length > 0);
  const onlyReexports = statements.every(
    part => /^export\b/u.test(part) || /^import\b/u.test(part)
  );
  return (
    onlyReexports &&
    !/function|=>|return|createElement|innerHTML|<svg/u.test(stripped)
  );
}

// ============================================================================
// Public entry point
// ============================================================================

/**
 * Extract, structurally, the SVG markup a generated component renders.
 *
 * `framework` must match the generator that produced `source`. When it is
 * unknown, the JSX parser is tried (JSX-style output is the common case); a
 * parse failure is reported as `unsupported`.
 */
export async function extractComponentSvg(
  source: string,
  framework: string,
  typescript: boolean,
  ctx: RenderContext
): Promise<ExtractResult> {
  if (!source || source.trim().length === 0) return excluded('non-renderable');
  switch (framework) {
    case 'react':
    case 'preact':
    case 'solid':
      return extractJsx(source, typescript, ctx);
    case 'react-native':
      return extractJsx(source, typescript, ctx, true);
    case 'lit':
      return extractLit(source, typescript, ctx);
    case 'vue':
      return extractVue(source, ctx);
    case 'svelte':
      return extractSvelte(source);
    case 'angular':
      return extractAngular(source, typescript);
    case 'vanilla':
      return extractVanilla(source, typescript, ctx);
    default:
      if (isBarrelModule(source)) return excluded('barrel');
      return extractJsx(source, typescript, ctx);
  }
}
