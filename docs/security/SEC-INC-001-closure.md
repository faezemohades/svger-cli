# SEC-INC-001 — Credential Exposure and Incident Closure Record

**Project:** SVGER-CLI
**Incident ID:** SEC-INC-001
**Incident type:** Credential exposure — npm and GitHub
**Status:** OPEN — Pending owner verification and closure approval
**Release impact:** Publication prohibited
**Document date:** 2026-10-20

## 1. Incident summary

npm and GitHub credentials were previously exposed during project development and release
preparation.

The repository's release authorization policy prohibits npm publication until the affected
credentials are revoked, relevant account activity is reviewed, and the incident receives
authorized closure approval. The `prepublishOnly` lifecycle correctly rejects attempted publication
while SEC-INC-001 remains open.

## 2. Scope

Affected credential categories:

- npm access or automation token
- GitHub authentication token

The exact token values must not be reproduced in this document. Account owners must determine the
scope of each credential's permissions and exposure period.

## 3. Containment and revocation

| Control | Status | Evidence reference |
| --- | --- | --- |
| npm credential revoked | Pending owner confirmation | Pending |
| GitHub credential revoked | Pending owner confirmation | Pending |
| Other potentially affected credentials assessed | Pending | Pending |
| Active repository files reviewed for exposed credentials | Targeted preliminary review complete; broader review pending | See §§10–11 |
| Relevant historical exposure assessed | Reachable Git refs scanned; broader review pending | See §§10–11 |

## 4. Account activity review

The account owners must verify:

- npm package publication history during the potential exposure period;
- unexpected npm package or account changes;
- GitHub repository commits, branch updates, releases, and settings changes;
- GitHub Actions runs and changes involving repository secrets or workflows; and
- available account security and access events.

Record findings and evidence references. Do not include sensitive session, token, or account-security
data.

## 5. Engineering controls

Required verification:

- Release authorization remains enforced.
- Package publication remains blocked throughout the investigation.
- Active source files and configuration contain no exposed credentials.
- Security-sensitive logs and generated artifacts are excluded from publication.
- Any necessary remediation changes pass repository quality and security checks.

## 6. Findings and residual risks

**Confirmed unauthorized activity:** Not yet determined.

**Residual risks:** Pending investigation.

**Required remediation:** Pending owner and engineering reviews.

Absence of a reported security event must not be interpreted as proof that no unauthorized activity
occurred.

## 7. Closure criteria

SEC-INC-001 may be considered resolved only when:

- affected credentials have been revoked;
- account activity has been reviewed;
- repository exposure has been assessed and remediated where necessary;
- remaining risks have been documented and accepted by authorized personnel; and
- an accountable security owner has approved incident closure.

## 8. Authorization

**Account-owner attestation:** Pending

**Engineering verification:** Pending

**Security-owner approval:** Pending
**Closure date:** Not assigned

**Incident status: OPEN**

## 9. Release handoff

Closing SEC-INC-001 is necessary but not sufficient to authorize publication. The independent
GOV-001/GOV-002, remote CI, dependency verification, and maintainer approval requirements remain in
force.

No modification to publication authorization is permitted solely on the basis of this document.

## 10. Preliminary engineering verification — 2026-10-20

- Static inspection confirms `package.json` runs `release:authorization` before `build` in
  `prepublishOnly`. The guard requires policy schema version 1 and
  `publishingAuthorized: true`; `governance/release-policy.json` currently sets it to `false`.
  The guard, lifecycle ordering, and policy were not modified. The guard was not executed in this
  environment because npm is unavailable.
- A workspace scan for common npm and GitHub token-shaped strings found one match, in
  `tests/phase3/shadow-comparison-harness.test.mjs`. Source context confirms it is a synthetic
  redaction-test fixture, not a live credential. No matching values were copied into this record.
  The tracked-file name check found no `.npmrc`, `.env*`, credential-named, or token-named files.
- The same token-pattern search over Git-reachable history identified only that synthetic test
  fixture. This limited pattern scan does not cover every possible secret format, unreachable Git
  objects, external logs, chat history, or account-side exposure. Those reviews remain outstanding.
- `release-log.txt` was absent from this checkout. Package metadata has an explicit file allowlist;
  internal reports and generated API documentation are rejected by the archive conformance check.
  A fresh package/archive check was not run because npm is unavailable.

These checks are preliminary engineering evidence only. They do not verify account-side token
revocation, account activity, historical exposure outside reachable repository history, or incident
closure.

## 11. Targeted workflow, release, and artifact review — 2026-10-20

### Workflows and publishing paths

- The active `.github/workflows/ci.yml` has workflow-level `contents: read` permission, uses
  full-SHA-pinned actions, and contains no npm publication or deployment job. Its package step packs
  and locally installs a tarball for smoke testing; it does not upload the tarball to a registry.
- The active `.github/workflows/visual-regression.yml` uses read permission plus
  `pull-requests: write` for its result-comment job. That job posts fixed test-result text; the
  reviewed workflow contains no npm or deployment credential value and no publish step.
- Release and documentation deployment workflows are present only as `.yml.disabled` files. They
  are not active GitHub Actions workflows in this state. They contain release/deployment steps,
  write permissions, and references to GitHub-provided workflow credentials; no literal credential
  value was found. Keep them disabled. Their action references and permissions require a separate
  review before any reactivation.
- `package.json` routes `prepublishOnly` and all three local release scripts through
  `release:authorization` before build/version/publish operations. Static inspection of the guard
  and policy confirms publication remains disabled. Neither was modified.

### Documentation and secret-handling guidance

- The legacy `.github/CICD-QUICKREF.md` contained a troubleshooting command that would print an
  `NPM_TOKEN` value. This was a risky instruction, not an exposed token. The command was removed and
  replaced with a warning not to print, regenerate, or configure publishing tokens while the hold is
  active.
- `.github/CICD.md` and `.github/CICD-SETUP-CHECKLIST.md` are labeled legacy/superseded and contain
  historical token-name/setup examples, but no credential values were identified. Their banners
  say not to follow publishing setup while SEC-INC-001 is open. Treat these documents as non-current;
  reconcile their conflicting historical instructions before they are reused.
- The credential-pattern scan of workspace text files (excluding dependency/build/cache directories
  and binary artifacts) found no live token-shaped values. The reachable-history scan found only the
  previously noted synthetic test fixture. Pattern matching is not proof that all possible secret
  formats or historical exposure have been ruled out.

### Package and log review

- The `package.json` `files` allowlist does not include `.github/`, `reports/`, or
  `docs/security/`; the archive conformance script also rejects `.github/`, `reports/`, generated
  API docs, tests, source files, and temporary output. `.npmignore` excludes documentation by
  default, with package documentation admitted only by the explicit package allowlist.
- `release-log.txt` and package tarballs are absent from this checkout; no tracked file matching
  common credential/config filenames was found. The modified package-conformance report is under
  `reports/`, which the package policy excludes.
- A fresh `npm pack`/archive inspection could not be run because Node.js and npm are unavailable in
  this environment. The allowlist review is static evidence, not a substitute for inspecting the
  final release candidate's actual tarball.

No account-side credentials or private account records were accessed. No release policy, publishing
guard, workflow activation state, or package allowlist was changed. The only remediation was removal
of the unsafe token-printing command from the legacy quick reference. Account-owner revocation and
activity review, final archive verification, and authorized incident closure remain outstanding.

## 12. Engineering Review 071 handoff — 2026-10-21

| Evidence | Owner | Status |
| --- | --- | --- |
| Targeted repository exposure review and legacy documentation correction | Engineering | Completed within the scope recorded in §11; accepted by Engineering Review 071 |
| Final package-conformance run and actual tarball file-list inspection | Engineering | Pending; Node.js and npm are unavailable in this environment, and no tarball was inspected |
| npm credential revocation, scope assessment, and account-activity review | npm account owner | Pending owner attestation |
| GitHub credential revocation, scope assessment, and account-activity review | GitHub account owner | Pending owner attestation |
| Residual-risk assessment and acceptance | Authorized security owner | Pending |
| Incident closure decision | Authorized security owner | Pending; incident remains OPEN |

The available engineering evidence is limited to the local repository, reachable Git history,
workflow and release-path inspection, and static package inclusion rules described above. It does not
establish account-side revocation or activity, inspect unreachable Git objects or external records,
or prove the contents of a newly packed release artifact. The token-printing instruction was removed
as preventive documentation remediation; this does not itself resolve the earlier credential
exposure.

No release authorization, publishing guard, package allowlist, or unrelated README/package-report
change was modified as part of this handoff. Publication remains prohibited pending incident closure
and the independent release-governance requirements in §9.

## 13. Owner attestation template — 2026-12-03

This section is a **fill-in template**. It must be completed and signed by the accountable account
owners and security owner before SEC-INC-001 can be marked RESOLVED. The engineering team cannot
verify account-side facts; only the account owners can attest to them. Do **not** pre-fill these
fields with unverified statements, and do **not** paste credentials, token values, session data, or
raw account-security logs into this document. Reference evidence by location/identifier only.

### 13.1 npm account owner attestation

- Affected npm credential category (access token, automation token, other): `[FILL IN]`
- Credential revoked (date/time, timezone): `[FILL IN]`
- Token value **regenerated** after revocation (do not record value): `[FILL IN: yes/no]`
- 2FA enabled on the account (method, date enabled): `[FILL IN]`
- Publication history reviewed for the exposure window (result summary): `[FILL IN]`
- Compare each published version against the expected source (see §13.4) — unexpected publications
  or republishes found: `[FILL IN: none / list]`
- Account settings/owner/collaborator changes reviewed — unexpected changes found: `[FILL IN]`
- Evidence reference (account audit log location, not raw dump): `[FILL IN]`
- Attested by (name) / date: `[FILL IN]`

### 13.2 GitHub account owner attestation

- Affected GitHub credential category (classic PAT, fine-grained PAT, OAuth app, other): `[FILL IN]`
- Credential revoked (date/time, timezone): `[FILL IN]`
- New credential issued if required for continued work (do not record value): `[FILL IN: yes/no]`
- 2FA enabled/verified on the account: `[FILL IN]`
- Repository activity reviewed for the exposure window (commits, branches, releases, settings,
  Actions runs, secret/workflow changes) — unexpected activity found: `[FILL IN: none / list]`
- Repository/organization secrets reviewed and rotated where appropriate: `[FILL IN]`
- Organization-level webhooks, deploy keys, and integrations reviewed: `[FILL IN]`
- Evidence reference (audit log / settings location, not raw dump): `[FILL IN]`
- Attested by (name) / date: `[FILL IN]`

### 13.3 Release authorization confirmation

- Confirm that PR #43 (freeze documentation) merge was authorized by the owner: `[FILL IN]`
- Confirm that no publication occurred while SEC-INC-001 was open: `[FILL IN]`
- Confirm `governance/release-policy.json` `publishingAuthorized` remains `false` and that any future
  transition to `true` requires independent owner approval: `[FILL IN]`

### 13.4 Artifact and source-provenance confirmation (engineering + owner)

**Engineering evidence recorded 2026-12-03** (repository environment, Node.js v24.13.1 / npm 11.8.0):

- `npm run package:conformance` packed the **final** v4.1.1 candidate (post Finding 1 containment,
  from merged `main` `b792f33`) as `svger-cli-4.1.1.tgz`
  (164 entries, 328,114 packed bytes / 1,262,525 unpacked bytes).
- Tarball SHA-1 (`shasum`): `ee9a3d1f64759688dc76167bea31f76897c0cedd`
- Tarball SHA-512 (`integrity`):
  `sha512-J0xPSBNPuDZ5j+CYl5FWqw/b0OyK6H3391VlfKmLMWZg+7yd0xNGisUhUko+2Vk0GNzkWLNdk/gXtrB8E4mdOw==`
- **Superseded prior measurement (pre-Finding-1-fix):** 326,691 packed bytes / 1,258,073 unpacked
  bytes, SHA-1 `97839416559ae4b30d28890203a88fe70a4e5e8a`, SHA-512
  `sha512-79EwavU8EYNR9yBib1WnPA4s4vpFFjbixcxTL5QjItWK+HfCZg4RISsmXvQLxbqObUJ2D9kP53iTKubaH7y3qQ==`.
  That build did not contain the Finding 1 ordered-subsequence containment and is **not** the
  release candidate; the values above are authoritative for the final package and match
  `reports/package-conformance-v4.1.1.json`.
- Forbidden-content review: **pass** — no `.github/`, `reports/`, `docs/security/`, tests, source
  tree, source maps, coverage, baselines, compatibility reports, or temporary output in the archive.
  See `reports/package-conformance-v4.1.1.json`.
- Budget check: within approved baseline (max entry count 794, max packed bytes 640,623).
- **Owner action still required:** re-pack the candidate on the machine and account that performs the
  actual publication, then compare the published artifact's registry `shasum` (SHA-1) and `integrity`
  (SHA-512) against the values above. The candidate tarball is an engineering artifact only; it
  has **not** been published.

- For each published registry version, record the source commit (gitHead) and confirm it maps to a
  reviewed commit: `[FILL IN]`

### 13.5 Residual risk and closure decision

- Unresolved findings / accepted residual risks: `[FILL IN]`
- Residual-risk acceptance rationale: `[FILL IN]`
- Security-owner approval to close SEC-INC-001 (name): `[FILL IN]`
- Closure date (timezone): `[FILL IN]`

> **Note:** Completing this template is a precondition, not a substitute, for the independent
> release-governance requirements described in §9. Populating these fields does not itself flip
> `publishingAuthorized`; that transition remains a separate, explicitly authorized action.
