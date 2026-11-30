/**
 * Official Vite Plugin for SVGER-CLI
 *
 * Automatically converts SVG files to framework components during Vite builds
 * with real HMR support and (opt-in) virtual module integration.
 *
 * Design goals (see docs/SECURITY-AND-TRUST.md and docs/INTEGRATIONS.md):
 * - Resolve source/output against Vite's resolved project root, not cwd.
 * - Recursively discover SVG inputs and honor `include`/`exclude` globs.
 * - Never write outside the output dir; never follow symlinks out of source.
 * - Validate virtual module identifiers before touching the filesystem.
 * - On change, invalidate the *generated* component + index modules (not just
 *   the original SVG) so the running app actually observes updates.
 * - Remove stale generated components when sources are deleted or renamed.
 *
 * @example
 * ```js
 * // vite.config.js
 * import { svgerVitePlugin } from 'svger-cli/vite';
 *
 * export default {
 *   plugins: [
 *     svgerVitePlugin({
 *       source: './src/icons',
 *       output: './src/components/icons',
 *       framework: 'react',
 *       typescript: true,
 *       hmr: true,
 *       generateIndex: true,
 *     }),
 *   ],
 * };
 * ```
 */

import fs from 'fs';
import path from 'path';
import { svgProcessor } from '../processors/svg-processor.js';
import { configService } from '../services/config.js';
import { runStagedOutputBuild } from '../application/output-transaction.js';
import { readSVGInputFile } from '../security/input-safety.js';
import { SVGContainmentError } from '../security/input-safety.js';
import { logger } from '../core/logger.js';
import type {
  VitePluginOptions,
  ProcessingResult,
} from '../types/integrations.js';
import {
  DEFAULT_MAX_SVG_INPUT_SIZE_BYTES,
  resolveOutputArtifactPath,
} from '../security/input-safety.js';
import { resolveSvgerOptimizationLevel, isPathInside } from './fs-utils.js';
import { isFileIncluded, matchesAny } from '../utils/glob-match.js';
import { emitVirtualModule, componentFileExtension } from './virtual-module.js';
import type { SvgerOptimizationLevel } from '../types/integrations.js';

const PLUGIN_NAME = 'svger-vite-plugin';
const VIRTUAL_MODULE_PREFIX = 'virtual:svger/';
const INDEX_BASENAME = 'index';

/**
 * `vite build` vs `vite dev` differ in how virtual modules should be served:
 *  - dev: the plugin's `load` hook pre-transpiles to plain JS (see
 *    `virtual-module.ts`), so no `.tsx`/`\0` id ever reaches Vite's pipeline.
 *  - build: `resolveId` redirects to the real on-disk component file so the
 *    bundler picks up filesystem watching/invalidation for free.
 */
const VITE_BUILD_COMMAND = 'build';

/**
 * Frameworks whose component model does not map onto a flat
 * `export { default as X } from './X'` index. They get no index and (for
 * --validate/index purposes) an explicit diagnostic instead of silence.
 */
const FRAMEWORKS_WITHOUT_INDEX = new Set(['vue', 'svelte', 'angular']);

interface NormalizedOptions {
  source: string;
  output: string;
  framework: string;
  typescript: boolean;
  config: any;
  include: string[];
  exclude: string[];
  hmr: boolean;
  virtual: boolean;
  exportType: 'default' | 'named';
  generateIndex: boolean;
  maxInputSizeBytes: number;
  unsafeInputPolicy: 'reject' | 'strip';
  /** SVGer internal optimizer level (never SVGO). */
  optimizationLevel: SvgerOptimizationLevel;
}

interface GeneratedArtifact {
  /** Absolute path of the generated component file. */
  outputPath: string;
  /** Component basename (without extension), e.g. `Home`. */
  componentName: string;
  /** POSIX-style directory of the source SVG relative to the source root. */
  sourceRelativeDir: string;
}

/**
 * Apply the plugin's include/exclude globs to a POSIX relative path using the
 * shared, dependency-free matcher in `utils/glob-match` (the single source of
 * truth, so Vite/Webpack/Rollup cannot drift apart).
 */
function matchesIncludeExclude(
  relativePosixPath: string,
  opts: NormalizedOptions
): boolean {
  return isFileIncluded(relativePosixPath, opts.include, opts.exclude);
}

/**
 * Resolve the effective configuration once, merging options over the file
 * config (no cwd dependency here; path resolution happens per-root later).
 */
function buildNormalizedOptions(options: VitePluginOptions): NormalizedOptions {
  const effectiveConfig = configService.resolveEffectiveConfig({
    ...(options.config ?? {}),
    ...(options.framework === undefined
      ? {}
      : { framework: options.framework }),
    ...(options.typescript === undefined
      ? {}
      : { typescript: options.typescript }),
    ...(options.maxInputSizeBytes === undefined
      ? {}
      : { maxInputSizeBytes: options.maxInputSizeBytes }),
    ...(options.unsafeInputPolicy === undefined
      ? {}
      : { unsafeInputPolicy: options.unsafeInputPolicy }),
  });

  const include = options.include ?? ['**/*.svg'];
  const exclude = options.exclude ?? ['node_modules/**'];

  const optimizationLevel = resolveSvgerOptimizationLevel(
    {
      svgerOptimizationLevel: options.svgerOptimizationLevel,
      svgo: options.svgo,
    },
    message => logger.warn(message)
  );

  return {
    source: options.source ?? effectiveConfig.source ?? './src/icons',
    output:
      options.output ?? effectiveConfig.output ?? './src/components/icons',
    framework: effectiveConfig.framework,
    typescript: effectiveConfig.typescript,
    config: effectiveConfig,
    include: Array.isArray(include) ? include : [include],
    exclude: Array.isArray(exclude) ? exclude : [exclude],
    hmr: options.hmr !== undefined ? options.hmr : true,
    virtual: options.virtual !== undefined ? options.virtual : false,
    exportType: options.exportType === 'named' ? 'named' : 'default',
    generateIndex:
      options.generateIndex !== undefined ? options.generateIndex : true,
    maxInputSizeBytes:
      effectiveConfig.maxInputSizeBytes ?? DEFAULT_MAX_SVG_INPUT_SIZE_BYTES,
    unsafeInputPolicy: effectiveConfig.unsafeInputPolicy ?? 'reject',
    optimizationLevel,
  };
}

function resolveFromRoot(root: string, candidate: string): string {
  return path.isAbsolute(candidate)
    ? path.normalize(candidate)
    : path.resolve(root, candidate);
}

/**
 * A resolved runtime context captured in `configResolved`.
 */
interface PluginContext {
  root: string;
  sourceDir: string;
  outputDir: string;
  /** Absolute real path of sourceDir (for symlink containment checks). */
  realSourceDir: string;
}

/**
 * Vite Plugin for SVGER-CLI
 */
export function svgerVitePlugin(options: VitePluginOptions = {}): any {
  const normalized = buildNormalizedOptions(options);

  let ctx: PluginContext | undefined;
  // Filenames (basenames) of generated component files the plugin owns; used to
  // remove stale outputs on delete/rename so the output never drifts.
  const generatedComponentFiles = new Set<string>();
  // Serialize rebuilds so concurrent/rapid FS events do not interleave.
  let buildChain: Promise<unknown> = Promise.resolve();

  function resolveContext(root: string): PluginContext {
    const sourceDir = resolveFromRoot(root, normalized.source);
    const outputDir = resolveFromRoot(root, normalized.output);
    let realSourceDir = sourceDir;
    try {
      realSourceDir = fs.realpathSync(sourceDir);
    } catch {
      // Source may not exist yet; containment checks still use the lexical dir.
      realSourceDir = path.resolve(sourceDir);
    }
    return { root, sourceDir, outputDir, realSourceDir };
  }

  function serial(fn: () => Promise<void>): Promise<void> {
    const run = buildChain.then(fn, fn);
    // Swallow rejection on the chain so a failed rebuild does not poison the
    // queue; the caller still observes the rejection via `run`.
    buildChain = run.catch(() => undefined);
    return run;
  }

  return {
    name: PLUGIN_NAME,
    enforce: 'pre' as const,

    configResolved(config: { root?: string }) {
      ctx = resolveContext(config.root ?? process.cwd());
    },

    // Vite only invokes `handleHotUpdate` for files already in the module graph.
    // Brand-new SVGs (added while `vite dev` runs) are never in that graph, so
    // additions and renames would otherwise be invisible until a restart. We
    // additionally watch the source directory and rebuild on add/unlink (and on
    // change as a fallback), then invalidate the generated modules so the app
    // observes the update.
    configureServer(server: any) {
      if (!normalized.hmr) return undefined;
      const currentCtx =
        ctx ?? resolveContext(server.config?.root ?? process.cwd());
      const watcher = server.watcher;
      if (!watcher) return undefined;

      const onChange = async (
        file: string,
        kind: 'add' | 'unlink' | 'change'
      ) => {
        const abs = path.resolve(file);
        if (!abs.endsWith('.svg')) return;
        if (isInternalArtifact(abs)) return;
        if (!isInside(currentCtx.sourceDir, abs)) return;
        // `change` is already handled by `handleHotUpdate`; only additions and
        // deletions of files outside the module graph need this watcher.
        if (kind === 'change') return;
        logger.info(
          `SVGER: ${kind} detected ${path.basename(abs)}; rebuilding.`
        );
        try {
          await serial(async () => {
            await rebuildAll(currentCtx, normalized, generatedComponentFiles);
          });
        } catch (error) {
          logger.error(
            `SVGER: rebuild after ${kind} failed: ${errorMessage(error)}`
          );
          return;
        }
        invalidateGeneratedModules(server, currentCtx, normalized, [
          ...generatedComponentFiles,
        ]);
      };

      watcher.add?.(currentCtx.sourceDir);
      return () => {
        watcher.on('add', (file: string) => void onChange(file, 'add'));
        watcher.on('unlink', (file: string) => void onChange(file, 'unlink'));
      };
    },

    async buildStart() {
      if (!ctx) ctx = resolveContext(process.cwd());
      await serial(async () => {
        logger.info('SVGER Vite Plugin: Processing SVG files...');
        await rebuildAll(
          ctx as PluginContext,
          normalized,
          generatedComponentFiles
        );
      });
    },

    async handleHotUpdate(hotCtx: any) {
      if (!normalized.hmr) return;
      const currentCtx = ctx ?? resolveContext(process.cwd());
      const server = hotCtx.server;
      const file: string = hotCtx.file;

      // Ignore the plugin's own transaction journals / staging dirs: they are
      // transient artifacts written during every rebuild and would otherwise
      // trigger self-induced hot-update churn.
      if (isInternalArtifact(file)) return [];

      const related = isSourceSvg(file, currentCtx, normalized);
      // Also react to deletions/renames of any SVG inside the source tree.
      const touchesSourceTree =
        isInside(currentCtx.sourceDir, file) && file.endsWith('.svg');

      if (!related && !touchesSourceTree) return undefined;

      logger.info(`SVGER: Hot reloading ${path.basename(file)}`);
      await serial(async () => {
        await rebuildAll(currentCtx, normalized, generatedComponentFiles);
      });

      // Invalidate the modules the app actually consumes: the generated
      // component(s) and the index module — not the raw SVG.
      const invalidated = invalidateGeneratedModules(
        server,
        currentCtx,
        normalized,
        [...generatedComponentFiles, file]
      );

      if (invalidated.length > 0) return invalidated;
      // Explicitly re-return the changed file's modules as a fallback.
      return hotCtx.modules;
    },

    /**
     * Resolve `virtual:svger/<name>`.
     *
     * During `vite build` we redirect to the absolute on-disk component file so
     * the bundler watches/invalidates it like any other source module and the
     * existing index + component files remain the single source of truth.
     * During `vite dev` there is no reliable "on-disk required" contract, so we
     * claim the specifier with a marked resolution that `load` fills in with
     * pre-transpiled JS (see `virtual-module.ts` for the full rationale).
     */
    resolveId(id: string) {
      if (!normalized.virtual) return null;

      // The dev server re-resolves the browser-facing `/@id/<resolved>` URL. If
      // the resolved id is our dev marker, resolve the underlying SVG there and
      // claim the `/@id/` form so the module loader does not fall through to a
      // filesystem read. (Build resolves to real paths and never hits this.)
      const devPrefix = virtualDevPrefix();
      const idemId = stripIdPrefix(id);
      const isDirect = id.startsWith(VIRTUAL_MODULE_PREFIX);
      const isDevMarker = idemId.startsWith(devPrefix);
      const isIdUrl =
        id.startsWith('/@id/') && id.slice(5).startsWith(devPrefix);
      if (!isDirect && !isDevMarker && !isIdUrl) return null;

      const rawName = isDirect
        ? id.slice(VIRTUAL_MODULE_PREFIX.length)
        : idemId.slice(devPrefix.length);

      const currentCtx = ctx ?? resolveContext(process.cwd());
      // Resolve + validate the SVG path now so both modes share one strict
      // boundary (traversal, encoding, containment, symlink escape).
      const svgPath = resolveVirtualModulePath(rawName, currentCtx);

      if (isBuildCommand(this)) {
        // Redirect to the real on-disk component (`.tsx`/`.jsx`), which the
        // bundler watches/invalidates like any source file.
        const componentName = svgProcessor.generateComponentName(
          path.basename(svgPath),
          'pascal'
        );
        const extension = normalizeVirtualExtension(
          componentFileExtension(normalized.framework, normalized.typescript)
        );
        const outputPath = path.join(
          currentCtx.outputDir,
          `${componentName}.${extension}`
        );
        return fs.existsSync(outputPath) ? outputPath : null;
      }

      // Dev: a marked, non-null marker id (never starting with `\0`, which Vite
      // filters out) that `load` recognises and serves transpiled JS for.
      return devPrefix + rawName;
    },

    async load(id: string) {
      if (!normalized.virtual) return null;

      // Build redirects to absolute files; let Vite read them normally. We only
      // intercept the dev marker prefix (in either its bare or `/@id/` form).
      const devPrefix = virtualDevPrefix();
      const idemId = stripIdPrefix(id);
      if (!idemId.startsWith(devPrefix)) return null;

      const currentCtx = ctx ?? resolveContext(process.cwd());
      const rawName = idemId.slice(devPrefix.length);
      const svgPath = resolveVirtualModulePath(rawName, currentCtx);

      let svgContent: string;
      try {
        svgContent = await readSVGInputFile(
          svgPath,
          normalized.maxInputSizeBytes,
          svgPath
        );
      } catch (error) {
        // Preserve security-relevant failures (e.g. E_SVG_INPUT_TOO_LARGE,
        // E_UNSAFE_SVG_CONTENT) with their original code so callers/tests can
        // distinguish them; otherwise fail closed with a stable diagnostic.
        if (error instanceof SVGContainmentError) throw error;
        if (
          error &&
          typeof error === 'object' &&
          typeof (error as { code?: unknown }).code === 'string' &&
          (error as { code: string }).code.startsWith('E_')
        ) {
          throw error;
        }
        throw new SVGContainmentError(
          'E_VIRTUAL_MODULE_UNRESOLVED',
          `virtual:svger could not read module "${rawName}": ${errorMessage(error)}`,
          { moduleId: rawName }
        );
      }

      const componentName = svgProcessor.generateComponentName(
        path.basename(svgPath),
        'pascal'
      );
      const component = await svgProcessor.generateComponent(
        componentName,
        svgContent,
        buildGenerationOptions(normalized)
      );

      // Pre-transpile to plain JS so the dev server never has to understand
      // JSX/TS for a virtual id. See `virtual-module.ts`.
      const emitted = await emitVirtualModule({
        framework: normalized.framework,
        typescript: normalized.typescript,
        componentSource: component,
        componentName,
      });
      return {
        code: applyExportType(emitted.code, componentName, normalized),
        map: null,
      };
    },

    async transform(code: string, id: string) {
      const cleanId = id.split('?')[0];
      if (!cleanId.endsWith('.svg')) return null;
      // NOTE: every `.svg` id handed to this hook is transformed and therefore
      // passes through `generateComponent`, which enforces `unsafeInputPolicy`
      // and size limits. We intentionally do NOT gate on the source directory
      // here: doing so would silently bypass security validation for raw SVG
      // content supplied by other importers (a security regression). Restricting
      // which files are *generated to disk* is handled by `discoverSVGInputs`
      // (include/exclude), not by this hook.

      // `code` may be a Buffer (raw bytes) or a string. Normalise to UTF-8 text.
      // Size limits (`E_SVG_INPUT_TOO_LARGE`) and unsafe-content policy are both
      // enforced inside `generateComponent`, so no separate inline check here
      // (which would otherwise emit a divergent error code).
      const source =
        typeof code === 'string'
          ? code
          : Buffer.from(code as any).toString('utf8');

      const componentName = svgProcessor.generateComponentName(
        path.basename(cleanId),
        'pascal'
      );
      const component = await svgProcessor.generateComponent(
        componentName,
        source,
        buildGenerationOptions(normalized)
      );
      return {
        code: applyExportType(component, componentName, normalized),
        map: null,
      };
    },
  };

  // --------------------------------------------------------------------
  // Inner helpers (closures over `normalized`)
  // --------------------------------------------------------------------

  function buildGenerationOptions(opts: NormalizedOptions): any {
    return {
      framework: opts.framework,
      typescript: opts.typescript,
      frameworkOptions: opts.config.frameworkOptions,
      defaultWidth: opts.config.defaultWidth,
      defaultHeight: opts.config.defaultHeight,
      defaultFill: opts.config.defaultFill,
      styleRules: opts.config.styleRules,
      maxInputSizeBytes: opts.maxInputSizeBytes,
      unsafeInputPolicy: opts.unsafeInputPolicy,
      optimizationLevel: opts.optimizationLevel,
    };
  }

  function applyExportType(
    component: string,
    componentName: string,
    opts: NormalizedOptions
  ): string {
    if (opts.exportType === 'named') {
      return `${component}\nexport { ${componentName} };\n`;
    }
    return component;
  }

  function isInside(rootDir: string, candidate: string): boolean {
    return isPathInside(rootDir, candidate);
  }

  function isSourceSvg(
    file: string,
    currentCtx: PluginContext,
    opts: NormalizedOptions
  ): boolean {
    if (!file.endsWith('.svg')) return false;
    if (!isInside(currentCtx.sourceDir, file)) return false;
    const relative = path
      .relative(currentCtx.sourceDir, path.resolve(file))
      .split(path.sep)
      .join('/');
    return matchesIncludeExclude(relative, opts);
  }

  /**
   * Resolve a virtual module id (`icon-name`, `dir/icon-name`) to an absolute
   * SVG path, rejecting traversal, absolute injection, separators in a way that
   * escapes, encoded traversal, unsupported names, and symlink escapes.
   */
  function resolveVirtualModulePath(
    rawName: string,
    currentCtx: PluginContext
  ): string {
    const reject = (reason: string): never => {
      throw new SVGContainmentError(
        'E_VIRTUAL_MODULE_UNSAFE',
        `virtual:svger rejected module id "${rawName}": ${reason}.`,
        { moduleId: rawName }
      );
    };

    if (!rawName || rawName.length > 512) reject('empty or too long');
    // Decode to catch %2e%2e / %2f traversal, then validate the decoded form.
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawName);
    } catch {
      return reject('malformed percent-encoding');
    }
    if (decoded !== rawName && /%[0-9a-f]{2}/iu.test(rawName)) {
      // Re-decoding changed the string; treat the decoded form as canonical.
      rawName = decoded;
    }
    if (decoded.includes('\0') || decoded.includes('\\')) {
      reject('control characters or backslash separators');
    }
    if (path.isAbsolute(decoded) || /^[a-zA-Z]:/u.test(decoded)) {
      reject('absolute paths are not allowed');
    }
    if (decoded.includes('..')) reject('path traversal is not allowed');
    if (decoded.startsWith('.'))
      reject('hidden or relative paths are not allowed');
    if (!/^[A-Za-z0-9/_.-]+$/u.test(decoded)) reject('unsupported characters');

    const candidate = path.join(currentCtx.sourceDir, `${decoded}.svg`);

    // Lexical containment.
    if (!isInside(currentCtx.sourceDir, candidate)) {
      reject('resolves outside the source directory');
    }
    // Extension must be exactly .svg.
    if (path.extname(candidate) !== '.svg')
      reject('must reference an .svg file');
    // Existence + symlink containment (physical path must stay inside source).
    if (!fs.existsSync(candidate)) {
      reject('no such SVG in the source directory');
    }
    let realCandidate: string;
    try {
      realCandidate = fs.realpathSync(candidate);
    } catch {
      return reject('could not resolve the SVG path');
    }
    if (!isInside(realSourceDirOf(currentCtx), realCandidate)) {
      reject('symlink escapes the source directory');
    }
    return realCandidate;
  }

  function realSourceDirOf(currentCtx: PluginContext): string {
    return currentCtx.realSourceDir;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Collect the modules a running dev server must re-evaluate after a rebuild:
 * the generated component files, the index module, and any extra files (e.g.
 * the changed source SVG). Returns an array suitable for `handleHotUpdate`, or
 * an empty array when no module graph is attached.
 */
function invalidateGeneratedModules(
  server: any,
  currentCtx: PluginContext,
  options: NormalizedOptions,
  extraFileNames: string[]
): any[] {
  const moduleGraph = server?.moduleGraph;
  if (!moduleGraph) return [];
  const invalidated = new Set<any>();

  for (const name of extraFileNames) {
    const isAbsolute = path.isAbsolute(name);
    const filePath = isAbsolute ? name : path.join(currentCtx.outputDir, name);
    const mods = moduleGraph.getModulesByFile(filePath);
    if (mods) for (const mod of mods) invalidated.add(mod);
  }

  const indexFile = path.join(
    currentCtx.outputDir,
    `${INDEX_BASENAME}.${options.typescript ? 'ts' : 'js'}`
  );
  const indexMods = moduleGraph.getModulesByFile(indexFile);
  if (indexMods) for (const mod of indexMods) invalidated.add(mod);

  return Array.from(invalidated);
}

/**
 * Identify transient artifacts the plugin itself writes (transaction journals
 * and staging directories) so they never trigger HMR work. Matches both the
 * journal (`.../.svger-transaction-*.json[.tmp]`) and the temp staging dir
 * (`.svger-build-stage-*`) regardless of which directory they live in.
 */
function isInternalArtifact(file: string): boolean {
  const base = path.basename(file);
  return (
    base.startsWith('.svger-transaction-') ||
    base.startsWith('.svger-build-stage-') ||
    file.includes(`${path.sep}.svger-build-stage-`)
  );
}

/**
 * Marker prefix used for the *dev* virtual resolution of
 * `virtual:svger/<name>`. It must not begin with `\0` (Vite's `createFilter`
 * skips such ids entirely) and must not look like a filesystem path.
 */
const VIRTUAL_DEV_MARKER = 'virtual:svger:module/';

function virtualDevPrefix(): string {
  return VIRTUAL_DEV_MARKER;
}

/**
 * Normalise an id to its "canonical" module id: strip Vite's `/@id/` browser
 * prefix, the `\0`-decoded `__x00__` marker, and any `?query` suffix so the
 * `load`/`resolveId` hooks recognise the same module across all dev URLs.
 */
function stripIdPrefix(id: string): string {
  let value = id.split('?')[0];
  if (value.startsWith('/@id/')) value = value.slice('/@id/'.length);
  if (value.startsWith('/@fs/')) value = value.slice('/@fs/'.length);
  value = value.replace(/^__x00__/u, '\0');
  // Historically the resolved virtual id was `\0virtual:svger/<name>`. Normalise
  // that legacy form to the current dev-marker form so `load` still recognises
  // ids from older callers/tests.
  if (value.startsWith('\0' + VIRTUAL_MODULE_PREFIX)) {
    value =
      VIRTUAL_DEV_MARKER + value.slice(('\0' + VIRTUAL_MODULE_PREFIX).length);
  }
  return value;
}

/**
 * Best-effort detection of `vite build` in both Vite and rolldown-vite. Falls
 * back to matching the build command string when the environment shape differs.
 */
function isBuildCommand(pluginContext: unknown): boolean {
  const env = (
    pluginContext as { environment?: { config?: { command?: string } } }
  )?.environment;
  return env?.config?.command === VITE_BUILD_COMMAND;
}

/**
 * The on-disk component extension matches the framework contract, but `.native`
 * wrappers ('react-native') still emit `.tsx`/`.jsx`; normalise just in case.
 */
function normalizeVirtualExtension(extension: string): string {
  return extension.replace(/^\./u, '');
}

/**
 * Recursively discover `.svg` files under `dir`, honoring include/exclude.
 * Returns POSIX-style paths relative to `dir`, sorted for determinism.
 */
async function discoverSVGInputs(
  sourceDir: string,
  options: NormalizedOptions
): Promise<string[]> {
  const results: string[] = [];
  const walk = async (current: string, relative: string): Promise<void> => {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const relativePosix = relative ? `${relative}/${entry.name}` : entry.name;
      const absolute = path.join(current, entry.name);
      if (entry.isSymbolicLink()) {
        // Follow symlinked files only if they resolve inside the tree; skip
        // symlinked directories to avoid cycles and escapes.
        if (!entry.name.endsWith('.svg')) continue;
        const rel = relativePosix;
        if (!passesFilter(rel, options)) continue;
        results.push(relativePosix);
        continue;
      }
      if (entry.isDirectory()) {
        // Prune excluded directories early (e.g. `node_modules`, `ignored/`).
        // A directory is excluded when an exclude glob matches the directory
        // path itself (as `<dir>` or `<dir>/**`, both of which `matchesAny`
        // resolves against the directory path).
        if (
          options.exclude.length > 0 &&
          matchesAny(relativePosix, options.exclude)
        ) {
          continue;
        }
        await walk(absolute, relativePosix);
      } else if (entry.isFile() && entry.name.endsWith('.svg')) {
        if (passesFilter(relativePosix, options)) results.push(relativePosix);
      }
    }
  };
  await walk(sourceDir, '');
  results.sort();
  return results;
}

function passesFilter(
  relativePosix: string,
  options: NormalizedOptions
): boolean {
  return matchesIncludeExclude(relativePosix, options);
}

/**
 * Full (re)build: stage every component, atomically commit, regenerate the
 * index, then remove stale generated components. Staging is flat (the output
 * dir is a single flat component directory using PascalCase basenames, matching
 * the framework generators).
 */
async function rebuildAll(
  ctx: PluginContext,
  options: NormalizedOptions,
  generatedComponentFiles: Set<string>
): Promise<void> {
  const { sourceDir, outputDir } = ctx;

  if (!fs.existsSync(sourceDir)) {
    logger.warn(`Source directory not found: ${sourceDir}`);
    return;
  }

  const inputs = await discoverSVGInputs(sourceDir, options);
  if (inputs.length === 0) {
    logger.warn('No SVG files found in source directory');
    return;
  }

  // Detect component-name collisions early (two sources -> same basename).
  const nameToSource = new Map<string, string>();
  const collisions: string[] = [];
  for (const relative of inputs) {
    const name = path.basename(relative, '.svg');
    const existing = nameToSource.get(name);
    if (existing) collisions.push(`${existing} <-> ${relative}`);
    nameToSource.set(name, relative);
  }
  if (collisions.length > 0) {
    throw new SVGContainmentError(
      'E_COMPONENT_NAME_COLLISION',
      `Multiple SVG files map to the same component name: ${collisions.join(', ')}`,
      { collisions }
    );
  }

  const artifacts: GeneratedArtifact[] = [];
  const results: ProcessingResult[] = [];

  await runStagedOutputBuild(outputDir, async stageDir => {
    for (const relative of inputs) {
      const svgPath = path.join(sourceDir, relative);
      const result = await processSVGFile(svgPath, stageDir, options);
      results.push(result);
      if (result.success && result.outputPath) {
        artifacts.push({
          outputPath: result.outputPath,
          componentName:
            result.componentName ||
            svgProcessor.generateComponentName(
              path.basename(relative),
              'pascal'
            ),
          sourceRelativeDir: path.posix.dirname(relative),
        });
      }
    }
    const failed = results.find(result => !result.success);
    if (failed) throw failed.error ?? new Error('Vite SVG generation failed.');
    if (options.generateIndex) {
      await writeIndexFile(stageDir, artifacts, options);
    }
  });

  // Track current generated component filenames, then remove stale ones.
  const currentFiles = new Set<string>();
  for (const artifact of artifacts) {
    currentFiles.add(path.basename(artifact.outputPath));
  }
  await removeStaleGeneratedFiles(
    outputDir,
    generatedComponentFiles,
    currentFiles
  );
  generatedComponentFiles.clear();
  for (const name of currentFiles) generatedComponentFiles.add(name);

  const successful = results.filter(r => r.success).length;
  logger.info(`SVGER: Processed ${successful}/${inputs.length} SVG files`);
}

/**
 * Process a single SVG file into `outputDir` (may be a staging dir).
 */
async function processSVGFile(
  svgPath: string,
  outputDir: string,
  options: NormalizedOptions
): Promise<ProcessingResult> {
  try {
    const config = configService.readConfig();
    const mergedConfig = {
      ...config,
      ...options.config,
      framework: options.framework,
      typescript: options.typescript,
    };

    const result = await svgProcessor.processSVGFile(svgPath, outputDir, {
      framework: mergedConfig.framework,
      typescript: mergedConfig.typescript,
      frameworkOptions: mergedConfig.frameworkOptions,
      defaultWidth: mergedConfig.defaultWidth,
      defaultHeight: mergedConfig.defaultHeight,
      defaultFill: mergedConfig.defaultFill,
      styleRules: mergedConfig.styleRules,
      maxInputSizeBytes: options.maxInputSizeBytes,
      unsafeInputPolicy: options.unsafeInputPolicy,
      optimizationLevel: options.optimizationLevel,
    });

    return {
      success: result.success,
      outputPath: result.filePath || undefined,
      componentName: result.componentName,
      error: result.error,
    };
  } catch (error) {
    logger.error(`Failed to process ${path.basename(svgPath)}.`);
    return {
      success: false,
      error: error as Error,
    };
  }
}

/**
 * Write a deterministic `index.{ts,js}` exporting each generated component.
 * Frameworks without a flat index model (vue/svelte/angular) are skipped with
 * an explicit debug diagnostic.
 */
async function writeIndexFile(
  outputDir: string,
  artifacts: GeneratedArtifact[],
  options: NormalizedOptions
): Promise<void> {
  if (FRAMEWORKS_WITHOUT_INDEX.has(options.framework)) {
    logger.debug(
      `SVGER: index generation is not applicable to framework "${options.framework}"; skipping index file.`
    );
    return;
  }
  if (artifacts.length === 0) return;

  const seen = new Set<string>();
  const lines: string[] = [];
  // Deterministic ordering: sort by component name, then source path.
  const sorted = [...artifacts].sort((a, b) =>
    a.componentName === b.componentName
      ? a.sourceRelativeDir.localeCompare(b.sourceRelativeDir)
      : a.componentName.localeCompare(b.componentName)
  );
  for (const artifact of sorted) {
    if (seen.has(artifact.componentName)) continue;
    seen.add(artifact.componentName);
    const specifier = `./${artifact.componentName}`;
    lines.push(
      options.exportType === 'named'
        ? `export { ${artifact.componentName} } from '${specifier}';`
        : `export { default as ${artifact.componentName} } from '${specifier}';`
    );
  }
  const indexExtension = options.typescript ? 'ts' : 'js';
  const indexPath = resolveOutputArtifactPath(
    outputDir,
    `${INDEX_BASENAME}.${indexExtension}`
  );
  await fs.promises.writeFile(indexPath, lines.join('\n') + '\n', 'utf8');
  logger.debug(`Generated index file: ${indexPath}`);
}

/**
 * Remove generated component files that are no longer produced by any source.
 * Only files the plugin previously generated (tracked in `previousFiles`) are
 * ever removed, so user-authored files in the output dir are preserved.
 */
async function removeStaleGeneratedFiles(
  outputDir: string,
  previousFiles: Set<string>,
  currentFiles: Set<string>
): Promise<void> {
  const stale = [...previousFiles].filter(name => !currentFiles.has(name));
  for (const name of stale) {
    const stalePath = path.join(outputDir, name);
    try {
      if (fs.existsSync(stalePath)) {
        fs.rmSync(stalePath, { force: true });
        logger.debug(`SVGER: removed stale component ${name}`);
      }
    } catch (error) {
      logger.warn(
        `SVGER: failed to remove stale component ${name}: ${errorMessage(error)}`
      );
    }
  }
}

// Default export
export default svgerVitePlugin;
