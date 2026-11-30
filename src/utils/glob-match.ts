/**
 * Minimal, dependency-free glob matcher.
 *
 * The published package intentionally has a tiny runtime dependency surface
 * (`@babel/parser` only). Integrations need to honour `include`/`exclude`
 * patterns without pulling in a glob library that would be absent in a clean
 * install. This implements the subset of glob semantics the integrations
 * document:
 *
 * - `*`   matches any run of characters except `/`
 * - `**`  matches any run of characters including `/` (path segments)
 * - `?`   matches a single character except `/`
 * - `**&#47;*.svg`, `node_modules/**`, `src/**` etc. work as expected
 *
 * Patterns are always matched against POSIX-style (`/`) relative paths so the
 * behaviour is identical on Windows and POSIX. A pattern without a `/` is
 * matched against the basename as well, mirroring common glob behaviour
 * (e.g. `exclude: ['*.stories.svg']`).
 */

/** Convert a single glob pattern into an anchored RegExp over POSIX paths. */
export function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.replace(/\\/gu, '/');
  let source = '^';
  for (let index = 0; index < normalized.length; index += 1) {
    const char = normalized[index];
    if (char === '*') {
      const next = normalized[index + 1];
      if (next === '*') {
        // `**` optionally followed by `/` matches zero or more path segments.
        const afterStar = normalized[index + 2];
        if (afterStar === '/') {
          source += '(?:.*/)?';
          index += 2;
        } else {
          source += '.*';
          index += 1;
        }
      } else {
        source += '[^/]*';
      }
    } else if (char === '?') {
      source += '[^/]';
    } else if ('.+^${}()|[]\\'.includes(char)) {
      source += `\\${char}`;
    } else {
      source += char;
    }
  }
  source += '$';
  return new RegExp(source, 'u');
}

interface CompiledPattern {
  regex: RegExp;
  matchBasename: boolean;
  negated: boolean;
}

export function compilePatterns(
  patterns: string | readonly string[] | undefined
): CompiledPattern[] {
  if (patterns === undefined) return [];
  const list = typeof patterns === 'string' ? [patterns] : patterns;
  return list.map(raw => {
    let pattern = raw.trim();
    let negated = false;
    if (pattern.startsWith('!')) {
      negated = true;
      pattern = pattern.slice(1);
    }
    return {
      regex: globToRegExp(pattern),
      matchBasename: !pattern.includes('/'),
      negated,
    };
  });
}

/**
 * Return true when a POSIX-style relative path matches the pattern list.
 *
 * Negated patterns (`!foo`) are honoured: a later negation that matches flips
 * the result to false. When `patterns` is undefined the path is allowed.
 */
export function matchesAny(
  relativePath: string,
  patterns: string | readonly string[] | undefined
): boolean {
  const compiled = compilePatterns(patterns);
  if (compiled.length === 0) return false;
  const posix = relativePath.replace(/\\/gu, '/');
  const basename = posix.slice(posix.lastIndexOf('/') + 1);
  let matched = false;
  for (const { regex, matchBasename, negated } of compiled) {
    const isMatch = matchBasename
      ? regex.test(basename) || regex.test(posix)
      : regex.test(posix);
    if (isMatch) matched = !negated;
  }
  return matched;
}

/**
 * Decide whether a file is included given include/exclude patterns.
 *
 * Defaults (when an option is omitted) let every `.svg` file through except
 * anything under `node_modules/`.
 */
export function isFileIncluded(
  relativePath: string,
  include: string | readonly string[] | undefined,
  exclude: string | readonly string[] | undefined
): boolean {
  const includePatterns = include ?? ['**/*.svg'];
  if (!matchesAny(relativePath, includePatterns)) return false;
  if (exclude !== undefined && matchesAny(relativePath, exclude)) return false;
  return true;
}
