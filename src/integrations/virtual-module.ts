/**
 * Virtual-module support shared by the Vite plugin.
 *
 * Why this exists
 * ---------------
 * The SVGer Vite plugin lets users import SVG icons by *virtual specifier*
 * (`import Home from 'virtual:svger/home'`) without ever writing a component
 * to disk. Two constraints make a naive implementation fail in `vite dev`:
 *
 * 1. Vite/rolldown *fully* transform (TS + JSX) only ids that end in `x`
 *    (`.jsx`/`.tsx`). A virtual id without that suffix never has its JSX
 *    transpiled and import-analysis then fails with a cryptic parse error.
 * 2. The conventional `\0` "virtual id" marker that every Rollup plugin
 *    returns makes Vite's internal `createFilter` skip the id entirely
 *    (`if (id.includes('\0')) return false`), so the transform never runs.
 *
 * The robust, dev-runtime-independent answer is to **pre-transpile** the
 * generated component to plain JavaScript *inside* `load`, so nothing
 * downstream needs to understand JSX or TS. We reuse Vite's own JSX compiler
 * (the rolldown OXC transform Vite already ships) to preserve identical
 * behaviour to a real on-disk component, while keeping a zero-runtime-dependency
 * fallback for non-Vite tooling.
 *
 * The directory exposed here intentionally avoids importing anything from
 * `vite` at package load time; the OXC engine is resolved lazily and only when
 * Vite is actually present.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import { parse as parseWithBabel } from '@babel/parser';

/** Frameworks whose generated components are flat, single-file modules. */
export const FLAT_VIRTUAL_FRAMEWORKS = new Set([
  'react',
  'react-native',
  'solid',
  'preact',
  'lit',
  'vanilla',
]);

/** Frameworks whose component model Vite cannot consume as a plain module. */
export const NON_VIRTUAL_FRAMEWORKS = new Set(['vue', 'svelte', 'angular']);

export interface VirtualModuleEmitOptions {
  /** Target framework. Must be one of `FLAT_VIRTUAL_FRAMEWORKS`. */
  framework: string;
  typescript: boolean;
  /** Full generated component source (JSX/TSX), before processing. */
  componentSource: string;
  /** Logical module name used to build throw-away file names for parsing. */
  componentName: string;
}

export interface VirtualModuleOutput {
  /** Plain JavaScript module source (no JSX, no type-only imports). */
  code: string;
  /** How the code was produced (for diagnostics only). */
  engine: 'oxc' | 'babel' | 'none';
}

interface OxcJsxConfig {
  runtime: 'automatic' | 'classic';
  importSource?: string;
  pragma?: string;
  pragmaFrag?: string;
}

type OxcTransformer = (
  code: string,
  id: string,
  options: { jsx: OxcJsxConfig }
) => Promise<{ code: string }>;

/** Cache the resolved Vite transform across calls (and across plugin apps). */
let oxcResolver: Promise<OxcTransformer | null> | undefined;

function getJsxExtension(
  framework: string,
  typescript: boolean
): 'tsx' | 'jsx' {
  return typescript || framework === 'react-native' ? 'tsx' : 'jsx';
}

/**
 * Where a downstream/JSX compiler should treat the module as living. Using an
 * absolute path inside the OS temp dir makes Vite/`vite-tsconfig-paths` resolve
 * `react`/`react/jsx-runtime` from the project root while guaranteeing the
 * non-existent path never shadows a real on-disk file.
 */
function scratchId(componentName: string, extension: string): string {
  const safe = componentName.replace(/[^A-Za-z0-9_.-]/gu, '_') || 'Component';
  return path.join(os.tmpdir(), `svger-virtual-${safe}.${extension}`);
}

/**
 * Remove TypeScript-only `import type { ... } from '...';` statements and
 * `export type { ... };` re-exports. They have no runtime meaning and some
 * downstream tooling mishandles them. Value imports/exports are untouched.
 */
export function stripTypeOnlySyntax(code: string): string {
  return code
    .replace(
      /^[ \t]*import\s+type\s+(?:[^;]*?)\s+from\s+['"][^'"]+['"]\s*;?[ \t]*\r?\n?/gmu,
      ''
    )
    .replace(
      /^[ \t]*export\s+type\s+(?:\{[^}]*\}|\*)\s*(?:from\s+['"][^'"]+['"])?\s*;?[ \t]*\r?\n?/gmu,
      ''
    );
}

/**
 * Babel-based fallback: parse the component and drop type-only imports. This
 * runs only when Vite's OXC engine is unavailable (e.g. Rollup, Jest, a bare
 * Node consumer). It cannot transpile JSX, so callers must still require a
 * JSX-aware build step downstream in that scenario.
 */
function stripTypeImportsWithBabel(
  code: string,
  framework: string,
  typescript: boolean
): string {
  const plugins = ['jsx'];
  if (typescript) plugins.push('typescript');
  try {
    const ast = parseWithBabel(code, {
      sourceType: 'module',
      plugins: plugins as never,
    });
    const removeRanges: Array<[number, number]> = [];
    for (const node of ast.program.body) {
      if (
        node.type === 'ImportDeclaration' &&
        node.importKind === 'type' &&
        typeof node.start === 'number' &&
        typeof node.end === 'number'
      ) {
        removeRanges.push([node.start, node.end]);
      }
    }
    // Delete from the end so earlier offsets stay valid.
    let result = code;
    for (const [start, end] of removeRanges.sort((a, b) => b[0] - a[0])) {
      result = result.slice(0, start) + result.slice(end);
    }
    return result.replace(/^\s*\n/, '').replace(/\n{3,}/g, '\n\n');
  } catch (error) {
    // A parse failure here means the source is not something we can safely
    // rewrite; fall back to the conservative regex strip.
    void error;
    void framework;
    return stripTypeOnlySyntax(code);
  }
}

/**
 * Directory of the current module, resolved without referencing `import.meta`
 * (which CommonJS consumers such as ts-jest reject at parse time). Returns
 * `undefined` when neither `__dirname` nor a safe `import.meta` is available.
 */
function currentModuleDir(): string | undefined {
  if (typeof __dirname === 'string' && __dirname) return __dirname;
  // eslint-disable-next-line no-new-func
  try {
    // Evaluate `import.meta.url` only in a context that supports it.
    const meta = new Function(
      'return typeof import.meta !== "undefined" ? import.meta.url : undefined'
    )();
    if (typeof meta === 'string') return path.dirname(new URL(meta).pathname);
  } catch {
    // import.meta unsupported; give up gracefully.
  }
  return undefined;
}

/**
 * Candidate paths to Vite's package entry, since directory URLs are not valid
 * ESM specifiers and `import('vite')` only works when `vite` resolves from this
 * file's location (it does during `vite dev`, because Vite loads the plugin,
 * but not necessarily from a library's own `load` hook run in tests).
 */
function viteEntryCandidates(): string[] {
  const candidates = ['vite'];
  const roots = [process.cwd()];
  const moduleDir = currentModuleDir();
  if (moduleDir) roots.push(path.resolve(moduleDir, '..', '..'));

  for (const root of roots) {
    const pkgPath = path.join(root, 'node_modules', 'vite', 'package.json');
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
        exports?: Record<string, unknown>;
        module?: string;
        main?: string;
      };
      const exportRoot =
        pkg.exports && typeof pkg.exports === 'object'
          ? (pkg.exports['.'] as
              | string
              | { import?: string; default?: string }
              | undefined)
          : undefined;
      const rel =
        (typeof exportRoot === 'string'
          ? exportRoot
          : exportRoot && typeof exportRoot === 'object'
            ? (exportRoot.import ?? exportRoot.default)
            : undefined) ??
        pkg.module ??
        pkg.main;
      if (rel) {
        candidates.push(
          pathToFileURL(path.join(root, 'node_modules', 'vite', rel)).href
        );
      }
    } catch {
      // No local vite here; skip.
    }
  }
  return candidates;
}

/**
 * Resolve Vite's OXC transformer. `vite` is an optional peer of the plugin, so
 * we probe the module from the *consumer's* resolution chain. Returns `null`
 * (never throws) when Vite or `transformWithOxc` is unavailable.
 */
function resolveOxcTransformer(): Promise<OxcTransformer | null> {
  if (oxcResolver) return oxcResolver;
  oxcResolver = (async () => {
    for (const specifier of viteEntryCandidates()) {
      try {
        const mod = (await import(specifier)) as {
          transformWithOxc?: OxcTransformer;
        };
        if (typeof mod.transformWithOxc === 'function') {
          return mod.transformWithOxc.bind(mod);
        }
      } catch {
        // Try the next candidate.
      }
    }
    return null;
  })();
  return oxcResolver;
}

/** Reset the cached OXC resolver (primarily for tests). */
export function resetVirtualModuleEngineForTesting(): void {
  oxcResolver = undefined;
}

/**
 * Produce a plain-JS, dev-server-ready module for a virtual component.
 *
 * The Transform pipeline:
 *   raw component (TSX/JSX) -> strip type-only imports -> OXC (JSX+TS) -> JS
 *
 * If OXC cannot be reached the component is returned with type-only imports
 * stripped and JSX intact, letting a downstream bundler transform it.
 */
export async function emitVirtualModule(
  options: VirtualModuleEmitOptions
): Promise<VirtualModuleOutput> {
  const { framework, typescript, componentSource, componentName } = options;
  const typeStripped = stripTypeImportsWithBabel(
    componentSource,
    framework,
    typescript
  );
  const extension = getJsxExtension(framework, typescript);
  const id = scratchId(componentName, extension);
  const jsxConfig = jsxCompileConfig(framework);

  // Without a JSX compiler we can only hand back (type-stripped) source.
  if (!jsxConfig) {
    return {
      code: stripTypeOnlySyntax(typeStripped),
      engine: 'none',
    };
  }

  const transformWithOxc = await resolveOxcTransformer();
  if (!transformWithOxc) {
    return {
      code: stripTypeOnlySyntax(typeStripped),
      engine: 'babel',
    };
  }

  try {
    const result = await transformWithOxc(typeStripped, id, {
      jsx: jsxConfig,
    });
    return { code: result.code, engine: 'oxc' };
  } catch {
    // If the OXC pass fails for any reason, degrade gracefully rather than
    // breaking the user's dev server.
    return {
      code: stripTypeOnlySyntax(typeStripped),
      engine: 'babel',
    };
  }
}

/**
 * Map a framework to the JSX compiler settings that match its runtime.
 * Returns `undefined` for frameworks with no JSX/TSX emission path.
 */
function jsxCompileConfig(framework: string): OxcJsxConfig | undefined {
  switch (framework) {
    case 'react':
    case 'lit':
    case 'vanilla':
      return { runtime: 'automatic', importSource: 'react' };
    case 'react-native':
      return { runtime: 'automatic', importSource: 'react' };
    case 'preact':
      return {
        runtime: 'classic',
        pragma: 'h',
        pragmaFrag: 'Fragment',
      };
    case 'solid':
      return {
        runtime: 'classic',
        pragma: 'createComponent',
        pragmaFrag: 'Fragment',
      };
    default:
      return undefined;
  }
}

/** Convenience: true when this framework supports on-disk component writing. */
export function componentFileExtension(
  framework: string,
  typescript: boolean
): string {
  return getJsxExtension(framework, typescript);
}
