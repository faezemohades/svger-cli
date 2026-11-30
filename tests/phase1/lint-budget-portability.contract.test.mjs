import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..'
);
const scriptPath = path.join(repositoryRoot, 'scripts/check-lint-budget.mjs');
const script = await fs.readFile(scriptPath, 'utf8');
// Inspect executable code only; explanatory comments legitimately mention the
// .bin shim when documenting why it must be avoided.
const scriptCode = script
  .replace(/\/\*[\s\S]*?\*\//gu, '')
  .replace(/(^|[^:])\/\/.*$/gmu, '$1');

// Regression guard for the Windows "Current-smoke" ENOENT failure: the lint
// budget script must not launch ESLint through the node_modules/.bin shim.
// That shim is a POSIX shell script on Unix but a .cmd wrapper on Windows, so
// spawnSync on the bare `.bin/eslint` path fails with ENOENT there.
assert.doesNotMatch(
  scriptCode,
  /['"]\.bin['"]/u,
  'check-lint-budget.mjs must not reference the platform-specific .bin shim'
);
assert.match(
  scriptCode,
  /eslint['"]\s*,\s*['"]bin['"]\s*,\s*['"]eslint\.js['"]/u,
  'check-lint-budget.mjs must invoke ESLint via its portable Node entry'
);
assert.match(
  scriptCode,
  /spawnSync\(\s*process\.execPath/u,
  'check-lint-budget.mjs must spawn the Node executable, not a shell shim'
);
// Regression guard for the Windows "Current-smoke" ENOBUFS failure on Node 26:
// the full-src JSON report can exceed spawnSync's 1 MiB default maxBuffer, which
// Node 26 surfaces as ENOBUFS rather than auto-resizing. The spawn must set an
// explicit maxBuffer with real headroom.
const maxBufferMatch = /maxBuffer\s*:\s*([^,\n}]+)/u.exec(scriptCode);
assert.ok(
  maxBufferMatch,
  'check-lint-budget.mjs must set an explicit spawnSync maxBuffer'
);
assert.doesNotMatch(
  maxBufferMatch[1],
  /^\s*0\s*$/u,
  'check-lint-budget.mjs maxBuffer must not be 0 (unbounded is disallowed)'
);

// Behavioral proof: simulate the Windows failure by hiding the POSIX shim.
// With the shim moved out of the way, the script must still launch ESLint and
// produce a JSON report rather than throwing ENOENT.
const binShim = path.join(repositoryRoot, 'node_modules', '.bin', 'eslint');
let shimMovedTo = null;
try {
  try {
    await fs.rename(binShim, `${binShim}.hidden-${process.pid}`);
    shimMovedTo = `${binShim}.hidden-${process.pid}`;
  } catch (error) {
    // The shim may be absent (e.g. on Windows CI); that is exactly the state
    // we want to exercise, so continue without the rename.
    if (error.code !== 'ENOENT') throw error;
  }

  const result = spawnSync(process.execPath, [scriptPath], {
    cwd: repositoryRoot,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1' },
  });

  // ENOENT from a missing launcher would surface here as a thrown spawn error
  // (exitCode set and stderr carrying ENOENT). Assert we did not hit that.
  assert.notEqual(
    result.error?.code,
    'ENOENT',
    `script failed to locate its launcher: ${result.error?.message ?? ''}`
  );
  assert.doesNotMatch(
    result.stderr ?? '',
    /ENOENT/u,
    'script must locate ESLint without the platform shim'
  );
  // The script emits a JSON budget report on stdout (pass) or stderr (fail),
  // proving ESLint actually executed. Pre-existing lint errors make a
  // non-zero exit expected at this revision; we only require a real report.
  assert.match(
    `${result.stdout}\n${result.stderr}`,
    /Lint budget passed|approvedWarningCeiling|errorCount/u,
    'script did not produce an ESLint budget report'
  );
} finally {
  if (shimMovedTo) {
    await fs.rename(shimMovedTo, binShim);
  }
}

console.log('Lint budget portability contract passed.');
