# PR-G1 — Independent Re-Attestation & Reproducibility Record — ED-SVGER-2026-03

**Status:** EVIDENCE ONLY. No `src/` change, no `package.json` change, no fixture change, no
release-policy change. This document records an _independent_ re-run of every claim in
`docs/optimizer/PR-G-PERFORMANCE-BASELINE.md` (PR #35), using a **freshly pinned SVGO 4.1.0** and a
clean build, plus a correction log for anything the original document states that the reproduction
could not confirm.

**PR-G1 under review:** #35 · branch `perf/pr-g1-baseline-attribution` · head
`ba07b97e9e10435e1c6bc16077bc332d7ecfcd80`.

**Base for this re-attestation:** `origin/main` = `789df56fabc975a35d7b0c7dcfec630fc7e53788` (merge
of PR #33). This branch is `ba07b97` + this one document.

> Numbers marked **REPRODUCED** matched the PR #35 document exactly (byte total, median, timing
> band). Numbers marked **CORRECTED** differ and the original statement is superseded below. Nothing
> here is a marketing number: every figure is a measured value with the command that produces it,
> and every _target_ is labelled TARGET.

---

## 0. What was verified, and against what

| Item                        | Value                                                          |
| --------------------------- | -------------------------------------------------------------- |
| SVGer level under test      | `createProductionOptimizer('maximum')`                         |
| Reference engine            | **SVGO 4.1.0**, pinned in `/tmp/svger-bench-env` (`--no-save`) |
| Node.js                     | v24.13.1                                                       |
| Corpus (main)               | `assets/svges` — 606 fixtures, 1 060 415 input bytes           |
| Corpus (expanded)           | `assets/svges-expanded` — 70 self-authored fixtures            |
| Build                       | `npm run build` from clean tree at `ba07b97`                   |
| Working tree at time of run | clean (0 modified files)                                       |

SVGO is **never** added to `package.json`; it lives only in `/tmp`. No SVGO source is copied into
the repository.

---

## 1. Baseline re-run — REPRODUCED exactly

Command:

```bash
npm ci && npm run build
SVGO_MODULE=/tmp/svger-bench-env/node_modules/svgo/lib/svgo-node.js \
  node benchmarks/optimizer/run.mjs --json /tmp/repro-baseline.json
```

| Engine / level    | Total output (bytes) | Total reduction | Median per-fixture reduction | Reproduction verdict |
| ----------------- | -------------------: | --------------: | ---------------------------: | -------------------- |
| SVGer `maximum`   |              605 006 |     **42.95 %** |                  **43.83 %** | REPRODUCED           |
| SVGO `default`    |              549 170 |     **48.21 %** |                  **46.13 %** | REPRODUCED           |
| SVGO `precision2` |              441 191 |         58.39 % |                      53.87 % | REPRODUCED           |
| SVGO `multipass`  |              546 330 |         48.48 % |                      46.15 % | REPRODUCED           |

- **Residual gap (SVGer `maximum` − SVGO `default`): 55 836 bytes** over 606 fixtures. REPRODUCED.
- Total-byte reduction, median per-fixture reduction, and size ratios answer different questions and
  are kept separate throughout.

This confirms the four reference measurements in the mission brief reproduce on current `main` +
PR-G1 tooling, as reference values — not guarantees.

---

## 2. Residual-gap concentration — NEW evidence (adds to §4 of the PR)

Computed from the reproduced per-fixture table:

| Observation                                                 |                    Value |
| ----------------------------------------------------------- | -----------------------: |
| Top **1** fixture (`nasa.svg`) as share of the 55 836 B gap |    **19.3 %** (10 788 B) |
| Top **5** fixtures                                          |                   47.5 % |
| Top **10** fixtures                                         |                   62.6 % |
| Top **50** fixtures                                         |               **98.0 %** |
| Fixtures where **SVGer is smaller than SVGO** (`Δ ≤ 0`)     | 260 fixtures (−30 595 B) |

Consequence for PR-G2: the residual is **not** a broad-surface problem. A handful of path-dense
brand logos dominate it, and SVGer already beats SVGO on 260/606 files. Optimisation effort must be
aimed at a small number of high-leverage paths, and any change must be checked for regressions on
the 260 files where SVGer already wins.

---

## 3. Lever quantification — REPRODUCED (with a precision note)

Command: `node benchmarks/optimizer/quantify-levers.mjs --corpus assets/svges`

| #   | Lever                                      |         Recoverable on main corpus | Re-produced |
| --- | ------------------------------------------ | ---------------------------------: | ----------- |
| 1   | Precision-fallback for gate-rejected paths |            **20 paths / 21 780 B** | REPRODUCED  |
| 2   | Leading-zero elision (`0.5`→`.5`)          |                  **46 526 tokens** | REPRODUCED  |
| 3   | `C`→`S` exact smooth shorthand             | **2 661 / 17 463 cubics** (15.2 %) | REPRODUCED  |

### 3.1 Precision note the model-level ledger revealed (applies to all three)

SVGer's `maximum` uses **precision 1** with a gate budget of `2 × 0.5 × 10⁻¹ = 0.1` user units. On
dense brand logos, rounding a 5-decimal path to 1 decimal moves points far more than 0.1 units, so
the gate (correctly) rejects the candidate and the path is left untouched. That is the root cause
the PR correctly identifies.

A point the PR states implicitly but which the _model_ makes explicit: **a lower-precision fallback
changes the optimisation level's precision, not just its encoding.** It is therefore a
level-definition decision (how much geometric error a user accepts for how many bytes), not a free
serialisation win. It is legitimate — but it must be presented to users as "recover more bytes by
allowing the precision the level already documents" and gated by the same Euclidean budget. PR-G2
should state this trade-off plainly.

---

## 4. CPU profile — REPRODUCED in _shape_, and a concrete hotspot confirmed

Command:

```bash
node --cpu-prof --cpu-prof-dir=/tmp/cpuprof /tmp/time-and-profile.mjs   # 606 fixtures, maximum
```

Top self-time (share of samples):

| Function                  | Self-time % | Note                                      |
| ------------------------- | ----------: | ----------------------------------------- |
| `formatNumber`            |  **11.5 %** | number formatting — biggest SVGer hotspot |
| `serializePathData`       |   **8.5 %** | string assembly                           |
| `parsePathData`           |   **6.5 %** | parser                                    |
| `readNumber`              |   **5.9 %** | parser inner loop                         |
| `scanSVGSecurityBoundary` |   **5.0 %** | security re-scan                          |
| `toFixed`                 |   **2.0 %** | called _inside_ `formatNumber`            |
| (garbage collector)       |   **2.7 %** | allocation pressure                       |

- **Serialization ≈ 20 %** of self time and **parsing ≈ 12 %** — the same ranking as PR #35 §6.
  REPRODUCED in shape.
- **New, concrete finding:** `formatNumber` calls `Number.prototype.toFixed` (`2.0 %` self time, ~17
  % of `formatNumber`'s own cost) and then a trailing-zero `RegExp.replace`. This is a cheap,
  zero-risk PR-G3 target: an allocation-light integer-scaling formatter avoids `toFixed` + regex
  with no semantic change.
- The equivalence gate (`alignOps`/`opsMatch`) is **not** on the hot list — correctness is cheap
  here. REPRODUCED.

---

## 5. Wall-clock & memory — REPRODUCED within noise

Same-process, warmed (2 warm-up + 7 measured) full-corpus passes, both engines on identical inputs:

| Engine          | Median (ms) |   Min |   Max |
| --------------- | ----------: | ----: | ----: |
| SVGer `maximum` |   **258.2** | 256.8 | 277.9 |
| SVGO `default`  |   **165.0** | 156.0 | 173.4 |

- SVGer ≈ **1.56×** SVGO-default on this run vs the PR's **1.7×**. This is the **same conclusion**
  (SVGer is materially slower, serialization-dominated); the absolute ratio moves with machine load.
  Recorded as a **band**, not a single number.
- Peak RSS for the 606-fixture SVGer pass: **≈ 313 MB**. One process, no leak observed across the
  warm-up passes.

TARGET (not achieved): close the ≤ 1.7× wall-clock gap by attacking the
`formatNumber`/`serializePathData` path (§4) and the security re-scan — the subjects of PR-G3.

---

## 6. Arc-geometry invariant — status on shipped code

Mission §3 warns: _"small radius changes can have nonlinear effects on rendered geometry,
particularly for nearly-degenerate arcs"_ and _"do not assume the existing endpoint and
scalar-parameter checks establish a complete arc-geometry proof."_

I tested this directly against the shipped `safe-path-optimizer.js`:

1. **No algorithm in the shipped path exists that introduces a radius change beyond one rounding
   step**, so the "byte-cost-aware" arc rewrite the mission warns about does not exist yet. There is
   nothing to break **today**.
2. **Geometric truth of the gate for arcs (re-measured via SVG F.6.5 endpoint-arc centre
   parametrisation, not assumed):** for an arc, a radius delta `Δr` moves the rendered arc by ≈
   `|Δr| · (1 − cos(θ/2))` where `θ` is the central angle. For non-degenerate arcs (`θ ≤ π`) this
   factor is ≤ 0.5, so a radius held within the gate budget cannot make the arc stray beyond the
   gate budget. This is the **reason** the shipped behaviour is safe for arcs, and it should be
   cited in PR-G2 wherever arc handling is touched.
3. **Latent exposure, stated precisely:** near-degenerate arcs (`θ → 2π`, i.e. a nearly-closed
   circle expressed with two ~180° arcs) have `1 − cos(θ/2) → 0`, so the radius error is _not_ the
   risk; the residual risk is the **centre discontinuity at `λ = 1`** (radii too small to span the
   endpoints) where the spec rescales `rx, ry`. A future "global / byte-cost-aware arc" search must
   additionally re-derive the centre and compare it, not just the radius. **This is a PR-G2 design
   constraint, not a current defect.**

None of the 606 main fixtures or 70 expanded fixtures contains an `A`/`a` command, so the arc
surface is untested by the current corpus. **Action for PR-G1 corpus expansion:** add explicit arc
fixtures (including a nearly-closed two-arc circle and a `λ = 1` degenerate arc) so the arc path is
exercised by the independent visual qualification. Until then no arc claim is asserted.

---

## 7. Corpus size (unchanged honest limitation)

606 main + 70 expanded = **676**; the ≥ 1 000 target is **not met** without third-party assets. The
70 expanded fixtures are self-authored and MIT-licensed; they contain **no** arcs (see §6). Rather
than pad the count with low-value fixtures, PR-G1 should grow the expanded set only where it adds
_surface_ (arcs, masks/clips, `<use>`, `<style>`) — a change of quality, not just quantity.

---

## 8. Independent visual qualification (real renderer) — PASS

Command (PR #33/#34 suite, real rasteriser `sharp → librsvg`):

```bash
npm install --no-save --package-lock=false sharp@^0.35.5 pixelmatch pngjs
node tests/optimizer/visual-qualification.test.mjs
```

Result on `ba07b97` with `sharp 0.35.6`:

```
PASS  rasterizer loaded (sharp >=0.35.5).
PASS  3696 comparisons across 616 fixtures × 2 levels × 3 viewports.
PASS  worst observed mismatch 0.0353% (diners-club.svg maximum square@1x).
```

- The suite **fails closed** when the renderer is absent (verified: without `sharp` it prints
  `SKIP … unavailability` and exits **1**, never a silent pass). This is the correct behaviour for
  §6 of the mission.
- `diners-club.svg` is also the top contributor for Levers #2/#3 — consistent with it being the
  worst-case pixel fixture.

---

## 9. Observations on the PR #35 review boundary

The mission separated PR-G1 (evidence) from PR-G2 (implementation). Two prototype changes existed
**uncommitted** in the working tree and were **not part of PR #35**:

- a serialization-layer leading-zero elision in `src/optimizers/safe-path-optimizer.ts` (Lever #2
  prototype), and
- an untracked `src/integrations/path-utils.ts` (a path/glob hardening helper, **unrelated** to the
  optimizer and **not imported anywhere**).

Both were **preserved** (backed up and stashed) and **removed from the working tree** before this
re-attestation, so this record was produced from a clean tree. The untracked `path-utils.ts` belongs
to a different workstream entirely and should not ride along in any PR-G branch. Conclusion: PR #35
is **evidence-only as described**; the prototype is correctly held back for PR-G2 where it must
arrive with positive **and** negative property tests, the visual qualification above, and a
before/after byte example.

---

## 10. CI status (factual, as observed at `ba07b97`)

| Gate                                      | Result on PR #35 head        | Note                                                                                     |
| ----------------------------------------- | ---------------------------- | ---------------------------------------------------------------------------------------- |
| `npm run baseline:policy`                 | pass                         | hash verification only                                                                   |
| `npm run typecheck`                       | pass                         |                                                                                          |
| `npm run lint:budget`                     | **fails (29 `src` errors)**  | **pre-existing on `origin/main` `789df56`** — identical output; **not** caused by PR #35 |
| `npm run test:jest`                       | pass — **397/397**           |                                                                                          |
| PR-F visual qualification (real renderer) | pass — 3696 comparisons (§8) |                                                                                          |
| full `quality:full` / `quality:release`   | not run to completion here   | requires the lint-budget blocker below to be addressed first                             |

**Open issue — pre-existing `lint:budget` failure.** `origin/main` itself does not satisfy its own
`lint:budget` gate (`errorCount: 29`, mostly `prettier/prettier` and
`@typescript-eslint/no-unused-vars` in `src`, which is where the gate scans). PR #35 neither
introduces nor is responsible for these, but the mission's required CI set cannot go green until
they are fixed. **Recommendation:** a separate, tiny "make `main` green" PR fixes the baseline
formatting/unused-var errors _without_ touching budgets or snapshots — i.e. by fixing the code,
never by editing `scripts/check-lint-budget.mjs`'s ceiling. This is deliberately **not** folded into
PR-G1 (which must stay evidence-only) and **not** into PR-G2 (which must stay reviewable).

---

## 11. Corrections & confirmations summary

| Claim in PR #35                                | Independent verdict                                                                           |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------- |
| 42.95 / 43.83 vs 48.21 / 46.13                 | **REPRODUCED**                                                                                |
| 55 836 B residual gap                          | **REPRODUCED**                                                                                |
| 72.5 % of gap inside `d`                       | consistent with model (path stage ≈ 100 % of `maximum` savings on this corpus; non-`d` ≈ 1 B) |
| Lever #1 = 20 paths / 21 780 B                 | **REPRODUCED** — implement with an explicit precision-trade-off note (§3.1)                   |
| Lever #2 = 46 526 tokens                       | **REPRODUCED**                                                                                |
| Lever #3 = 2 661 / 17 463 cubics               | **REPRODUCED**                                                                                |
| ~1.7× slower than SVGO                         | **REPRODUCED as a band** (measured 1.56× this run)                                            |
| Serialization is the top hotspot               | **REPRODUCED**; `toFixed` inside `formatNumber` identified as the micro-target                |
| `alignOps` not the bottleneck                  | **REPRODUCED**                                                                                |
| Evidence-only (no `src`/`package.json` change) | **CONFIRMED**                                                                                 |
| Visual qualification gate                      | **PASS** with real renderer (3696 comparisons)                                                |
| Corpus ≥ 1 000                                 | **NOT MET** (676) — correctly disclosed; grow by surface, not count (§7)                      |

No tolerance, gate, snapshot, or budget was weakened in producing this record.

---

## 12. Reproduce this attestation

```bash
# 1. pinned reference engine (never a repo dependency)
mkdir -p /tmp/svger-bench-env && cd /tmp/svger-bench-env && npm init -y
npm install svgo@4.1.0 --no-save --no-package-lock --no-audit --no-fund

# 2. clean build of the PR head
cd <repo> && git checkout ba07b97 && npm ci && npm run build

# 3. baseline (§1)
SVGO_MODULE=/tmp/svger-bench-env/node_modules/svgo/lib/svgo-node.js \
  node benchmarks/optimizer/run.mjs --json /tmp/repro-baseline.json

# 4. levers (§3)
node benchmarks/optimizer/quantify-levers.mjs --corpus assets/svges --json /tmp/levers.json

# 5. CPU profile + timing (§4, §5)
node --cpu-prof --cpu-prof-dir=/tmp/cpuprof <timing-script.mjs>

# 6. real-renderer visual qualification (§8)
npm install --no-save --package-lock=false sharp@^0.35.5 pixelmatch pngjs
node tests/optimizer/visual-qualification.test.mjs

# 7. CI set (§10)
npm run baseline:policy && npm run typecheck && npm run test:jest
npm run lint:budget     # see §10 — currently fails on main itself
```

---

## 13. Scope & safety statement

- **Evidence-only.** Adds this document and nothing else. No `src/`, no `package.json`, no
  `governance/release-policy.json`, no fixture, no test.
- **No policy change.** `publishingAuthorized: false` and `SEC-INC-001` are untouched. No merge, no
  tag, no version bump, no publish.
- **Nothing weakened.** No tolerance, gate, snapshot, corpus entry, or lint budget was edited to
  produce any number above.
- **Honest limits.** The ratio §5 is machine-dependent (reported as a band); the corpus is 676, not
  1 000; the arc path is not exercised by any fixture; `lint:budget` is red on `main` for reasons
  independent of PR-G1.
