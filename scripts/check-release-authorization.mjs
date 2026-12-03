import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..'
);
// The real policy path is fixed. `RELEASE_POLICY_PATH` exists ONLY so the
// contract tests can exercise fail-closed behaviour against temporary fixtures
// (unauthorized / malformed / missing policy) without mutating the real file.
// It is never set during a real `prepublishOnly` run.
const policyPath =
  process.env.RELEASE_POLICY_PATH ??
  path.join(repositoryRoot, 'governance/release-policy.json');

// Fail closed on any inability to read or parse the policy: a missing or
// malformed policy must never be interpreted as authorization.
let policy;
try {
  policy = JSON.parse(await fs.readFile(policyPath, 'utf8'));
} catch {
  process.stderr.write(
    'Publishing is disabled: release policy is missing or malformed.\n'
  );
  process.exitCode = 1;
}

if (
  policy !== undefined &&
  (policy.schemaVersion !== 1 || policy.publishingAuthorized !== true)
) {
  process.stderr.write(
    `Publishing is disabled: ${policy.blocker ?? 'release authorization is not recorded.'}\n`
  );
  process.exitCode = 1;
} else if (policy !== undefined) {
  process.stdout.write('Release authorization is enabled by repository policy.\n');
}
