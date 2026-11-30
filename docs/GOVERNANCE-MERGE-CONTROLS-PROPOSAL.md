# Governance — Merge Controls Proposal

Status: **PROPOSAL / NON-EXECUTABLE TEMPLATE — ADMIN COMPLETION REQUIRED.**
Related: `docs/GOVERNANCE-MERGE-EXCEPTION-G1-REVIEW-05.md`.
Prepared: 2026-11-30. Revised under correction order **GOV-REVIEW-01**.

Purpose: prevent PRs (especially correction/acceptance PRs) from being merged before
independent verification, and make failing-gate merges impossible by accident. Current
observed state: `main` branch metadata reports `protected: false` with enforcement `off`,
and repository rulesets are an empty list (see exception record §4). The reporting user has
only `push` and cannot apply these settings. Applying these controls requires **repository
admin** access, or an authorized custom role with the `edit repository rules` permission.

> **NON-EXECUTABLE TEMPLATE — ADMIN COMPLETION REQUIRED.** Every `gh api` command and
> JSON payload below is documentation only. Payload field names have been validated
> against GitHub's official REST OpenAPI description, but an administrator must complete
> the required-check list from a fresh run and confirm repository-plan compatibility
> before executing anything. See §10 for what remains to be confirmed.

> **Evidence labels:** **[VERIFIED]** (checked read-only during this revision),
> **[REPORTED]** (from contributor/reviewer report), **[PENDING]** (needs admin).

---

## 1. Design constraints

Some CI jobs are **currently failing for pre-existing, unrelated reasons** (§5 of the
exception record: Governance Policy, Standalone Windows, Security Audit, TypeScript 7,
Visual Diff). If those are marked "required" today, `main` becomes unmergeable. Two safe
strategies:

- **Strategy A (recommended now):** require only the gates that are **currently green** on
  the accepted SHA, plus a review requirement; track failing gates as a worklist until
  fixed, then promote them to required.
- **Strategy B (stricter, later):** require all gates; fix the failing ones first. Adopt
  once the open items in the exception record §8 are closed.

Never weaken or remove an existing required check to make a PR pass. "Required" only
grows over time.

## 2. Green gates on the accepted SHA (safe to require now)

CI run **`46382113416`** (workflow **`CI/CD`**) — head SHA is the accepted corrective
commit `52f3d18` (not the merge commit `c3c3b47`). Its eight `success` job contexts
**[VERIFIED]**, exactly:

| # | Required status-check context (job name) |
|---|------------------------------------------|
| 1 | `Build Validation - Real Engine Qualification` |
| 2 | `TypeScript 5.6.3` |
| 3 | `TypeScript 5.9.3` |
| 4 | `Legacy compatibility - Ubuntu / Node.js 18.17.0 (EOL)` |
| 5 | `Platform - macos-latest / Node.js 22.x` |
| 6 | `Platform - macos-latest / Node.js 24.x` |
| 7 | `Current-smoke - ubuntu-latest / Node.js 26.x` |
| 8 | `Current-smoke - macos-latest / Node.js 26.x` |

The two sample payloads in §4 and §5 list **all eight** contexts for internal
consistency. They are still a template: the administrator must re-derive the list from a
fresh run (§4 step 1) because matrix job names change with Node-version changes.

> **Important:** GitHub Required Status Checks match the **check-run / job context name**,
> not the workflow display name (`CI/CD`). The umbrella "full" matrix jobs
> (`Full - ubuntu-latest ...`) and the Windows jobs are currently failing and are
> deliberately excluded from the required set under Strategy A.

## 3. Proposed branch protection for `main` (Strategy A)

| Setting | Value | Rationale |
|---------|-------|-----------|
| Require a pull request before merging | on | no direct pushes to `main` |
| Required approvals | 1 | independent review before merge |
| Dismiss stale approvals on new commits | on | re-review after new commits |
| Require approval of the last push | on | closes self-approval-after-push |
| Require review from Code Owners | on (if CODEOWNERS exists) | scoped ownership sign-off |
| Require conversation resolution | on | unresolved code review threads must be resolved before merge; exact-SHA acceptance remains a separate manual process control (see §7) |
| Require status checks to pass | on | merges blocked on failing checks |
| Required checks | the green set in §2 (8 contexts) | avoids blocking on pre-existing failures |
| Require branches up to date before merge | on | catches merge-combination regressions |
| Do not allow bypassing (admins) | on | closes the "push-level merge" hole |
| Allow force pushes / deletions | off | protect history |
| Require signed commits | optional | supply-chain hygiene |

Repository-level merge behavior:

| Setting | Proposed | Rationale |
|---------|----------|-----------|
| `allow_auto_merge` | **false** | no silent merges when checks flip |
| `allow_merge_commit` | keep | fine |
| `delete_branch_on_merge` | keep true | already set [REPORTED] |

## 4. Classic branch protection — template commands (repository admin)

```sh
REPO=faezemohades/svger-cli

# 1) Discover the exact required-check contexts from the accepted-SHA run (read-only)
gh api --paginate \
  "repos/$REPO/actions/runs/46382113416/jobs?per_page=100" \
  --jq '.jobs[] | select(.conclusion=="success") | .name'

# 2) Apply branch protection (NON-EXECUTABLE TEMPLATE — admin must review first)
gh api -X PUT "repos/$REPO/branches/main/protection" \
  --input - <<'JSON'
{
  "required_status_checks": {
    "strict": true,
    "contexts": [
      "Build Validation - Real Engine Qualification",
      "TypeScript 5.6.3",
      "TypeScript 5.9.3",
      "Legacy compatibility - Ubuntu / Node.js 18.17.0 (EOL)",
      "Platform - macos-latest / Node.js 22.x",
      "Platform - macos-latest / Node.js 24.x",
      "Current-smoke - ubuntu-latest / Node.js 26.x",
      "Current-smoke - macos-latest / Node.js 26.x"
    ]
  },
  "enforce_admins": true,
  "required_pull_request_reviews": {
    "dismiss_stale_reviews": true,
    "require_code_owner_reviews": true,
    "required_approving_review_count": 1,
    "require_last_push_approval": true
  },
  "restrictions": null,
  "required_conversation_resolution": true,
  "required_linear_history": false,
  "allow_force_pushes": false,
  "allow_deletions": false
}
JSON
```

Notes on this payload **[VERIFIED against GitHub OpenAPI]**: top-level required fields
are `required_status_checks`, `enforce_admins`, `required_pull_request_reviews`,
`restrictions`; `required_status_checks` requires `strict` and `contexts`;
`require_last_push_approval` is a supported nested boolean. `require_code_owner_reviews`
is set `true`; if the repository has no `CODEOWNERS` file, an admin must set it `false` or
add a `CODEOWNERS` file, otherwise the rule is inert.

## 5. Ruleset alternative (preferred where the plan supports it)

```sh
REPO=faezemohades/svger-cli

# NON-EXECUTABLE TEMPLATE — admin must review and confirm plan support first
gh api -X POST "repos/$REPO/rulesets" \
  --input - <<'JSON'
{
  "name": "main-protection",
  "target": "branch",
  "enforcement": "active",
  "bypass_actors": [],
  "conditions": { "ref_name": { "include": ["refs/heads/main"], "exclude": [] } },
  "rules": [
    { "type": "pull_request",
      "parameters": {
        "required_approving_review_count": 1,
        "dismiss_stale_reviews_on_push": true,
        "require_code_owner_review": true,
        "require_last_push_approval": true,
        "required_review_thread_resolution": true
      } },
    { "type": "required_status_checks",
      "parameters": {
        "strict_required_status_checks_policy": true,
        "required_status_checks": [
          { "context": "Build Validation - Real Engine Qualification" },
          { "context": "TypeScript 5.6.3" },
          { "context": "TypeScript 5.9.3" },
          { "context": "Legacy compatibility - Ubuntu / Node.js 18.17.0 (EOL)" },
          { "context": "Platform - macos-latest / Node.js 22.x" },
          { "context": "Platform - macos-latest / Node.js 24.x" },
          { "context": "Current-smoke - ubuntu-latest / Node.js 26.x" },
          { "context": "Current-smoke - macos-latest / Node.js 26.x" }
        ]
      } },
    { "type": "deletion" },
    { "type": "non_fast_forward" }
  ]
}
JSON
```

Notes on this payload **[VERIFIED against GitHub OpenAPI]**:
- Top-level required: `name`, `enforcement`; `enforcement` enum includes `active`.
- `bypass_actors: []` expresses the no-bypass intent; whether it is honored as expected
  depends on the repository plan and rule type **[PENDING admin]**.
- `pull_request` rule parameters require: `required_approving_review_count`,
  `dismiss_stale_reviews_on_push`, `require_code_owner_review`, `require_last_push_approval`,
  `required_review_thread_resolution` (all present above).
- `required_status_checks` rule parameters require: `strict_required_status_checks_policy`
  and `required_status_checks`; each item requires a `context` (optional `integration_id`).
- `deletion` and `non_fast_forward` rules take no parameters.
- Code Owners policy is defined **explicitly** via `require_code_owner_review: true` rather
  than relying on defaults.

## 6. Repository-level toggle — template (documentation only)

```sh
REPO=faezemohades/svger-cli
# NON-EXECUTABLE TEMPLATE — do not run as part of this documentation task
gh api -X PATCH "repos/$REPO" -F allow_auto_merge=false
```

`-F` is required for a typed boolean; `-f` would send the string `"false"` **[VERIFIED
from `gh api --help`]**. This command is documentation only and was **not executed**.

## 7. Process control — review-before-merge (manual)

Branch protection enforces automated checks and approvals, but **cannot** require a
specific acceptance comment containing an exact SHA. That step is a **manual process
control** until a dedicated automated status check implements it. Conversation
resolution alone does **not** enforce this rule.

1. Open the corrective PR as a **Draft**.
2. Complete the independent technical review.
3. Record the accepted **exact SHA** and an explicit verdict (`ACCEPTED` /
   `CHANGES REQUIRED`) in a comment.
4. Mark the PR **Ready for review** only after acceptance.
5. Require re-acceptance if the head SHA changes after acceptance.
6. Permit merge only after required GitHub checks and independent approvals are satisfied.
7. Record the resulting merge commit in the acceptance ledger.

## 8. Roadmap — promote failing gates to required (Strategy B)

Once each open item in the exception record §8 is fixed, add its check to the required
set. Do not remove any existing required check. Promotion checklist:

- [ ] Standalone Windows recovery (`Platform - windows-latest ...`, `Current-smoke - windows-latest ...`)
- [ ] Governance Policy (`Full - ubuntu-latest ...`)
- [ ] Security Audit
- [ ] TypeScript 7
- [ ] Visual Diff (or explicitly mark optional with rationale)

## 9. Verification plan

After an administrator activates controls (executed later by the admin, not in this task):

| Scenario | Expected result |
|----------|-----------------|
| PR with a failing required check | Merge blocked until the check passes |
| PR with all checks passing but no independent approval | Merge blocked (1 approval required) |
| Stale approval after a new commit is pushed | Prior approval dismissed; re-review required |
| Approval of last push missing (`require_last_push_approval`) | Merge blocked |
| Direct `git push` to `main` | Rejected by the pull-request requirement (`enforce_admins` / ruleset `pull_request` rule) |
| Force push (`git push --force`) to `main` | Rejected by `non_fast_forward` / `allow_force_pushes: false` |
| Attempted bypass by non-admin | Blocked (attempt recorded in the audit/security log, if available to the reviewer) |
| `gh api repos/$REPO/branches/main` after activation | `protected: true` with the required checks present |

Confirm the *effective* state after activation:

```sh
gh api "repos/faezemohades/svger-cli/branches/main" --jq '.protected'
gh api "repos/faezemohades/svger-cli/rulesets" --jq '.[].name'   # if rulesets were used
```

No destructive tests or throwaway PRs are created during this documentation task.

## 10. Items awaiting administrator confirmation

- [PENDING] Fresh required-check context list re-derived from a completed run (§4 step 1);
  confirm each is green, stable, unambiguous, and runs on PRs to `main`.
- [PENDING] Trusted source application for each required check (`integration_id`, if used).
- [PENDING] Whether the repository plan supports all ruleset features used
  (`bypass_actors: []`, `require_last_push_approval`, `required_review_thread_resolution`).
- [PENDING] Presence/absence of a `CODEOWNERS` file (affects `require_code_owner_reviews`).
- [PENDING] Historical protection/ruleset state at merge time (exception record §4.2) and
  audit-log review.
- [PENDING] Administrator permission to run the `gh api` commands in §4–§6.

---

## Approval

| Role | Name | Action | Date |
|------|------|--------|------|
| Maintainer (adopt Strategy A) | _pending_ | | |
| Administrator (apply protection / ruleset) | _pending_ | | |
