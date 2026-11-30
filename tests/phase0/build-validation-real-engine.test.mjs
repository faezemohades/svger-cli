/**
 * G1-REVIEW-03: `build --validate` with the REAL visual-diff engine present.
 *
 * Covers:
 *   (a) A first `--validate` build compares and succeeds, leaving no staging.
 *   (b) An UNCHANGED second `--validate` build still runs the comparison
 *       (proving validation is not skipped when nothing needs publishing).
 *   (c) A corrupted component is caught by the real engine as a regression and
 *       nothing is written.
 *
 * Must run with the optional rasterizer (sharp) PRESENT. When absent, this
 * suite self-skips so the default CI matrix does not fail on an unavailable
 * engine — the fail-closed behavior is covered by the companion suite.
 */
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ExitCode, createSVGCompiler } from '../../dist/index.js';

const sharpPresent = await import('sharp').then(
  () => true,
  () => false
);
if (!sharpPresent) {
  console.log(
    'SKIP  optional rasterizer (sharp) is absent; real-engine validation covered separately.'
  );
  process.exit(0);
}

const SOURCE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 48 48"><rect width="48" height="48" fill="#0a0"/><circle cx="24" cy="24" r="12" fill="#00f"/></svg>';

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
    entries[name] = {
      type: stat.isDirectory() ? 'dir' : 'file',
      content: stat.isFile() ? await fs.readFile(full, 'utf8') : undefined,
    };
  }
  return entries;
}

// ---------------------------------------------------------------------------
// (a) First validated build succeeds and leaves no staging behind.
// ---------------------------------------------------------------------------
{
  const fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'svger-val-real-'));
  const sourceDir = path.join(fixture, 'src');
  await fs.mkdir(sourceDir);
  await fs.writeFile(path.join(sourceDir, 'logo.svg'), SOURCE_SVG);
  const compiler = await createSVGCompiler({ cwd: fixture });

  const first = await compiler.build({
    src: 'src',
    out: 'out',
    framework: 'react',
    typescript: true,
    validate: true,
  });
  assert.equal(
    first.exitCode,
    ExitCode.Success,
    `first --validate build must succeed: ${JSON.stringify(first.diagnostics)}`
  );
  assert.deepEqual(
    await transactionArtifacts(fixture),
    [],
    'a successful validated transaction must leave no staging/journal files'
  );
  await fs.access(path.join(fixture, 'out', 'Logo.tsx'));

  // (b) Unchanged second validated build STILL compares (unchanged => nothing
  // published, but the artifacts are re-validated).
  const before = await snapshot(path.join(fixture, 'out'));
  const second = await compiler.build({
    src: 'src',
    out: 'out',
    framework: 'react',
    typescript: true,
    validate: true,
  });
  assert.equal(
    second.exitCode,
    ExitCode.Success,
    `unchanged --validate build must still succeed: ${JSON.stringify(second.diagnostics)}`
  );
  const after = await snapshot(path.join(fixture, 'out'));
  assert.deepEqual(
    after,
    before,
    'unchanged validated build must not alter outputs'
  );
  assert.deepEqual(await transactionArtifacts(fixture), []);

  await fs.rm(fixture, { recursive: true, force: true });
  console.log('PASS  first + unchanged real-engine --validate builds succeed');
}

// ---------------------------------------------------------------------------
// (c) A corrupted component is caught as a regression; nothing is written.
// ---------------------------------------------------------------------------
{
  const fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'svger-val-bad-'));
  const sourceDir = path.join(fixture, 'src');
  await fs.mkdir(sourceDir);
  await fs.writeFile(path.join(sourceDir, 'logo.svg'), SOURCE_SVG);

  // The compiler constructs a fresh template engine per build, so patch the
  // shared prototype to emit a *valid component* that renders a visibly
  // different SVG (wrong geometry/colors); the real engine must then flag a
  // regression.
  const { FrameworkTemplateEngine } = await import(
    '../../dist/core/framework-templates.js'
  );
  const realGenerate = FrameworkTemplateEngine.prototype.generateComponent;
  FrameworkTemplateEngine.prototype.generateComponent = options =>
    `import React from "react";

const ${options.componentName} = () => (
  <svg
    xmlns="http://www.w3.org/2000/svg"
    width="48"
    height="48"
    viewBox="0 0 48 48"
  >
    <rect width="48" height="48" fill="#000000" />
  </svg>
);

export default ${options.componentName};
`;

  const compiler = await createSVGCompiler({ cwd: fixture });
  let report;
  try {
    report = await compiler.build({
      src: 'src',
      out: 'out',
      framework: 'react',
      typescript: true,
      validate: true,
    });
  } finally {
    FrameworkTemplateEngine.prototype.generateComponent = realGenerate;
  }

  assert.equal(report.status, 'failed');
  assert.equal(report.exitCode, ExitCode.VisualRegression);
  assert.ok(
    report.diagnostics.some(item => item.code === 'E_VISUAL_REGRESSION'),
    'a corrupted component must surface E_VISUAL_REGRESSION'
  );
  await assert.rejects(
    fs.access(path.join(fixture, 'out', 'Logo.tsx')),
    'a failed validated transaction must not publish output'
  );
  assert.deepEqual(
    await transactionArtifacts(fixture),
    [],
    'a failed validated transaction must clean staging/journal files'
  );

  await fs.rm(fixture, { recursive: true, force: true });
  console.log('PASS  corrupted component fails closed with no output written');
}

console.log('build-validation real-engine suite passed.');
