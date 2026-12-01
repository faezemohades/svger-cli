# Geometry-Safe Path Optimization — ED-SVGER-2026-03 PR-C

**Status:** IMPLEMENTED (lossless-by-default; geometry-equivalence gated).
**Base:** `feat/optimizer-path-qualification` @ PR-B (`5e112f4`)
**Date:** 2026-12-01
**Scope:** introduce a from-scratch, geometry-safe path-data optimizer and wire
it into aggressive/maximum. **Legacy `path-parser.ts` / `path-shortener.ts` are
left untouched** and remain blocked (their defects are still pinned by the
`.failing` tests in `path-qualification.test.ts`).

This document records what PR-C ships, why it is safe, and the measured
before/after evidence. It complements `PATH-QUALIFICATION.md` (which explains
*why* the legacy modules could not be reused) and `SVGO-4-BASELINE.md`
(path-data is ~90 % of achievable reduction).

---

## 0. Headline result

> PR-C turns a **whitespace normalizer** into a **real optimizer**. On the
> 606-fixture `assets/svges` corpus median byte reduction moves from **0.00 %**
> to **27.48 % at `aggressive`** and **37.38 % at `maximum`**, with output that
> passes a re-parse + geometric-equivalence gate and a post-transform security
> re-scan. SVGO 4.1.0 `default` reaches 46.13 % on the same corpus.

| level        | before | after (PR-C) | SVGO 4.1.0 default |
| ------------ | -----: | -----------: | -----------------: |
| basic        |  0.00 % |       0.00 % |                  – |
| balanced     |  0.00 % |       0.00 % |                  – |
| aggressive   |  0.00 % |  **27.48 %** |                  – |
| maximum      |  0.00 % |  **37.38 %** |                  – |
| (SVGO)       |      – |            – |         **46.13 %** |

Evidence: `benchmarks/optimizer/results/pr-c.json` (per-fixture + summary).

---

## 1. What ships

### 1.1 `src/optimizers/safe-path-optimizer.ts` (new, pure)

Self-contained path parser + serializer that never reuses the legacy modules.
Public surface:

- `parsePathData(d, { maxTokens })` → structured segments. **Monotonic cursor**:
  every loop iteration consumes ≥1 token, so the closed-loop DoS that affects
  the legacy parser (defect **D6**) cannot occur here. On any parse failure it
  returns `null` (callers fall back — it never throws).
- `serializePathData(segments)` → canonical `d` string. Always emits `Z`
  (`z`) for close-path (**fixes D3** — legacy dropped `Z`).
- `formatNumber(n, precision)` — in `preserve` mode this is **shortest-exact**
  (round-trips to the same IEEE-754 double, scientific notation expanded to
  plain decimal). It is *never* `toFixed(17)`.
- `toAbsoluteSegments(segments)` — normalises relative → absolute for the
  equivalence check.
- `pathsEquivalent(a, b, { tolerance })` — resolves both paths to absolute
  coordinates and compares with a tolerance; **arc flags (large-arc, sweep) are
  compared exactly**, all other numbers within `tolerance` (0 in preserve mode).
- `optimizePathData(d, { precision, preservePrecision })` — candidate generator
  (absolute / relative / hybrid) → picks the **shortest** candidate that
  survives `parse → serialize → parse` **and** passes `pathsEquivalent`. Returns
  the shortest valid form, or the original `d` unchanged if none is safe.

### 1.2 `src/optimizers/safe-path-stage.ts` (new, SVG boundary)

`optimizePathsInSVG(svg, options)`:

1. Admits the source through `collectAdmittedSVGDocument` (**security scanner**,
   not the lossy DOM tree).
2. Locates each `<path d="…">` via the attribute **`valueSpan`** added in PR-C
   (§1.4) and edits **in place, right-to-left**, so offsets stay valid and no
   attribute re-ordering/reserving occurs.
3. Re-runs `scanSVGSecurityBoundary` on the result; if the transformed output
   contains *any* new finding, the stage **refuses** and returns the original.
4. Returns `{ svg, pathsChanged, bytesSaved, changed, fallbackReason }`.
   **Never throws** — a failure means "leave the input untouched".

Default: `preservePrecision: true` (lossless).

### 1.3 `src/optimizers/production-optimizer.ts` (new, shared wiring)

`registerStandardStages(optimizer, level)` + `createProductionOptimizer(level)`
are the **single authoritative stage list**. Both `SVGProcessor.createOptimizer`
(production) and `benchmarks/optimizer/run.mjs` now call
`createProductionOptimizer` — eliminating the A3 benchmark/production
divergence risk (benchmark can no longer silently measure a different pipeline
than what ships).

Stage list by level:

| level      | stages                                             |
| ---------- | -------------------------------------------------- |
| none       | (none)                                             |
| basic      | basic-cleaning                                     |
| balanced   | basic-cleaning, numeric                            |
| aggressive | basic-cleaning, numeric, **safe-path (p=2)**       |
| maximum    | basic-cleaning, numeric, **safe-path (p=1)**       |

### 1.4 Security scanner additions (additive only)

- `SVGXMLAttribute.valueSpan?: [start, end]` and `valueQuote?: '"' | "'"`
  populated in `svg-xml-safety.ts`; surfaced on `AdmittedSVGAttribute` in
  `input-safety.ts`. This lets the stage edit the exact `d` value **without**
  re-serialising the whole document (which would be lossy / reorder attributes).

No existing scanner behaviour changed; the fields are optional.

---

## 2. Why `balanced` is NOT wired (deliberate)

`safe-path` is gated to **aggressive / maximum only**. `balanced` keeps **0 %
path reduction**.

Reason: the sealed test `tests/phase0/svg-semantic-preservation.test.mjs`
requires `d="M0 0 L10.12345 20.98765"` to be preserved **byte-exact** at
`balanced`. Even a *lossless* separator/whitespace tightening (e.g.
`M0 0L10…`) changes those bytes. The mandate says do not change the
compatibility meaning of existing levels without a compatibility review, and do
not weaken sealed baselines.

**To enable lossless path optimization at `balanced`** requires an explicit
compatibility decision that the "semantic preservation" baseline means
*geometric* equivalence, not *byte* equivalence. That decision is out of scope
for PR-C and is deferred. The lossless machinery already exists
(`preservePrecision: true`); only the level gate needs to move.

---

## 3. Defect fixes (vs PR-B / legacy)

| Defect | Legacy behaviour                                   | PR-C behaviour                                                                 |
| ------ | -------------------------------------------------- | ------------------------------------------------------------------------------ |
| D1     | trailing-zero trim corrupts integers (`10`→`1`)    | shortest-exact formatter never strips significant zeros                          |
| D2     | dot-decimals (`.5`) dropped                        | parsed/serialised correctly                                                      |
| D3     | `Z` never emitted                                  | `serializePathData` always emits `z`                                             |
| D5     | precision rounding could change geometry           | rounding is **equivalence-gated** — rejected candidate falls back to original   |
| D6     | `Z`+number infinite loop (DoS)                     | monotonic-cursor parser; guaranteed termination, token-budget capped            |

(The legacy modules themselves are unchanged; these are properties of the new
module and are covered by `safe-path-optimizer.test.ts`.)

---

## 4. Safety properties (invariants)

1. **Never longer.** Candidate selection only returns a form ≤ the input length,
   else the original `d` is kept.
2. **Never lossy by default.** `preservePrecision: true` ⇒ equivalence tolerance
   is 0 and numbers are shortest-exact.
3. **Aggressive rounding is gated.** At `precision` 2/1 the rounded candidate is
   accepted only if it still passes `pathsEquivalent` within tolerance; otherwise
   the original is kept. Rounding can therefore never silently move a vertex
   beyond tolerance *and* be emitted — the gate is the last word.
4. **Additive semantics only.** The stage edits `<path d>` values in place; it
   does not restructure the document.
5. **Security re-scan.** Any output with a new scanner finding is rejected.
6. **Never throws.** Parse failure, budget exhaustion, or scan rejection ⇒
   no-op (`changed: false`).

---

## 5. Test coverage

- `src/__tests__/safe-path-optimizer.test.ts` — **23 tests**: grammar,
  round-trip, D1–D6 regression, formatter (incl. scientific-notation expand),
  equivalence (arc-flag exactness), candidate selection, monotonic termination.
- `src/__tests__/safe-path-stage.test.ts` — **10 tests**: in-place edit, no-op on
  unsafe input, security re-scan refusal, byte accounting, relative/absolute
  selection, never-throws.
- Legacy defect pins remain in `src/__tests__/path-qualification.test.ts`
  (26 tests, `.failing` xfail blocks) — intentionally **not** deleted.

Full suite: **355 tests / 27 suites pass**. `tsc --noEmit` clean. `npm run
build` succeeds. Phase-0 sealed suites (semantic-preservation, security corpus,
visual-equivalence, etc.) all pass.

---

## 6. Evidence / reproduction

```sh
# 1. Build (benchmark loads dist/*)
npm run build

# 2. Isolated SVGO 4.1.0 (NOT a project dependency)
mkdir -p /tmp/svger-bench-env && (cd /tmp/svger-bench-env && npm init -y && npm i svgo@4.1.0)

# 3. Benchmark — uses createProductionOptimizer (same wiring as production)
node benchmarks/optimizer/run.mjs --json benchmarks/optimizer/results/pr-c.json
```

`meta.svgerWiring` in the JSON records
`createProductionOptimizer (basic + numeric + safe-path @ aggressive/maximum)`,
so the measured pipeline is provably the shipped one.

---

## 7. Limitations / not claimed

- **Not SVGO parity.** `maximum` (37.38 %) is below SVGO default (46.13 %).
  Remaining gap is mostly SVGO's `convertPathData` relative-command rewriting,
  arc→curve conversion, and additional structural optimizations not yet built.
  No parity is claimed; the number is measured, not assumed.
- **`balanced` still 0 %** on paths (see §2) — known, deliberate.
- **Precision rounding** is heuristic + gated; worst-case it no-ops per path.
- **Arc flag exactness** means some conversion opportunities are skipped
  (conservative).

---

## 8. Rollback

Fully additive. To revert: remove `safe-path` from
`src/optimizers/production-optimizer.ts` for the affected levels (or lower the
gate), and restore the previous `loadSvger` body in
`benchmarks/optimizer/run.mjs`. The legacy optimizer path is intact; no sealed
baseline was modified.

---

## 9. Security / release posture (unchanged)

`publishingAuthorized: false`; SEC-INC-001 remains the release blocker. No
tag/release/publish in this PR. SVGO remains a **benchmark-only**, external
dependency (installed under `/tmp`), never a runtime/project dependency.
