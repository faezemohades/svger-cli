import assert from 'node:assert/strict';
import fsSync, { promises as fs } from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..'
);
const packageJson = JSON.parse(
  await fs.readFile(path.join(repositoryRoot, 'package.json'), 'utf8')
);
const workflowDirectory = path.join(repositoryRoot, '.github/workflows');
const activeWorkflows = (await fs.readdir(workflowDirectory))
  .filter(file => /\.ya?ml$/u.test(file))
  .sort();

// The gate taxonomy must separate fast feedback from complete certification.
for (const script of ['quality:fast', 'quality:full', 'quality:release']) {
  assert.equal(typeof packageJson.scripts[script], 'string', `${script} is required`);
}
assert.match(packageJson.scripts['quality:full'], /test:phase0/u);
assert.match(packageJson.scripts['quality:full'], /test:phase1/u);
assert.match(packageJson.scripts['quality:full'], /test:phase4/u);
assert.match(packageJson.scripts['quality:release'], /package:conformance/u);
assert.match(packageJson.scripts['quality:fast'], /check:public-contract/u);
assert.match(packageJson.scripts['test:jest'], /--runInBand/u);
assert.doesNotMatch(packageJson.scripts['test:jest'], /--passWithNoTests/u);
assert.match(packageJson.scripts.prepublishOnly, /release:authorization/u);
const releasePolicy = JSON.parse(
  await fs.readFile(
    path.join(repositoryRoot, 'governance/release-policy.json'),
    'utf8'
  )
);
// SEC-INC-001 is RESOLVED (owner attestation 2026-12-03); publication is
// authorized. The policy must record the authorized state and the guard must
// pass naturally for it.
assert.equal(releasePolicy.schemaVersion, 1);
assert.equal(releasePolicy.publishingAuthorized, true);
assert.equal(releasePolicy.authorization?.incidentStatus, 'RESOLVED');

const guardPath = path.join(
  repositoryRoot,
  'scripts/check-release-authorization.mjs'
);
const runGuard = env => {
  const result = spawnSync(process.execPath, [guardPath], {
    cwd: repositoryRoot,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  return result;
};

// The real policy authorizes publication: the guard exits 0.
const releaseAuthorization = runGuard();
assert.equal(
  releaseAuthorization.status,
  0,
  `authorized policy must pass the guard; stderr: ${releaseAuthorization.stderr}`
);
assert.match(
  releaseAuthorization.stdout,
  /Release authorization is enabled/u
);

// FAIL-CLOSED coverage: the guard must reject every un-authorized / invalid
// policy. Fixtures are written to a temp dir and passed via RELEASE_POLICY_PATH
// so the real policy file is never mutated.
const tempDir = fsSync.mkdtempSync(
  path.join(os.tmpdir(), 'svger-release-policy-')
);
const writeFixture = (name, contents) => {
  const file = path.join(tempDir, name);
  fsSync.writeFileSync(file, contents);
  return file;
};
try {
  const failClosedCases = [
    {
      label: 'unauthorized (publishingAuthorized:false)',
      file: writeFixture(
        'unauthorized.json',
        JSON.stringify({
          schemaVersion: 1,
          publishingAuthorized: false,
          blocker: 'SEC-INC-001: test fixture hold',
        })
      ),
      stderr: /SEC-INC-001/u,
    },
    {
      label: 'wrong schemaVersion',
      file: writeFixture(
        'wrong-schema.json',
        JSON.stringify({ schemaVersion: 2, publishingAuthorized: true })
      ),
      stderr: /disabled/u,
    },
    {
      label: 'missing publishingAuthorized field',
      file: writeFixture(
        'missing-field.json',
        JSON.stringify({ schemaVersion: 1 })
      ),
      stderr: /disabled/u,
    },
    {
      label: 'malformed JSON',
      file: writeFixture('malformed.json', '{ not valid json ]'),
      stderr: /missing or malformed/u,
    },
    {
      label: 'missing policy file',
      file: path.join(tempDir, 'does-not-exist.json'),
      stderr: /missing or malformed/u,
    },
  ];
  for (const { label, file, stderr } of failClosedCases) {
    const result = runGuard({ RELEASE_POLICY_PATH: file });
    assert.equal(
      result.status,
      1,
      `guard must fail closed for ${label}; got status ${result.status}`
    );
    assert.match(result.stderr, stderr, `stderr mismatch for ${label}`);
  }
} finally {
  fsSync.rmSync(tempDir, { recursive: true, force: true });
}

// Active workflows must have read-only defaults and immutable third-party code.
for (const file of activeWorkflows) {
  const contents = await fs.readFile(path.join(workflowDirectory, file), 'utf8');
  assert.match(contents, /^permissions:\s*\n\s+contents:\s*read\s*$/mu, `${file} needs least-privilege defaults`);
  // Lockfile-install policy applies to workflows that actually consume the
  // Node project (node_modules or npm scripts). Dependency-free experiments
  // (e.g. the Windows C++/CMake recovery qualifications) install nothing and
  // must not be forced to run `npm ci`; instead they must prove they consume
  // no Node dependencies at all.
  const consumesNodeProject =
    /(^|[\s/\\])node_modules([\s/\\]|$)/mu.test(contents) ||
    /\bnpm\s+(ci|install|run|test|exec)\b/u.test(contents) ||
    /npx\s+\S/u.test(contents);
  if (consumesNodeProject) {
    assert.match(contents, /npm ci/u, `${file} consumes Node deps and must install from the lockfile`);
  } else {
    assert.doesNotMatch(
      contents,
      /(^|[\s/\\])node_modules([\s/\\]|$)/mu,
      `${file} has no lockfile install and must not reference node_modules`
    );
  }
  for (const match of contents.matchAll(/^\s*uses:\s*([^\s#]+)\s*$/gmu)) {
    assert.match(
      match[1],
      /^[^@]+@[a-f0-9]{40}$/u,
      `${file} uses a mutable or unpinned action: ${match[1]}`
    );
  }
}

// Publishing must not be reachable while SEC-INC-001 remains open.
assert.equal(activeWorkflows.includes('release.yml'), false);
const ciWorkflow = await fs.readFile(
  path.join(workflowDirectory, 'ci.yml'),
  'utf8'
);
assert.match(ciWorkflow, /command: quality:full/u);
assert.doesNotMatch(ciWorkflow, /^\s+release:\s*$/mu);
for (const file of activeWorkflows) {
  const contents = await fs.readFile(path.join(workflowDirectory, file), 'utf8');
  assert.doesNotMatch(contents, /\bnpm publish\b|docker\/build-push-action/u, file);
}
assert.doesNotMatch(packageJson.scripts['quality:release'], /npm publish|docker push/u);
const legacyGate = await fs.readFile(
  path.join(repositoryRoot, 'scripts/validate-cicd.sh'),
  'utf8'
);
assert.match(legacyGate, /is retired/u);
assert.match(legacyGate, /quality:fast/u);

// The actual package smoke must inspect artifact contents as well as filenames.
const packageSmoke = await fs.readFile(
  path.join(repositoryRoot, 'tests/phase0/package-smoke.test.mjs'),
  'utf8'
);
assert.match(packageSmoke, /credential-shaped content/iu);

const traceability = JSON.parse(
  await fs.readFile(
    path.join(repositoryRoot, 'governance/requirement-traceability.json'),
    'utf8'
  )
);
assert.deepEqual(
  traceability.requirements.map(item => item.id),
  [
    'security',
    'semantic-correctness',
    'framework-generation',
    'configuration',
    'recovery',
    'concurrency-resource-lifecycle',
    'packaging',
    'public-compatibility',
  ]
);
for (const requirement of traceability.requirements) {
  assert.ok(requirement.verification.length > 0, requirement.id);
  for (const testFile of requirement.verification) {
    await fs.access(path.join(repositoryRoot, testFile));
  }
}

// A governed pipeline must exercise all five required failure modes.
const failureGate = await fs.readFile(
  path.join(repositoryRoot, 'tests/phase1/governance-failure-gates.test.mjs'),
  'utf8'
);
for (const scenario of [
  'lint violation',
  'regression failure',
  'package-size violation',
  'credential-bearing artifact',
  'public-contract change',
]) {
  assert.ok(failureGate.includes(scenario), `missing failure injection: ${scenario}`);
}

console.log('Phase 1 governance policy contracts passed.');
