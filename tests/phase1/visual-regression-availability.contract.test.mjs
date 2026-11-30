import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Regression guard for the "Visual Diff Tests" job failing with
// DEPENDENCY_UNAVAILABLE. Two root causes are covered here:
//   1. The optional engine was never installed in the workflow, so both dev
//      suites threw DEPENDENCY_UNAVAILABLE and were miscounted as regressions.
//   2. Even for the default matrix (no engine), the dev suites must fail
//      CLOSED with an explicit SKIP and exit 0, never masquerade as a pass or
//      an 8-test failure.
const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..'
);
const workflow = await fs.readFile(
  path.join(repositoryRoot, '.github/workflows/visual-regression.yml'),
  'utf8'
);
const reporter = path.join(repositoryRoot, 'scripts/report-validation-outcome.mjs');
const unitScript = path.join(repositoryRoot, 'tests/dev/test-visual-diff.js');
const integrationScript = path.join(
  repositoryRoot,
  'tests/dev/test-visual-integration.js'
);

// 1. Workflow must install the engine and gate on an explicit PASS.
assert.match(
  workflow,
  /npm install --no-save --package-lock=false sharp@\^0\.35\.5 pixelmatch pngjs/u,
  'visual-regression must install the optional rasterizer set'
);
assert.match(
  workflow,
  /report-validation-outcome\.mjs "\$RUNNER_TEMP\/visual-unit\.log"/u,
  'unit suite must be gated by the explicit-PASS reporter'
);
assert.match(
  workflow,
  /report-validation-outcome\.mjs "\$RUNNER_TEMP\/visual-integration\.log"/u,
  'integration suite must be gated by the explicit-PASS reporter'
);

// 2. Dev scripts must recognise DEPENDENCY_UNAVAILABLE as an explicit SKIP.
for (const script of [unitScript, integrationScript]) {
  const source = await fs.readFile(script, 'utf8');
  assert.match(source, /SKIP {2}/u, `${path.basename(script)} must print an explicit SKIP`);
  assert.match(
    source,
    /DEPENDENCY_UNAVAILABLE/u,
    `${path.basename(script)} must classify DEPENDENCY_UNAVAILABLE`
  );
  assert.match(
    source,
    /'PASS {2}[^']*suite passed\.'/u,
    `${path.basename(script)} must print an explicit PASS on success`
  );
}

// 3. Reporter must fail closed on SKIP and pass on an explicit PASS.
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'svger-visual-report-'));
async function report(logName, contents) {
  const logPath = path.join(tmp, logName);
  await fs.writeFile(logPath, contents);
  const result = spawnSync(process.execPath, [reporter, logPath, 'visual test'], {
    cwd: repositoryRoot,
    encoding: 'utf8',
  });
  return result.status;
}
assert.equal(
  await report('pass.log', 'PASS  visual-diff suite passed.\n'),
  0,
  'reporter must exit 0 on an explicit PASS + completion marker'
);
assert.equal(
  await report('skip.log', 'SKIP  optional rasterizer unavailable; engine not installed.\n'),
  1,
  'reporter must fail closed on SKIP'
);
assert.equal(
  await report('silent.log', 'all good, nothing reported\n'),
  1,
  'reporter must fail closed when no explicit PASS is present'
);

// 4. Behavioral: when the engine is absent, both dev suites must exit 0 with
//    an explicit SKIP line (never 8 failures). When present, they must print
//    an explicit PASS. Detect which state this environment is in.
const enginePresent = spawnSync(
  process.execPath,
  ['-e', "require.resolve('sharp')"],
  { cwd: repositoryRoot }
).status === 0;
for (const script of [unitScript, integrationScript]) {
  const run = spawnSync(process.execPath, [script], {
    cwd: repositoryRoot,
    encoding: 'utf8',
  });
  assert.equal(run.status, 0, `${path.basename(script)} must exit 0`);
  if (enginePresent) {
    assert.match(run.stdout, /^PASS {2}/mu, `${path.basename(script)} should PASS with engine present`);
  } else {
    assert.match(run.stdout, /^SKIP {2}/mu, `${path.basename(script)} should SKIP with engine absent`);
    assert.doesNotMatch(
      run.stdout,
      /❌ FAILED/u,
      `${path.basename(script)} must report unavailability as SKIP, not as a failure`
    );
  }
}

console.log('Visual regression availability contract passed.');
