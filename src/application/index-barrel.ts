/**
 * Parser-based, non-destructive barrel index maintenance.
 *
 * A previous implementation reconstructed an existing `index` by scanning it
 * line-by-line with a regular expression. That silently dropped anything it did
 * not recognise (comments, imports, local declarations, multiline exports), and
 * could corrupt a hand-authored barrel. This module instead parses the existing
 * file with `@babel/parser` and rewrites it by operating on *source ranges*:
 *
 *   - The whole file is treated as a module; its top-level statements are
 *     classified.
 *   - Only the statement that already targets the component being (re)generated
 *     is removed. This covers both `export { … } from '<module>'` (named /
 *     default re-export) and `export * from '<module>'` (wildcard re-export).
 *     Every other statement — imports, local declarations, `export { … }`
 *     without `from`, and re-exports from other modules — is preserved
 *     byte-for-byte, including the comments and blank lines in the gaps between
 *     statements and the file's original line endings (LF or CRLF).
 *   - The new component export is appended deterministically, so repeated
 *     generation is idempotent.
 *
 * Non-destructive guarantee: retained regions are never reflowed. Unlike the
 * previous implementation, no global whitespace normalization (collapsing blank
 * runs, trimming trailing spaces) is ever applied to the whole file, because
 * that would silently rewrite the *contents* of multiline template literals,
 * string literals, comments, and CRLF files. Only the exact byte range of a
 * removed statement (plus the single line terminator that trails it) is
 * touched.
 *
 * Safety contract:
 *   - If the existing content cannot be parsed as a module, `planBarrelUpdate`
 *     throws `E_INDEX_UNPARSEABLE` instead of guessing.
 *   - If a removable re-export cannot be removed without also removing
 *     content that must be preserved (e.g. it shares a physical line with other
 *     code, or a trailing same-line comment), `planBarrelUpdate` throws
 *     `E_INDEX_UNSAFE_REWRITE` rather than risk corrupting a hand-authored
 *     barrel. Callers must surface these errors and leave the file untouched.
 *   - Re-exports (`export { … } from`, `export * from`, `export * as ns from`)
 *     whose module specifier escapes the output root are removed, applying the
 *     same policy to named and wildcard forms.
 */

import path from 'path';
import { parse as babelParse, type ParserPlugin } from '@babel/parser';
import type { File, Node, Statement } from '@babel/types';
import { DiagnosticError, ExitCode } from '../contracts/diagnostics.js';

export interface BarrelEntry {
  /**
   * Absolute path (without extension) that the component being generated
   * resolves to. Used to detect and replace an existing entry for it.
   */
  readonly resolvedStem: string;
  /** The full `export … from '<specifier>';` statement to emit. */
  readonly exportStatement: string;
}

export interface PlanBarrelUpdateParams {
  /** Existing file content, or '' when the file does not exist yet. */
  readonly previousContent: string;
  /** Absolute output root; re-exports escaping it are removed. */
  readonly outputRoot: string;
  /** Directory of the index file (specifiers resolve relative to it). */
  readonly indexDir: string;
  /** New entry to add or replace. */
  readonly entry: BarrelEntry;
  /**
   * Full file content to emit when the barrel does not exist yet (or is
   * blank). Callers build this with `createBarrelContent` so the fresh-file
   * banner stays consistent with the rest of svger-cli.
   */
  readonly freshContent: string;
  /** Absolute path of the index file, used only for diagnostics. */
  readonly indexFile?: string;
}

const PARSER_PLUGINS: ParserPlugin[] = ['typescript', 'jsx'];

function unparseable(file: string, error: unknown): DiagnosticError {
  return new DiagnosticError(
    'E_INDEX_UNPARSEABLE',
    `The existing index could not be parsed and will not be modified: ${
      error instanceof Error ? error.message : String(error)
    }`,
    { exitCode: ExitCode.FilesystemFailure, file, cause: error }
  );
}

function parseModule(content: string, file: string): File {
  try {
    return babelParse(content, {
      sourceType: 'module',
      plugins: PARSER_PLUGINS,
      allowReturnOutsideFunction: true,
      errorRecovery: false,
    });
  } catch (error) {
    throw unparseable(file, error);
  }
}

function nodeStart(node: Node): number {
  return node.start ?? 0;
}

function nodeEnd(node: Node): number {
  return node.end ?? 0;
}

/** The module specifier of a re-export statement, if it has one. */
function sourceValue(statement: Statement): string | undefined {
  if (
    statement.type !== 'ExportNamedDeclaration' &&
    statement.type !== 'ExportAllDeclaration'
  ) {
    return undefined;
  }
  const source = statement.source;
  return source && typeof source.value === 'string' ? source.value : undefined;
}

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === '' ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== '..' &&
      !path.isAbsolute(relative))
  );
}

function stemOf(filePath: string): string {
  const extension = path.extname(filePath);
  return extension ? filePath.slice(0, -extension.length) : filePath;
}

/**
 * Decide whether a relative re-export statement should be removed because it is
 * (a) the entry for the component being regenerated or (b) a re-export that
 * escapes the output root. Applies uniformly to named and wildcard re-exports.
 */
function shouldRemoveExport(
  specifier: string,
  indexDir: string,
  outputRoot: string,
  entry: BarrelEntry
): boolean {
  if (!specifier.startsWith('.')) return false;
  const resolved = path.resolve(indexDir, specifier);
  // The same component may be referenced with or without its extension.
  if (
    resolved === entry.resolvedStem ||
    stemOf(resolved) === entry.resolvedStem
  ) {
    return true;
  }
  return !isWithin(outputRoot, resolved);
}

/** Detect the dominant line separator in `content` (defaults to LF). */
function detectLineEnding(content: string): '\n' | '\r\n' {
  const crlf = (content.match(/\r\n/g) ?? []).length;
  const lf = (content.match(/(?<!\r)\n/g) ?? []).length;
  return crlf > lf ? '\r\n' : '\n';
}

interface Range {
  start: number;
  end: number;
}

/**
 * Compute the byte range to delete for a removable statement so that exactly
 * that statement disappears, together with (a) the indentation that precedes it
 * on its own line and (b) the single line terminator that follows it.
 *
 * This is deliberately conservative: if the statement shares its physical line
 * with other code (before or after), or is trailed by a same-line comment, the
 * removal would also delete retained content, so we refuse rather than corrupt.
 *
 * @throws DiagnosticError `E_INDEX_UNSAFE_REWRITE` when removal is ambiguous.
 */
function removableRange(
  content: string,
  statement: Statement,
  file: string
): Range {
  const start = nodeStart(statement);
  const end = nodeEnd(statement);

  // Expand backwards across only spaces/tabs to the start of the line.
  let lineStart = start;
  while (lineStart > 0) {
    const char = content[lineStart - 1];
    if (char === ' ' || char === '\t') {
      lineStart--;
      continue;
    }
    break;
  }
  const atLineStart = lineStart === 0 || content[lineStart - 1] === '\n';

  // Expand forwards across only spaces/tabs and an optional `;`, then a single
  // line terminator (\r\n or \n).
  let after = end;
  while (after < content.length) {
    const char = content[after];
    if (char === ' ' || char === '\t') {
      after++;
      continue;
    }
    break;
  }
  // A statement sharing its line with a trailing comment (or other code after
  // the line terminator) is unsafe to remove wholesale.
  let terminatorEnd = after;
  if (content.startsWith('\r\n', terminatorEnd)) {
    terminatorEnd += 2;
  } else if (content[terminatorEnd] === '\n') {
    terminatorEnd += 1;
  } else if (terminatorEnd < content.length) {
    // Non-whitespace follows the statement on the same line (e.g. a trailing
    // comment or another statement). Removing just the statement would leave
    // dangling content, so treat this as unsafe.
    throw new DiagnosticError(
      'E_INDEX_UNSAFE_REWRITE',
      'An existing export shares its line with other content and cannot be ' +
        'removed without modifying user-authored code; the index was left ' +
        'unchanged.',
      { exitCode: ExitCode.FilesystemFailure, file }
    );
  }

  if (!atLineStart) {
    // The statement does not begin its own line (other code precedes it on the
    // same line). Removing the full range would drop that other code too.
    throw new DiagnosticError(
      'E_INDEX_UNSAFE_REWRITE',
      'An existing export does not start its own line and cannot be removed ' +
        'without modifying user-authored code; the index was left unchanged.',
      { exitCode: ExitCode.FilesystemFailure, file }
    );
  }

  return { start: lineStart, end: terminatorEnd };
}

function mergeRanges(ranges: Range[]): Range[] {
  if (ranges.length === 0) return ranges;
  const sorted = [...ranges].sort((left, right) => left.start - right.start);
  const merged: Range[] = [sorted[0]];
  for (const range of sorted.slice(1)) {
    const last = merged[merged.length - 1];
    if (range.start <= last.end) {
      last.end = Math.max(last.end, range.end);
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}

/**
 * Remove the given byte ranges from `content`, preserving every other byte
 * verbatim (including CRLF, trailing spaces, comments, and template literals).
 */
function removeRanges(content: string, ranges: Range[]): string {
  if (ranges.length === 0) return content;
  const merged = mergeRanges(ranges);
  let output = '';
  let cursor = 0;
  for (const range of merged) {
    output += content.slice(cursor, range.start);
    cursor = range.end;
  }
  output += content.slice(cursor);
  return output;
}

/**
 * Compute the new barrel content for adding/replacing one component entry.
 *
 * @throws DiagnosticError `E_INDEX_UNPARSEABLE` when `previousContent` is not
 *   parseable, or `E_INDEX_UNSAFE_REWRITE` when a removable export cannot be
 *   removed without touching retained content. In both cases the caller must
 *   not write anything.
 */
export function planBarrelUpdate(params: PlanBarrelUpdateParams): string {
  const { previousContent, outputRoot, indexDir, entry, freshContent } = params;
  const file = params.indexFile ?? path.join(indexDir, 'index');

  if (previousContent.trim().length === 0) {
    return freshContent;
  }

  const ast = parseModule(previousContent, file);
  const ranges: Range[] = [];
  for (const statement of ast.program.body) {
    const specifier = sourceValue(statement);
    if (specifier === undefined) continue;
    if (!shouldRemoveExport(specifier, indexDir, outputRoot, entry)) continue;
    ranges.push(removableRange(previousContent, statement, file));
  }

  const preserved = removeRanges(previousContent, ranges);
  if (preserved.trim().length === 0) {
    // Everything that remained was removed; emit just the managed export.
    return `${entry.exportStatement.trim()}\n`;
  }

  // Append the canonical export using the file's existing line separator, so
  // the operation is idempotent and CRLF files stay CRLF. Preserve the exact
  // retained bytes; only ensure a single trailing newline separates the
  // appended statement from the preserved body.
  const eol = detectLineEnding(previousContent);
  const body = preserved.replace(/(?:\r?\n)+$/, '');
  return `${body}${eol}${entry.exportStatement.trim()}${eol}`;
}
