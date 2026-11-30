import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Regression guard for packaging/integration being masked by unrelated test
// failures.
//
// The original ci.yml gated `build` on `needs: test` and `integration-test` on
// `needs: build`. Whenever any cell of the test matrix failed, `build` was
// skipped, so `integration-test` (the only job that packs the tarball and
// exercises the installed CLI) was skipped too. A packaging regression — for
// example a runtime dependency missing from the packed artifact — then stayed
// invisible: the artifact was never built and never installed.
//
// Packaging must be verifiable independently of the test matrix, and the packed
// artifact must be exercised for real (not `npm install -g` on the runner, and
// not just `--version`).

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..'
);
const ci = await fs.readFile(
  path.join(repositoryRoot, '.github/workflows/ci.yml'),
  'utf8'
);

function jobBlock(name, nextName) {
  const start = ci.indexOf(`\n  ${name}:`);
  assert.ok(start >= 0, `job "${name}" not found`);
  const end = nextName ? ci.indexOf(`\n  ${nextName}:`, start + 1) : -1;
  return ci.slice(start, end > 0 ? end : undefined);
}

const buildJob = jobBlock('build', 'integration-test');
const integrationJob = jobBlock('integration-test', 'security');

// 1. The build job must NOT be gated on the test matrix.
assert.doesNotMatch(
  buildJob,
  /^\s+needs:\s*test\s*$/mu,
  'build must not be gated on `needs: test`; packaging must run even when a test cell fails'
);

// 2. The integration job must still build/pack the artifact, but must not be
//    transitively blocked by the test matrix. Either it has no `needs`, or it
//    depends only on `build` (which is itself test-independent).
const needsMatch = /^\s+needs:\s*(.+)$/mu.exec(integrationJob);
if (needsMatch) {
  const needs = needsMatch[1].trim();
  assert.ok(
    !/\btest\b/u.test(needs),
    `integration-test must not depend on the test matrix (needs: ${needs})`
  );
  assert.match(
    needs,
    /(^|[^A-Za-z-])build([^A-Za-z-]|$)/u,
    `integration-test may only need build, got: ${needs}`
  );
}

// 3. The artifact must be packed and installed for real in a clean project,
//    then exercised end to end (a real generation, not just --version).
assert.match(
  integrationJob,
  /npm pack/u,
  'integration job must pack the artifact with `npm pack`'
);
assert.match(
  integrationJob,
  /npm install ["']?\.\/\$tarball/u,
  'integration job must install the packed tarball into a clean project'
);
assert.match(
  integrationJob,
  /svger-cli --version/u,
  'integration job must run the packed CLI (--version)'
);
assert.match(
  integrationJob,
  /svger-cli build/u,
  'integration job must exercise a real generation from the packed CLI'
);
// The old `npm install -g` form hid missing runtime deps behind the runner's
// global tree; it must be gone.
assert.doesNotMatch(
  integrationJob,
  /npm install -g /u,
  'integration job must not rely on a global install (it hides missing runtime dependencies)'
);

console.log('Packaging independence contract passed.');
