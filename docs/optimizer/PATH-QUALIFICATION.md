# Path Module Qualification — ED-SVGER-2026-03 PR-B

**Status:** VERIFIED (evidence-based; measured against `src/optimizers/path-*`.
**Base:** `main` @ `8206e13` (the PR-A audit/baseline commit)
**Date:** 2026-11-30
**Scope:** qualification only. **No production wiring.** `pathOptimizationStage`
remains OFF; the optimizer pipeline is unchanged.

This document is the verdict of qualifying the SVG path modules before they are
ever allowed into the production optimizer. It complements
`ARCHITECTURE-AUDIT.md` §3.3 ("path parser is not qualified") and
`SVGO-4-BASELINE.md` (path-data optimization is ~90 % of the achievable
reduction — hence the urgency to qualify it safely).

---

## 0. Headline verdict

> **The path modules are NOT yet fit to gate production optimization.**
> Qualification uncovered **six distinct defects**, two of which are
> **security-relevant** (a denial-of-service infinite loop and lossy
> serialisation that corrupts geometry). The core *parser* is largely sound for
> the coordinate-bearing commands, but the *serializer* is unsafe and the
> close-path handling is incomplete.

**Do not wire `pathOptimizationStage` until the P0 defects in §2 are fixed and
the `.failing` tests in §4 are promoted to passing.**

---

## 1. How the modules were qualified

The suite `src/__tests__/path-qualification.test.ts` supplies what was missing:
grammar coverage, `parse → serialize → parse` round-trip checks, independent
geometry resolution, a deterministic property test, shortener structural checks,
and a cross-check against the security scanner's admitted document.

Two conventions are used:

- **Normal `it(...)`** — asserts behaviour that works today and must not regress.
- **`it.failing(...)`** — asserts the *correct* contract for an invariant that
  currently fails. The suite stays green while the defect exists, but flips RED
  the instant the defect is fixed, forcing promotion to a normal test.

Current result: **26 / 26 pass** (the `.failing` blocks pass *by failing as
expected*).

Run:

```sh
npx jest src/__tests__/path-qualification.test.ts
```

---

## 2. Defect register

Severity: **P0** = must fix before wiring / security-relevant; **P1** = fix
before enabling non-path-dependent stages that rely on it.

### D1 — Serializer corrupts integers ending in zero (P0, data loss)

`serializePath` trims with `/\.?0+$/`, which strips trailing zeros from
**integers**, not just fractional parts.

| Input `d` | Parsed (correct) | Serialized (wrong) |
|---|---|---|
| `M10 20L30 40` | `M:[10,20] L:[30,40]` | `M1 2L3 4` |
| `M100 200` | `M:[100,200]` | `M1 2` |
| `M1000 2000` | `M:[1000,2000]` | `M1 2` |
| `M-10-20L-30-40` | `M:[-10,-20] L:[-30,-40]` | `M-1-2L-3-4` |

Any coordinate that is a multiple of ten is silently corrupted. This is the most
dangerous defect: it produces *valid-looking but wrong* geometry.

### D2 — Serializer corrupts elliptical arcs (P0, data loss)

The same trailing-zero trim erases arc values that are `0` (rotation, large-arc
flag, sweep flag) and even erases the `M` coordinates when they are `0`.

- `M0 0A5 5 0 1 0 9 9` → `"M A5 5  1  9 9"` — invalid: the `M` lost its
  coordinates and two arc parameters vanished. The parser is correct; only
  serialisation is broken.

### D3 — Dot-separated decimals are dropped entirely (P0, data loss)

A leading `.` used as the coordinate separator (`M1.5.5` means `x=1.5, y=0.5`)
is not tokenized; the whole command list is dropped (`[]`).

### D4 — `Z`/`z` is never emitted (P0, semantic loss)

The parse loop's `Z` branch does `continue` without pushing a command, so
close-path is silently discarded. `M0 0L10 10Z` parses to `[M, L]`. This loses
subpath-closure semantics and breaks any size model that counts the `Z` byte.

### D5 — `z`/`Z` followed by a number is an infinite loop / OOM (P0, DoS)

Because the `Z` branch does not advance the token index, a close-path followed
by any non-letter token loops forever, pushing `Z` commands until the heap is
exhausted:

- `M0 0z97 64` → **unbounded allocation / OOM / hang** (reproduced).

This is a **denial-of-service** class robustness defect: untrusted `d` data could
exhaust memory. It is *not* executed in the test suite (it would hang CI); see
`path-qualification.test.ts` §4.

### D6 — Shortener depends on the buggy serializer for size decisions (P1, latent)

`path-shortener.ts` compares candidate sizes with `serializePath`. Until D1/D2
are fixed, its "which is shorter" decisions are computed on corrupted strings,
so any geometry-preserving claim from the shortener is unproven. Structural
sanitation (merge / redundant-removal / L→H/V) works in isolation, but is not yet
cleared for production.

---

## 3. What DOES work (pinned by normal tests)

- Grammar: all 16 coordinate-bearing command letters parse; implicit repeated
  parameter sets; scientific notation; `-` and `,` separators; doubled commas.
- Round-trip for coordinates that do **not** end in zero and for fractional
  values.
- `toAbsolute` / `toRelative` endpoint geometry for a relative/absolute lineto.
- Elliptical-arc *parsing* (7 parameters in order).
- Property test: `parse → serialize → parse` never throws for 300 random
  coordinate-command paths (excluding close-path — see D5).
- Shortener structural behaviour in isolation (merge, zero-length removal,
  axis-aligned L→H/V).

---

## 4. Required follow-up (PR-C)

1. **Fix the serializer** (D1/D2): trim fractional zeros only when a decimal
   point is present; never strip trailing zeros from integer parts. This alone
   turns most of the `.failing` round-trip tests green.
2. **Fix close-path** (D4/D5): emit `Z`/`z` and always advance the token index,
   so close-path is preserved and the DoS loop is gone.
3. **Fix dot-separator tokenization** (D3).
4. **Promote** every `.failing` block to a normal `it(...)` once green — CI will
   fail if a fix is missing, and will fail again (requiring promotion) if a
   defect silently returns.
5. **Add raster/property equivalence** for the shortener before any wiring
   (D6), then wire `pathOptimizationStage` behind `balanced` with a per-path
   equivalence gate.
6. Only *then* revisit the SVGO-parity targets in `SVGO-4-BASELINE.md`.

---

## 5. Contrast with the security scanner (why this matters)

The security scanner (`src/security/svg-xml-safety.ts`,
`collectDocument: true`) preserves the raw `d` value **intact** — including
`>100` coordinates that the path serializer corrupts
(see `path-qualification.test.ts` §9). This confirms the audit's recommendation:
the **lossless source of truth is the admitted document's source spans**, not
the round-trip through `path-parser`/`path-shortener`. A future optimizer should
edit `d` byte-ranges in place and re-validate semantic equivalence, rather than
trusting the current serializer.

---

## 6. Non-goals (explicit)

- No optimizer rewrite; `pathOptimizationStage` **not** wired.
- No change to the parser/serializer source in this PR (defects are *pinned*,
  not fixed — fixing is PR-C).
- No change to security policy, Vite, SVGO integration, sealed baselines, or
  release governance (`publishingAuthorized: false`, `SEC-INC-001` unaffected).
- No runtime dependency added.

---

## 7. Reproduction

```sh
npx jest src/__tests__/path-qualification.test.ts            # 26/26 pass
# defect probes (outside the suite, since D5 hangs):
node -e "import('./dist/optimizers/path-parser.js').then(m=>{\
  console.log(m.serializePath(m.parsePath('M10 20L30 40').commands,3));});"
```
