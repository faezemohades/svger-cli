/**
 * Shared filesystem and path helpers for build-tool integrations.
 *
 * These are intentionally dependency-free (no glob library) so the published
 * package keeps its tiny runtime dependency surface (`@babel/parser` only).
 * They centralise the containment and matching logic used by the Vite, Webpack,
 * and Rollup integrations so the same security boundary is enforced everywhere.
 */

import path from 'path';
import { promises as fs } from 'fs';
import type { SvgerOptimizationLevel } from '../types/integrations.js';

const SVGER_OPTIMIZATION_LEVELS: readonly SvgerOptimizationLevel[] = [
  'none',
  'basic',
  'balanced',
  'aggressive',
  'maximum',
];

/**
 * The deprecated `svgo` option was historically documented as "SVGO
 * optimization options" but never actually ran the SVGO package. Some callers
 * nevertheless relied on it *turning optimization on*; to remain
 * backward-compatible without pretending to be SVGO, we honour the boolean as a
 * request for SVGer's *internal* optimizer (`true` -> `balanced`, `false` ->
 * `basic`) while always preferring the explicit `svgerOptimizationLevel`.
 *
 * Emits a one-time deprecation warning per process. Object-style `svgo` config
 * (SVGO plugin settings) is not interpreted: SVGO plugin options have no
 * meaning for SVGer's optimizer, so we warn and fall back to the default level.
 */
export function resolveSvgerOptimizationLevel(
  options: {
    svgerOptimizationLevel?: SvgerOptimizationLevel;
    svgo?: boolean | Record<string, unknown>;
  },
  warn: (message: string) => void,
  defaultLevel: SvgerOptimizationLevel = 'basic'
): SvgerOptimizationLevel {
  if (options.svgerOptimizationLevel !== undefined) {
    if (!SVGER_OPTIMIZATION_LEVELS.includes(options.svgerOptimizationLevel)) {
      warn(
        `Unknown svgerOptimizationLevel "${options.svgerOptimizationLevel}"; falling back to "${defaultLevel}".`
      );
      return defaultLevel;
    }
    if (options.svgo !== undefined && !deprecationWarned) {
      deprecationWarned = true;
      warn(
        'The "svgo" option is deprecated and ignored when "svgerOptimizationLevel" is set. Use "svgerOptimizationLevel" (SVGer internal optimizer, not SVGO).'
      );
    }
    return options.svgerOptimizationLevel;
  }

  if (options.svgo === undefined) return defaultLevel;

  if (!deprecationWarned) {
    deprecationWarned = true;
    warn(
      'The "svgo" option is deprecated: it was documented as SVGO but never ran SVGO. It is not SVGO; use "svgerOptimizationLevel" instead. Honouring it as a request for SVGer\'s internal optimizer.'
    );
  }

  // Boolean compatibility: enable SVGer optimization when true.
  if (options.svgo === true) return 'balanced';
  // Object-style SVGO plugin config cannot be translated; keep it inert.
  return defaultLevel;
}

/** Reset the one-time deprecation warning (test-only helper). */
export function resetSvgoDeprecationWarningForTesting(): void {
  deprecationWarned = false;
}

let deprecationWarned = false;

/**
 * Return true when `child` is the same path as, or located inside, `parent`.
 * Both inputs are resolved first, so `.`/`..` and platform separators are
 * normalised. Comparison is case-insensitive on Windows to avoid false
 * "outside" verdicts caused by drive-letter or casing differences.
 */
export function isPathInside(parent: string, child: string): boolean {
  const resolvedParent = path.resolve(parent);
  const resolvedChild = path.resolve(child);
  const relative = path.relative(resolvedParent, resolvedChild);
  if (relative === '') return true;
  if (path.isAbsolute(relative)) return false;
  // A relative path beginning with `..` escapes the parent.
  return !relative.startsWith('..') && !relative.startsWith(`..${path.sep}`);
}

/**
 * Assert that `candidate` resolves inside `root`, throwing a clear error with
 * the given code otherwise. This is the single containment gate used before any
 * filesystem read or write derived from external input.
 */
export function assertInsideRoot(
  root: string,
  candidate: string,
  code: string,
  message: string
): void {
  if (!isPathInside(root, candidate)) {
    const error = new Error(message) as Error & { code?: string };
    error.code = code;
    throw error;
  }
}

/**
 * Minimal glob matcher supporting the subset of syntax the integrations
 * document: `*` (any run of non-separator chars), `**` (any number of path
 * segments), `?` (single non-separator char), and literal text. Patterns are
 * matched against POSIX-normalised relative paths (forward slashes). This is
 * deliberately small; it is not a full glob implementation, but it covers
 * `**\/*.svg`, `node_modules/**`, `ignored/**`, `*.svg`, and adjacency.
 */
export function matchesGlob(
  relativePosixPath: string,
  pattern: string
): boolean {
  const normalizedPattern = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  const target = relativePosixPath.replace(/\\/g, '/');

  // Fast path: exact match.
  if (normalizedPattern === target) return true;

  const regex = globToRegExp(normalizedPattern);
  return regex.test(target);
}

function globToRegExp(pattern: string): RegExp {
  let index = 0;
  let result = '^';
  while (index < pattern.length) {
    const char = pattern[index];
    if (char === '*') {
      const isDoubleStar = pattern[index + 1] === '*';
      if (isDoubleStar) {
        // `**/` matches zero or more leading segments; `**` matches anything.
        if (pattern[index + 2] === '/') {
          result += '(?:.*/)?';
          index += 3;
          continue;
        }
        result += '.*';
        index += 2;
        continue;
      }
      result += '[^/]*';
      index += 1;
      continue;
    }
    if (char === '?') {
      result += '[^/]';
      index += 1;
      continue;
    }
    if ('\\^$+.()|{}[]'.includes(char)) {
      result += `\\${char}`;
    } else {
      result += char;
    }
    index += 1;
  }
  result += '$';
  return new RegExp(result);
}

/**
 * Decide whether a relative path matches any include pattern and no exclude
 * pattern. When `include` is empty/undefined everything is included.
 */
export function isIncluded(
  relativePosixPath: string,
  include: string | string[] | undefined,
  exclude: string | string[] | undefined
): boolean {
  const includePatterns = normalizePatterns(include);
  const excludePatterns = normalizePatterns(exclude);

  const includesSome =
    includePatterns.length === 0 ||
    includePatterns.some(pattern => matchesGlob(relativePosixPath, pattern));
  if (!includesSome) return false;

  const excluded = excludePatterns.some(pattern =>
    matchesGlob(relativePosixPath, pattern)
  );
  return !excluded;
}

function normalizePatterns(value: string | string[] | undefined): string[] {
  if (value === undefined) return [];
  if (Array.isArray(value)) return value.filter(Boolean);
  return value ? [value] : [];
}

/**
 * Recursively collect files under `rootDir`, skipping symbolic links (so a
 * symlink cannot pull in content from outside the source tree) and returning
 * paths as POSIX-normalised strings relative to `rootDir`.
 */
export async function collectFilesRecursive(
  rootDir: string
): Promise<string[]> {
  const results: string[] = [];

  async function walk(currentDir: string): Promise<void> {
    let entries: import('fs').Dirent[];
    try {
      entries = await fs.readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        results.push(
          path.relative(rootDir, fullPath).split(path.sep).join('/')
        );
      }
    }
  }

  await walk(rootDir);
  results.sort();
  return results;
}

/**
 * Determine whether an already-resolved real path stays inside the real
 * source root, guarding against symlink-based escapes for individual files.
 */
export async function isRealPathInside(
  realRoot: string,
  candidate: string
): Promise<boolean> {
  try {
    const realCandidate = await fs.realpath(candidate);
    return isPathInside(realRoot, realCandidate);
  } catch {
    return false;
  }
}
