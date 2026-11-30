# Merge Exception Record — ED-SVGER-2026-01 / G1-REVIEW-05

Status: **DRAFT — pending independent review and maintainer approval.**
Author of record: corrective work by @navidrezadoost (Continue-assisted).
Prepared: 2026-11-30. Revised under correction order **GOV-REVIEW-01**.

This record documents a governance exception: a corrective pull request was marked ready
for review and merged into `main` **before** the required independent technical acceptance
had been issued, contrary to the directive's "no merge before independent verification"
condition. Technical acceptance was granted afterward. This document exists so the
exception is logged, attributed, and paired with controls that prevent recurrence.

> **Evidence labels.** Facts are marked as **[VERIFIED]** (independently checked via
> read-only GitHub API / git during this revision), **[REPORTED]** (attributed to the
> contributor or reviewer and not independently re-verified here), or **[PENDING]**
> (awaiting a repository administrator).

---

## 1. What happened

| Item | Value | Evidence |
|------|-------|----------|
| Directive / gate | `ED-SVGER-2026-01`, gate **G1 — Validation Correctness** | — |
| Review round | `G1-REVIEW-05` | — |
| PR | [#24](https://github.com/faezemohades/svger-cli/pull/24) — `fix/g1-review-05-corrective` → `main` | [VERIFIED] |
| PR opened | 2026-11-30 08:29:10 UTC | [VERIFIED] |
| Accepted corrective SHA | `52f3d1829eee79acda51354f6481b5922c9ac439` (first commit by author) | [VERIFIED] |
| Secondary branch commit | `b76abb66f56f6e268051e26df8defa5cda5318bb` ("Merge branch 'main' into fix/g1-review-05-corrective") | [VERIFIED] |
| Final PR head at merge | `b76abb66f56f6e268051e26df8defa5cda5318bb` | [VERIFIED] |
| Marked **Ready for review** | 2026-11-30 08:36:51 UTC | [VERIFIED] |
| **Merged** | 2026-11-30 08:36:59 UTC | [VERIFIED] |
| Merger | @navidrezadoost | [VERIFIED] |
| Merge commit | `c3c3b47352bb6d054a95ad5c08103d8ca77c241d` | [VERIFIED] |
| Merged by | @navidrezadoost (repo `push` permission; not admin/maintain) | [REPORTED] |
| Independent technical acceptance | After the merge; accepted SHA `52f3d18` | [REPORTED] |

### Predecessor (for context)
| PR | Scope | Merge commit |
|----|-------|--------------|
| [#23](https://github.com/faezemohades/svger-cli/pull/23) | G1-REVIEW-03/04 corrective | `60c85cb8c1e23930cafa4e502e0c58ca646ed360` |

---

## 2. Why it is an exception

The directive's operating conditions require independent verification **before** merge.

**Chronology correction (GOV-REVIEW-01 §A1).** The exception was **not** a direct merge of
a Draft PR. The PR was converted from Draft to **Ready for review at 08:36:51 UTC** and
merged **8 seconds later at 08:36:59 UTC**, both by the same author account, with no
recorded independent review on the PR at merge time (PR reviews count observed as `0`).
The actual governance violation is therefore:

> **PR #24 was marked ready for review and merged before the required independent
> technical acceptance had been issued.**

The underlying change was subsequently accepted as technically correct, but the merge
ordering violated the sequencing condition.

## 3. Material fact — accepted SHA content == `main` content

The technical acceptance attaches to the accepted SHA. The two files changed by PR #24
(author's commit `52f3d18`) are **byte-identical** between the accepted SHA `52f3d18` and
the current `origin/main` (`c3c3b47`); the second branch commit `b76abb6` is a plain
`main` merge and does not alter the corrective content. `52f3d18` is an ancestor of
`origin/main`.

| File | Blob at `origin/main` (`c3c3b47`) | Blob at accepted SHA (`52f3d18`) | Match |
|------|-----------------------------------|----------------------------------|-------|
| `src/validation/svg-component-extraction.ts` | `e77c42c6f19cf29d73b26067214c944411581b0b` | `e77c42c6f19cf29d73b26067214c944411581b0b` | yes |
| `src/__tests__/semantic-visual-validation.test.ts` | `d51de9b3b8dcc6ef61479b29361dba86ef329424` | `d51de9b3b8dcc6ef61479b29361dba86ef329424` | yes |

[VERIFIED] via `git rev-parse` on `origin/main` and `52f3d18`, and
`git merge-base --is-ancestor 52f3d18 origin/main`.

**Consequence.** Technical acceptance is valid for the content that is in `main`; the
exception is **procedural** (review-before-merge sequencing), **not** a content
discrepancy.

## 4. Contributing condition — merge protection state of `main`

### 4.1 Current observed configuration (as of this revision)

| Repository setting | Observed value | Evidence |
|--------------------|----------------|----------|
| Public branch metadata `protected` | `false` | [VERIFIED] `GET /repos/.../branches/main` |
| Public branch metadata protection object | `enabled: false`, `enforcement_level: "off"`, `contexts: []`, `checks: []` | [VERIFIED] same response |
| Rulesets (repository scope) | empty list `[]` | [VERIFIED] `GET /repos/.../rulesets` |
| `allow_auto_merge` | `true` | [VERIFIED] `GET /repos/...` |
| `allow_merge_commit` / `allow_squash_merge` | true / true | [REPORTED] |
| Protection-endpoint probes | `404 Not Found` with contributor credentials; `403 Forbidden` with reviewer integration credentials | [REPORTED] |
| Reporting user's permission | `push` (not `admin`/`maintain`) | [REPORTED] |

### 4.2 Configuration at the historical merge time

The protection state **at the time of the merge (2026-11-30 08:36:59 UTC) is not
established by the observations above.** A permission-limited API response (404/403)
does not, by itself, prove the effective protection configuration at any historical
moment. **[PENDING]** A repository administrator must confirm the branch-protection and
ruleset enforcement state as it existed at merge time, and review the repository audit
log / security history for the relevant period.

The root condition described below is therefore stated as the condition under which the
merge was possible, and is subject to administrator confirmation of the historical state.

### 4.3 Root condition

If `main` had no enforced required checks or review requirement, a `push`-level
contributor could mark a PR ready and merge it regardless of the directive's sequencing
rule or the failing CI. The controls in `docs/GOVERNANCE-MERGE-CONTROLS-PROPOSAL.md`
address this condition. The historical enforcement state on `main` at merge time is
subject to administrator verification (§4.2).

## 5. CI state at acceptance (unchanged, pre-existing)

Technical acceptance covers G1 correctness only.

> **Terminology correction (GOV-REVIEW-01 §A4).** The failing jobs below are listed as
> **failing CI jobs / outstanding release gates**, tracked separately from G1 technical
> acceptance. The listed failures were not enforced by the currently observed branch
> configuration (see §4.1). Whether equivalent protections were active at the historical
> merge time remains pending administrator verification (§4.2).

Source: CI run `46382113416` (workflow **`CI/CD`**), whose head SHA is the accepted
corrective commit `52f3d18` (see §5.3 on attribution).

### 5.1 Failing CI jobs / outstanding release gates

| Failing job | Failure location | Category |
|-------------|------------------|----------|
| `Full - ubuntu-latest / Node.js 22.x` | `tests/phase1/governance-policy.contract.test.mjs:50` | Governance Policy |
| `Full - ubuntu-latest / Node.js 24.x` | `tests/phase1/governance-policy.contract.test.mjs:50` | Governance Policy |
| `Platform - windows-latest / Node.js 22.x` | `tests/phase1/recovery.contract.test.mjs:86` | Standalone Windows recovery perms |
| `Platform - windows-latest / Node.js 24.x` | `tests/phase1/recovery.contract.test.mjs:86` | Standalone Windows recovery perms |
| `Current-smoke - windows-latest / Node.js 26.x` | `lint:budget` — `spawnSync ...\node_modules\.bin\eslint ENOENT` (`scripts/check-lint-budget.mjs:15`) | Windows ESLint launcher / ENOENT |
| `TypeScript 7.0.2` | `npm error code ERESOLVE` (install) | Dependency peer resolution |
| `Security Audit` | `@angular/compiler <=19.2.25` (high) | Dependency advisory |

`Build Package` and `Integration Tests` were **skipped** in this run (gated behind
upstream jobs). `Visual Diff` is a separate workflow that fails with
`DEPENDENCY_UNAVAILABLE` (optional rasterizer `sharp` absent) and is not part of this run.

### 5.2 Passing CI jobs on the accepted SHA

`Build Validation - Real Engine Qualification` (real PASS, not self-skip),
`TypeScript 5.6.3`, `TypeScript 5.9.3`,
`Legacy compatibility - Ubuntu / Node.js 18.17.0 (EOL)`,
`Platform - macos-latest / Node.js 22.x`, `Platform - macos-latest / Node.js 24.x`,
`Current-smoke - ubuntu-latest / Node.js 26.x`, `Current-smoke - macos-latest / Node.js 26.x`.
Suite-level result reported: `jest` 209/209 (14 suites) and generation-compatibility
golden test pass [REPORTED].

### 5.3 Attribution note

Run `46382113416` was triggered by a `pull_request` event and its head SHA is the
accepted corrective commit `52f3d18`. Its results are **attributed to the accepted
commit**, not to the merge commit `c3c3b47`.

These failures are tracked in section 8 and must be closed before any release. They do
**not** alter the G1 technical acceptance.

## 6. Decision log

| Decision | Outcome |
|----------|---------|
| G1 correctness | **TECHNICALLY ACCEPTED / CLOSED** |
| Governance / Merge Control | **OPEN** (this exception) |
| G2–G5 | **OPEN** |
| Overall Release | **NO-GO** |

No maintainer approvals, administrator actions, or incident-closure records are recorded
here; the approval table below remains `_pending_`.

## 7. Corrective actions (to close the exception)

Ownership note: the reporting user has only `push` permission and **cannot** apply
repository settings. The controls below require a **repository admin**, or an authorized
custom role with the `edit repository rules` permission.

1. **Log this record** — commit this document under `docs/` once reviewed (or keep as a
   PR-linked artifact if docs policy forbids post-merge governance files).
2. **Protect `main`** (admin) — see `docs/GOVERNANCE-MERGE-CONTROLS-PROPOSAL.md`.
3. **Enforce review-before-merge** — require at least one approving review from someone
   other than the author, dismiss stale approvals on new commits, and require approval of
   the last push. Note that GitHub cannot itself require a given acceptance comment; the
   exact-SHA acceptance step is a **manual process control** (see Controls Proposal §7).
4. **Require the directive's acceptance gate** — do not mark a correction PR ready for
   review, nor merge it, until an acceptance comment recording an exact SHA is present.
5. **Keep unrelated failing gates tracked separately** — do not block G1 on them, but do
   not silently waive them either; each must be resolved before release.
6. **No retroactive waiver** — this record does not waive the sequencing rule; it records
   a one-time breach and gates recurrence.
7. **Administrator confirmation** — [PENDING] confirm historical protection/ruleset
   enforcement and audit history (see §4.2) before this exception is closed.

## 8. Related tracked (open) items

- Standalone Windows recovery (`recovery.contract.test.mjs:86`; `Platform - windows-latest` 22.x/24.x).
- Windows ESLint launcher / ENOENT (`lint:budget` in `Current-smoke - windows-latest / Node.js 26.x`;
  `scripts/check-lint-budget.mjs:15`).
- Governance Policy (`governance-policy.contract.test.mjs:50`).
- Security Audit (`@angular/compiler` advisory).
- TypeScript 7 peer resolution (`ERESOLVE`).
- Visual Diff optional rasterizer (`DEPENDENCY_UNAVAILABLE`).
- G2–G5 residual emission gates.

---

## Approval

| Role | Name | Action | Date |
|------|------|--------|------|
| Maintainer (accept exception) | _pending_ | | |
| Maintainer (apply protections) | _pending_ | | |
| Administrator (confirm historical protection state, §4.2) | _pending_ | | |
