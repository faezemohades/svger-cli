# Action E — Windows Immutable Baseline Failure Investigation

**Scope:** Separate the "Windows immutable baseline" failures from the README
assertion failures that were previously grouped together, without regenerating
or weakening any sealed baseline.

## Findings

### 1. README assertion failures (unrelated to Windows)
`tests/phase5/local-evaluation-contract.test.mjs` asserts specific README and
CHANGELOG sentences (e.g. `legacy compiler remains the default`, `7.5× slower`,
`planned 4.1.0 (not published)`). On this branch at `origin/main` (`1a627c7`)
these assertions **pass**:

```
Local evaluation contract passed without executing benchmarks.
```

So the README-assertion failure is a **content/doc drift** matter tracked
elsewhere; it is not a Windows issue and is not caused by these corrections.

### 2. Windows "immutable baseline" failures — ROOT CAUSE: symlink privilege
The immutable-baseline verifier itself (`scripts/lib/baseline-verification.mjs`)
is fully cross-platform: it uses `lstat` + `isSymbolicLink` and performs **no**
`getuid`, `chmod`, POSIX mode, or path-separator assumptions.

`npm run baseline:verify` passes here:
```
Verified 14 immutable files across 1 baseline archive(s).
```

The Windows failure comes from the **test harness**, not the verifier:
`tests/phase0/baseline-verifier-cross-platform.test.mjs` case
`rejects file and directory symlinks` calls `fs.symlink(...)` unconditionally.
On an unprivileged `windows-latest` runner, creating a symlink without
Developer Mode / `SeCreateSymbolicLinkPrivilege` throws `EPERM`, so the test
fails **before** the verifier is ever exercised. This is an environment
limitation, not a defect in the sealed baseline or the verifier.

### Fix applied (does not touch baselines)
The symlink test now probes symlink creation once. If the platform cannot create
symlinks (`EPERM`/`EACCES`/`ENOSYS`), the test `t.skip`s with an explicit reason.
Wherever symlinks **are** creatable (Linux/macOS/privileged Windows) the full
rejection assertion still runs unchanged. No baseline file, lockfile, digest, or
policy was regenerated or relaxed.

Verification on Linux (symlinks creatable → full assertion runs):
```
✔ rejects file and directory symlinks
ℹ tests 14  pass 14  fail 0  skipped 0
```

## Full validation matrix (exact corrective commit, default environment = sharp absent)

| Gate | Result |
|------|--------|
| `tsc --noEmit` (typecheck) | pass |
| `npm run lint:budget` | 0 errors, 14/14 approved warnings |
| `npm run build` | pass |
| `npx jest` | 13 suites / 183 tests pass |
| `test:frameworks` | pass |
| `test:config` | pass |
| `test:e2e` | pass |
| `test:integrations` | 7/7 (100%) |
| `test:safety-matrix` | pass (exit 0) |
| `phase0/security-containment` | 27 assertions pass |
| `phase0/optional-rasterization-policy` | pass (sharp absent) |
| `phase0/svg-visual-equivalence` | skips cleanly (sharp absent) |
| `phase0/recovery-transaction-hardening` | pass |
| `phase0/generator-language-contracts` | pass |
| `phase0/artifact-export-contracts` | pass |
| `phase0/configuration-pipeline-consistency` | pass |
| `phase0/baseline-verifier-cross-platform` | 14/14 pass |
| `baseline:verify` | 14 immutable files verified |
| `baseline:policy` | pass |
| `phase1/planning` | pass |
| `phase1/application-service` | pass |
| `phase1/unified-entrypoints` | pass |
| `phase1/recovery` | pass |
| `phase1/reproducibility` | pass |
| `phase1/command-hierarchy` | pass |
| `phase1/report-contract` | pass |
| `phase5/local-evaluation-contract` | pass |

### Note on the local environment
During development `sharp@0.35.6` was installed with `--no-save` (package.json /
package-lock.json unchanged) to exercise the **real** rasterizer for Action A.
`tests/phase0/optional-rasterization-policy.test.mjs` asserts that sharp is
**absent** (default install), so the matrix above was run with sharp hidden to
match the CI default. The Action A semantic-validation tests inject the engine
comparator and do not require sharp to be installed.
