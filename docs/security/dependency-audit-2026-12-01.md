# Dependency Security Remediation — 2026-12-01

**Scope:** Resolve the failing GitHub Security Audit on merged `main` with the
narrowest possible dependency change. Deliberately **separate** from the
optimizer work (ED-SVGER-2026-03 PR-F).

**Base:** `main` @ `fc5acc38648836c1fd188f9fbaa6046d2af3c60d`

---

## 1. Findings (from `npm audit --json`)

| package      | severity | reachability | range                | fix available |
| ------------ | -------- | ------------ | -------------------- | ------------- |
| cross-spawn  | critical | dev (transitive) | `>=7.0.0 <7.1.0` | **7.1.2** (same major) |
| minimatch    | moderate | dev (transitive) | `>=7.0.0 <11.0.1` | none within 9.x |
| svelte       | moderate | dev (direct)     | `<=5.55.6`           | 5.59.2 (semver-major) |
| typedoc      | moderate | dev (direct)     | `0.23.26 - 0.28.20`  | via minimatch |

The only **production** dependency is `@babel/parser`; **none** of the advisory
packages is shipped to consumers. All are development / transitive tooling.

## 2. Fix applied (critical)

`cross-spawn` 7.0.6 (critical, GHSA-ghv9-86vm-4v8m — Windows command injection
when spawning batch files) is pulled in transitively by `eslint@8.57.1` and
`jest` → `execa`. A same-major patched release (7.1.2) exists. Added a minimal
`overrides` entry:

```json
"overrides": {
  "cross-spawn": "^7.1.2"
}
```

`npm install` updated **only** the `cross-spawn` lockfile entry (7.0.6 → 7.1.2,
`dev: true` preserved). No other package changed.

Result: `npm audit --audit-level=high` now **exits 0** (was failing on the
critical). `cross-spawn@7.1.2` resolves everywhere (`npm ls cross-spawn`).

## 3. Moderate advisories — evaluated, not force-fixed

- **minimatch** (GHSA-g3hv-75wg-m249): advisory range `>=7.0.0 <11.0.1`.
  Our copies are `3.1.5` (already **outside** the range — not affected) and
  `9.0.9` (via `@typescript-eslint/typescript-estree`, `typedoc`). There is
  **no patched 9.x release**; the suggestion is to downgrade `typedoc` (older
  version) or force a major `minimatch@11` into transitive tooling. Both are
  breaking and risk the toolchain for a dev-only DoS advisory of low practical
  reachability (glob parsing of developer-controlled file paths). **Deferred.**
- **svelte** (multiple SSR/XSS advisories): `svelte@4.2.19` is a **dev**
  dependency used to qualify emitted Svelte components in tests; it is not
  shipped. Fix requires `svelte@5.59.2` (semver-major) — a breaking upgrade of
  the qualification target that belongs in a dedicated framework-upgrade PR.
  **Deferred**, documented here.
- **typedoc** (via minimatch): dev-only doc generator; same minimatch rationale.

## 4. Verification

- `npm ci` — succeeds (lockfile coherent).
- `npm run typecheck` — pass.
- `npm run lint:budget` — 0 errors.
- `npm run build` — pass.
- `npm run test:jest` — 393/393 pass.
- `npm run test:package` — package smoke pass.
- `npm audit --audit-level=high` — **exit 0**.

No CI checks were bypassed or weakened; `npm audit fix --force` was not used.
