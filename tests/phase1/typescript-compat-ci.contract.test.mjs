import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..'
);
const ci = await fs.readFile(
  path.join(repositoryRoot, '.github/workflows/ci.yml'),
  'utf8'
);
const tsJest = JSON.parse(
  await fs.readFile(
    path.join(repositoryRoot, 'node_modules/ts-jest/package.json'),
    'utf8'
  )
);

// Regression guard for the "TypeScript 7.0.2" CI job failure (ERESOLVE).
// ts-jest declares a peerDependency range on typescript that excludes TS 7
// majors (observed as both ">=4.3 <7" and ">=4.3 <6" depending on the resolved
// ts-jest), so installing a TS 7 major into the project tree fails before tsc
// runs. The type-check job only needs `tsc`, so it must install the matrix
// TypeScript into an isolated prefix rather than mutating the project tree.
const tsMajorFloor = tsJest.peerDependencies?.typescript ?? '';
// The peer upper bound must exclude major 7. Accept any "<N" where N <= 7 so
// this guard stays valid whether ts-jest resolves to "<7" or "<6".
const upperBound = /<\s*(\d+)/u.exec(tsMajorFloor)?.[1];
assert.ok(
  upperBound !== undefined && Number(upperBound) <= 7,
  `Expected ts-jest's typescript peer upper bound to exclude TS 7 (got "${tsMajorFloor}"); if a TS7-compatible ts-jest lands, revisit this isolation`
);

const tsCompatJob = ci.slice(
  ci.indexOf('typescript-compatibility:'),
  ci.indexOf('build-validation-real-engine:')
);
assert.ok(tsCompatJob.length > 0, 'typescript-compatibility job not found');
assert.match(
  tsCompatJob,
  /matrix:[\s\S]*typescript:\s*\[[^\]]*7\.0\.2[^\]]*\]/u,
  'The TypeScript matrix must include 7.0.2'
);
// Must install into an isolated prefix under $RUNNER_TEMP, not the project tree.
assert.match(
  tsCompatJob,
  /prefix=["']?\$RUNNER_TEMP\//u,
  'TypeScript matrix install must define an isolated $RUNNER_TEMP prefix'
);
assert.match(
  tsCompatJob,
  /npm install --prefix ["']?\$prefix["']?/u,
  'TypeScript matrix install must target the isolated prefix'
);
assert.match(
  tsCompatJob,
  /--noEmit -p tsconfig\.json/u,
  'The job must run tsc --noEmit against the project tsconfig'
);
// Must not paper over the peer conflict against the project tree.
assert.doesNotMatch(
  tsCompatJob,
  /npm install[^\n]*(--force|--legacy-peer-deps)/u,
  'Must not weaken the project peer contract with --force/--legacy-peer-deps'
);
// The plain `npx tsc` against the project tree (the old, failing form) is gone.
assert.doesNotMatch(
  tsCompatJob,
  /^\s*run:\s*npx tsc --noEmit/mu,
  'The job must not rely on npx tsc from the project tree'
);

console.log('TypeScript compatibility CI contract passed.');
