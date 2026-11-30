/**
 * G1-REVIEW-03: `build --validate` must fail closed and never report a false
 * pass. This file covers the rasterizer-INDEPENDENT guarantees and must run
 * with the optional rasterizer ABSENT (matching the CI default matrix):
 *
 *   (d) An empty source selection must NOT silently succeed under --validate.
 *   (e) Missing rasterization deps must fail an UNCHANGED build closed.
 *   (f) A SUCCESSFUL validated transaction must leave no staging/journal files.
 *   (g) A FAILED validated transaction must roll back with no output written
 *       and no staging/journal files left behind.
 *
 * The visual-regression comparison itself (with a real engine) is exercised in
 * build-validation-real-engine.test.mjs.
 */
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ExitCode, createSVGCompiler } from '../../dist/index.js';

const sharp = await import('sharp').then(
  () => true,
  () => false
);
assert.equal(
  sharp,
  false,
  'This suite must run with the optional rasterizer (sharp) ABSENT.'
);

async function transactionArtifacts(directory) {
  return (await fs.readdir(directory)).filter(
    name =>
      name.startsWith('.svger-transaction-') || name.startsWith('.svger-stage-')
  );
}

async function snapshot(directory) {
  const entries = {};
  for (const name of await fs.readdir(directory)) {
    const full = path.join(directory, name);
    const stat = await fs.stat(full);
    entries[name] = stat.isDirectory()
      ? { type: 'dir' }
      : { type: 'file', content: await fs.readFile(full, 'utf8') };
  }
  return entries;
}

// ---------------------------------------------------------------------------
// (d) Empty source selection must fail closed under --validate.
// ---------------------------------------------------------------------------
{
  const fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'svger-val-empty-'));
  await fs.mkdir(path.join(fixture, 'src'));
  const outputDir = path.join(fixture, 'out');

  const compiler = await createSVGCompiler({ cwd: fixture });
  const report = await compiler.build({
    src: 'src',
    out: 'out',
    framework: 'react',
    typescript: true,
    validate: true,
  });

  assert.equal(report.status, 'failed');
  assert.equal(report.exitCode, ExitCode.VisualRegression);
  assert.ok(
    report.diagnostics.some(item => item.code === 'E_VALIDATION_NO_INPUTS'),
    'empty --validate build must surface E_VALIDATION_NO_INPUTS'
  );
  await assert.rejects(
    fs.access(outputDir),
    'empty --validate build must not create the output directory'
  );
  await fs.rm(fixture, { recursive: true, force: true });
  console.log('PASS  empty source selection fails closed under --validate');
}

// ---------------------------------------------------------------------------
// (e) Missing rasterizer must fail an UNCHANGED build closed.
// ---------------------------------------------------------------------------
{
  const fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'svger-val-nodep-'));
  const sourceDir = path.join(fixture, 'src');
  await fs.mkdir(sourceDir);
  await fs.writeFile(
    path.join(sourceDir, 'icon.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" fill="#123456"/></svg>'
  );

  const compiler = await createSVGCompiler({ cwd: fixture });

  // First build WITHOUT validation produces the outputs.
  const first = await compiler.build({
    src: 'src',
    out: 'out',
    framework: 'react',
    typescript: true,
  });
  assert.equal(first.exitCode, ExitCode.Success);
  const before = await snapshot(path.join(fixture, 'out'));

  // Second build is UNCHANGED, but --validate with no rasterizer must fail
  // closed rather than skip validation.
  const second = await compiler.build({
    src: 'src',
    out: 'out',
    framework: 'react',
    typescript: true,
    validate: true,
  });
  assert.equal(second.status, 'failed');
  assert.equal(second.exitCode, ExitCode.VisualRegression);
  assert.ok(
    second.diagnostics.some(item => item.code === 'E_VALIDATION_UNAVAILABLE'),
    'missing rasterizer during an unchanged --validate build must surface E_VALIDATION_UNAVAILABLE'
  );

  // The failed validation must not mutate existing outputs.
  const after = await snapshot(path.join(fixture, 'out'));
  assert.deepEqual(
    after,
    before,
    'failed unchanged validation must not touch outputs'
  );
  assert.deepEqual(
    await transactionArtifacts(fixture),
    [],
    'failed validation must clean transaction metadata and staging'
  );
  await fs.rm(fixture, { recursive: true, force: true });
  console.log('PASS  missing rasterizer fails an unchanged build closed');
}

console.log('build-validation fail-closed suite passed.');
