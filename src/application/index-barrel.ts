/**
 * Parser-based, non-destructive barrel index maintenance.
 *
 * The previous implementation reconstructed an existing `index` by scanning it
 * line-by-line with a regular expression. That silently dropped anything it did
 * not recognise (comments, imports, local declarations, multiline exports), and
 * could corrupt a hand-authored barrel. This module instead parses the existing
 * file with `@babel/parser` and rewrites it by operating on *source ranges*:
 *
 *   - The whole file is treated as a module; its top-level statements are
 *     classified.
 *   - Only the `export … from '<module>'` statement that already targets the
 *     component being (re)generated is removed. Every other statement —
 *     imports, local declarations, `export *`, `export { … }` without `from`,
 *     and re-exports from other modules — is preserved byte-for-byte, including
 *     the comments that sit in the gaps between statements.
 *   - The new component export is appended deterministically, so repeated
 *     generation is idempotent.
 *
 * Safety contract:
 *   - If the existing content cannot be parsed as a module, `planBarrelUpdate`
 *     throws (E_INDEX_UNPARSEABLE) instead of guessing. Callers must surface
 *     that error and leave the file untouched (no silent overwrite).
 *   - Re-exports whose module specifier escapes the output root are dropped,
 *     matching the previous security posture.
 */

import path from 'path';
import { parse as babelParse, type ParserPlugin } from '@babel/parser';
import type { File, Node, Statement } from '@babel/types';
import { DiagnosticError, ExitCode } from '../contracts/diagnostics.js';

export interface BarrelEntry {
  /** Component name (ordering only; not required for idempotence). */
  readonly componentName: string;
  /** The full `export … from '<specifier>';` statement to emit. */
  readonly exportStatement: string;
  /**
   * Absolute path (without extension) that the export's specifier resolves to.
   * Used to detect and replace an existing entry for the same component.
   */
  readonly resolvedStem: string;
}

export interface PlanBarrelUpdateParams {
  /** Existing file content, or '' when the file does not exist yet. */
  readonly previousContent: string;
  /** Absolute output root; re-exports escaping it are dropped. */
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
}

const PARSER_PLUGINS: ParserPlugin[] = ['typescript', 'jsx'];

function parseModule(content: string, file: string): File {
  try {
    return babelParse(content, {
      sourceType: 'module',
      plugins: PARSER_PLUGINS,
      allowReturnOutsideFunction: true,
      errorRecovery: false,
    });
  } catch (error) {
    throw new DiagnosticError(
      'E_INDEX_UNPARSEABLE',
      `The existing index could not be parsed and will not be modified: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { exitCode: ExitCode.FilesystemFailure, file, cause: error }
    );
  }
}

function nodeStart(node: Node): number {
  return node.start ?? 0;
}

function nodeEnd(node: Node): number {
  return node.end ?? 0;
}

function sourceValue(statement: Statement): string | undefined {
  const source = (statement as { source?: unknown }).source as
    { value?: unknown } | null | undefined;
  return source && typeof source.value === 'string'
    ? (source.value as string)
    : undefined;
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
 * Decide whether an `export … from '<specifier>'` statement should be dropped
 * because it is (a) the entry for the component being regenerated or (b) a
 * re-export that escapes the output root.
 */
function shouldDropExport(
  specifier: string,
  indexDir: string,
  outputRoot: string,
  entry: BarrelEntry
): boolean {
  if (!specifier.startsWith('.')) return false;
  const resolved = path.resolve(indexDir, specifier);
  const targetStem = entry.resolvedStem;
  // The same component may be referenced with or without its extension.
  if (resolved === targetStem || stemOf(resolved) === targetStem) {
    return true;
  }
  return !isWithin(outputRoot, resolved);
}

interface ReassembledRange {
  readonly content: string;
}

/**
 * Walk the top-level statements, preserving every gap (comments/whitespace)
 * except the dropped statement's own text, and replacing that statement with
 * nothing (including the trailing whitespace on its line).
 */
function reassemble(
  previousContent: string,
  file: string,
  outputRoot: string,
  indexDir: string,
  entry: BarrelEntry
): ReassembledRange {
  const ast = parseModule(previousContent, file);
  const body = ast.program.body;

  // Keep a source cursor so gaps between statements are copied verbatim.
  let cursor = 0;
  let output = '';

  for (const statement of body) {
    const start = nodeStart(statement);
    const end = nodeEnd(statement);
    // Gap from the previous statement (or file start) to this one: contains
    // indentation and comments. Copy it verbatim.
    output += previousContent.slice(cursor, start);

    let drop = false;
    if (statement.type === 'ExportNamedDeclaration') {
      const specifier = sourceValue(statement);
      if (specifier !== undefined) {
        drop = shouldDropExport(specifier, indexDir, outputRoot, entry);
      }
    }

    if (drop) {
      // Swallow trailing whitespace that belonged to the dropped statement's
      // line so we do not leave a blank line behind.
      let after = end;
      while (
        after < previousContent.length &&
        /[ \t]/.test(previousContent[after])
      ) {
        after++;
      }
      if (previousContent[after] === '\n') after++;
      cursor = after;
    } else {
      output += previousContent.slice(start, end);
      cursor = end;
    }
  }
  // Remaining tail after the last statement.
  output += previousContent.slice(cursor);

  return { content: output };
}

function collapseBlankRuns(text: string): string {
  // Drop trailing spaces and squash runs of 3+ newlines (which appear when a
  // dropped statement leaves a gap) to a single blank line, then trim the very
  // end. Internal single blank lines are preserved.
  return text
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd();
}

/**
 * Compute the new barrel content for adding/replacing one component entry.
 *
 * @throws DiagnosticError `E_INDEX_UNPARSEABLE` when `previousContent` is not
 *   parseable; the caller must not write anything in that case.
 */
export function planBarrelUpdate(params: PlanBarrelUpdateParams): string {
  const { previousContent, outputRoot, indexDir, entry, freshContent } = params;

  if (previousContent.trim().length === 0) {
    return freshContent;
  }

  const exportStatement = entry.exportStatement.trim();
  const { content } = reassemble(
    previousContent,
    path.join(indexDir, 'index'),
    outputRoot,
    indexDir,
    entry
  );
  const preservedBody = collapseBlankRuns(content);
  if (preservedBody.length === 0) {
    return `${exportStatement}\n`;
  }
  // Append the canonical export after the preserved body, separated by exactly
  // one newline, so repeated generation is idempotent.
  return `${preservedBody}\n${exportStatement}\n`;
}
