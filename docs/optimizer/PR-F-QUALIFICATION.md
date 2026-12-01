# PR-F Final Qualification — ED-SVGER-2026-03

**Status:** QUALIFIED — GO for human review (no merge / release authorized here).
**Branch:** `feat/optimizer-path-gap-closure` @ `edbd2896c59769cea19ff70952414c1bfeebe333`
**Base `main`:** `fc5acc38648836c1fd188f9fbaa6046d2af3c60d`
**Date:** 2026-12-01
**Complements:** `PATH-DATA-GAP-CLOSURE.md` (implementation), `PATH-OPTIMIZATION.md`
(PR-C), `PATH-DEEPENING.md` (PR-D), `ATTRIBUTE-CLEANUP.md` (PR-E).

> **Release posture unchanged.** `publishingAuthorized: false`; `SEC-INC-001`
> (exposed npm/GitHub tokens) remains the release blocker. No merge, tag,
> version bump, or publish is performed by this qualification. PR #32 and PR #33
> are **not** merged — they require human authorization.

---

## 1. PR ordering / rebase readiness

| PR | Purpose | State at qualification |
| -- | ------- | ---------------------- |
| **#32** | `overrides.cross-spawn@^7.1.2` — fixes critical GHSA-ghv9-86vm-4v8m | OPEN, MERGEABLE, 19/19 checks green |
| **#33** | PR-F optimizer path-gap closure (this) | OPEN @ `edbd289`, 17/18 checks green |

The **only** failing check on PR #33 is **Security Audit**, caused by the
pre-existing critical `cross-spawn` (7.0.0–7.0.6, GHSA-ghv9-86vm-4v8m) plus 8
moderate advisories — all inherited from `main`, none introduced by PR-F. PR-F's
diff does not touch `package.json`/`package-lock.json`, so it cannot change
advisories.

**Recommended order for the human reviewer:** land **#32 first** (it clears the
Security Audit blocker). Then refresh **#33** onto the updated `main`, resolve
any lockfile conflict *without* dropping optimizer changes, and confirm the
Security Audit job goes green. PR-F was verified against `main@fc5acc3`; the
rebase is mechanical because the file sets are disjoint (PR #32 touches only
the lockfile/overrides).

---

## 2. Independent real-renderer visual qualification

### 2.1 Why a new suite

The sealed Phase-0 suite `tests/phase0/svg-visual-equivalence.test.mjs` is left
**untouched** (sealed). It *self-skips* (`exit 0`) when the rasterizer is
absent, which is not a proof of correctness. This task adds an independent suite
that uses a **real renderer** (sharp → librsvg), never a mock, and **fails
closed** if the renderer is missing.

### 2.2 Suite

- **File:** `tests/optimizer/visual-qualification.test.mjs`
- **Renderer:** real `sharp` (≥0.35.5 floor enforced by
  `assertRasterizerCompatibility`) + `pixelmatch` + `pngjs`, loaded via the
  production `compareVisually` path — **not** a mock.
- **Fail-closed:** if the rasterizer is unavailable/below floor, the suite prints
  an explicit `SKIP …` line and `process.exit(1)`. Verified: exit code **1** with
  `DEPENDENCY_UNAVAILABLE`. A skipped run is therefore **not** a pass.

### 2.3 Coverage

- **All 606 corpus fixtures** (`assets/svges`) at **AGGRESSIVE** (precision 2)
  and **MAXIMUM** (precision 1) — the two levels where the safe-path gate edits
  `d`.
- **10 adversarial fixtures** targeting the geometry gate: elliptical arcs,
  near-degenerate radii, arc flags / rotated ellipses, long relative sequences,
  cubic/quadratic curves + smooth reflection, closed subpaths (fill-rule /
  winding), stroke width / joins / caps / dashes, tiny viewBoxes, thin strokes,
  high-curvature spirals, mixed abs/rel with implied-close.
- **3 viewports/DPRs:** square@1x (192²@72), square@2x (192²@144), wide@4x
  (320×128@288).
- **Per-level pixel budget is unchanged** (0.5% aggressive, 2.0% maximum); not
  loosened.

### 2.4 Result

```
PASS  visual-qualification: rasterizer loaded (sharp >=0.35.5).
PASS  visual-qualification: 3696 comparisons across 616 fixtures × 2 levels × 3 viewports.
PASS  visual-qualification: worst observed mismatch 0.0353% (corpus:diners-club.svg maximum square@1x).
PASS  visual-qualification suite passed.
```

Worst observed pixel mismatch is **0.0353%** against a **2.0%** maximum budget
(~57× headroom); the aggressive worst is far below its 0.5% budget.

### 2.5 CI integration

A step was added to `.github/workflows/visual-regression.yml` (the renderer
job). It installs the rasterizer set exactly as the existing job does
(`npm install --no-save --package-lock=false sharp@^0.35.5 pixelmatch pngjs`) and
runs the suite, gated by `scripts/report-validation-outcome.mjs`, which treats
any `SKIP` as failure. Verified: the reporter returns **exit 1** on the
missing-renderer (SKIP) log and **exit 0** on the PASS log. The workflow YAML
parses cleanly.

---

## 3. Geometry-gate audit (`safe-path-optimizer.ts`)

Scope audited: `pathsEquivalent` → `resolvedOpsEquivalent` → `alignOps` /
`opsMatch` / `isSkippableOp` / `skipRunReconciles`, plus
`optimizePathData` / `roundSegmentCoordinates` / `resolveOps`.

### 3.1 What is a **mathematical guarantee** (not sampling)

1. **Euclidean per-point bound.** `opsMatch` compares corresponding points by
   `Math.hypot(Δx, Δy) ≤ eps`. A correctly-rounded coordinate moves each axis by
   at most `roundingEps = 0.5·10⁻ᵖ`, so a point moves at most
   `√2·roundingEps` Euclidean. The budget is `2·roundingEps + 1e-9 ≥ √2·roundingEps`,
   so every correctly-rounded point is admitted, and **no single point may move
   more than `2·roundingEps`**.
2. **Curves within the bound.** Bézier curves lie in the convex hull of their
   control points. If every corresponding control point is within `eps`
   (Euclidean), the differing run between the two curves is bounded by `eps`
   because the difference of two Béziers is a Bézier in the differences — bounded
   by the max deviation of its control points. This is a proof for the segment,
   not a sample.
3. **Cumulative / multi-command.** Because the bound is enforced **per point**
   against the *reference* (the original path's ops), rounding of adjacent
   segments cannot accumulate: segment *i+1*'s start is the rounded position of
   segment *i*'s end, and both are independently compared to their own reference
   point by ≤ `√2·roundingEps`. There is no path along which `n` roundings stack,
   because the reference is fixed and each emitted point is bounded against it.
   (Pre-rounding **absolute** coordinates in `roundSegmentCoordinates` before
   deriving relative deltas is precisely what breaks the old per-segment
   accumulation.)
4. **`√2·roundingEps ≤ 2·roundingEps`** trivially; the `+1e-9` absorbs float
   representation error of the comparison, not geometry.
5. **Arc rotation and flags are exact** (never rounded; compared with `===`).
   `rx, ry` are rounded (scalar, `≤ roundingEps` each); only the endpoint is
   compared as a Euclidean point. See §3.3.
6. **One-sided vs symmetric.** The gate matches ops **pairwise** (orig op *i* vs
   candidate op *i*), which bounds the directed deviation both ways at the
   matched-point level; skips are further bounded by `skipRunReconciles` measuring
   the *skipped* run's points against the *counterpart* op it realigns to (a
   directed test). So the gate does **not** rely on a symmetric Hausdorff: it
   bounds *candidate→reference* directly. The independent visual metric below is
   reported as the **visually-correct directed** Hausdorff (original → optimized:
   every point of the *original* drawing must lie near the optimized drawing),
   which is the stricter, correct orientation for "did we move a drawn point?".

### 3.2 What is **empirically sampled** (and why it is trustworthy)

Independent dense-polyline Hausdorff (flatten each segment into 64 and 128
sub-samples; measured **original → optimized**, the visual-correct direction):

| level      | changed paths | directed Hausdorff (orig→opt) | budget (`2·rE`) | over budget |
| ---------- | ------------: | ----------------------------: | --------------: | ----------: |
| aggressive |         1 300 |                     0.007071  |        0.010000 |       **0** |
| maximum    |         1 293 |                     0.070711  |        0.100000 |       **0** |

- **N-independence proves the number is true geometry, not flattening error.**
  The measured Hausdorff is *identical* at N=64 and N=128 for every level. If the
  flattening were coarse, doubling N would shrink the measured value; it does
  not, so the value is the actual worst displacement.
- The observed worst equals **`√2·roundingEps`** exactly (√2·0.005 = 0.007071;
  √2·0.05 = 0.070711) — i.e. the theoretical per-point bound is *attained* and
  *never exceeded*.
- **Flatness budget.** Flattening is only approximate for the *replacement*
  polyline (the measured segment); for a cubic of span `S`, chord flatness is
  ~`0.75·S/N²`. For maximum (budget 0.1) at N=64, that is ≤ 0.018 for S=100
  (well below budget), and the N-independence check confirms it is not masking a
  real over-budget path. **Conclusion: no empirical evidence of any path exceeding
  the stated tolerance, corroborating the analytic bound.**

### 3.3 Arc perturbation specifics

Probed directly on single-arc paths (aggressive/maximum):

- `rotate`, `large-arc`, `sweep` are **byte-for-byte identical** between input
  and output (e.g. rotation `37.4` preserved; flags `1 1`, `0 0` preserved).
- `|Δrx|, |Δry| ≤ roundingEps` (0.013/0.029 at 1 dp ≤ 0.05).
- Endpoint Euclidean displacement ≤ `√2·roundingEps` (0.0216 / 0.0474 ≤ 0.0707).
- Because the replacement arc shares rotation, flags, and an endpoint within the
  point budget, and radii move within a rounding step, the arc's drawn path
  differs within the same Euclidean budget (endpoint distance ≤ `√2·rE`; radius
  difference is a parametric perturbation that only affects mid-arc extremes,
  empirically covered by the corpus visual check).

### 3.4 Stroke / paint

The fast/rejection path: rounding is applied to *positional* coordinates only;
stroke paint, dasharray, opacity, and paint servers are never altered by this
stage (and the stage edits only the `d` span, not other attributes). Visual
qualification includes stroke-joins/caps/dash and thin-stroke fixtures and passes.

### 3.5 Rejection when equivalence is not established

`optimizePathData` returns the **original string** whenever no strictly shorter,
equivalent candidate exists (`reason: 'not-equivalent' | 'not-smaller' | …`). It
never throws and never emits a non-equivalent result. Tolerance and test budgets
were **not** loosened during this qualification.

---

## 4. Benchmark — like-for-like, both statistics separate

**The key reconciliation:** "SVGO default ≈ 48.21%" and "46.13%" are **two
different statistics** of the *same* run:

- **48.21%** = **total-corpus** reduction, bytes-weighted:
  `(1 060 415 − 549 170) / 1 060 415`.
- **46.13%** = **median per-fixture** reduction (the headline the harness prints).

Both are correct; they must be quoted with their definition. SVGer's
aggressive/maximum figures below are likewise given on **both** bases.

### 4.1 Total-corpus (weighted) vs median — PR-F (606 fixtures, orig = 1 060 415 B)

| engine / level      | total out (B) | **total-red %** | **median-red %** |
| ------------------- | ------------: | --------------: | ---------------: |
| svger basic         |     1 060 414 |           0.00  |            0.00  |
| svger balanced      |     1 060 414 |           0.00  |            0.00  |
| svger aggressive    |       718 529 |      **32.24**  |        **33.39** |
| svger maximum       |       605 006 |      **42.95**  |        **43.83** |
| svgo default        |       549 170 |      **48.21**  |        **46.13** |
| svgo precision2     |       441 191 |          58.39  |           53.87  |
| svgo multipass      |       546 330 |          48.48  |           46.15  |

Reading the table honestly: on a **whole-corpus bytes-weighted** basis SVGer
maximum (42.95%) trails SVGO default (48.21%); on a **per-fixture median** basis
SVGer maximum (43.83%) also trails (46.13%). SVGer remains a secure,
zero-dependency, path-focused optimizer — it does **not** claim to beat SVGO
overall; PR-F closes the previously unsafe gap and improves PR-E substantially.

### 4.2 PR-E → PR-F improvement (per-fixture deltas)

| level      | PR-E total | PR-F total | saved        | better | same | worse | worst regression |
| ---------- | ---------: | ---------: | -----------: | -----: | ---: | ----: | ---------------: |
| aggressive |    784 529 |    718 529 | −66 000 B (6.22 pts) |    452 |  112 |    42 | +6 B (`headphone-1.svg`) |
| maximum    |    707 717 |    605 006 | −102 711 B (9.69 pts)|    528 |   48 |    30 | +8 B (`slack.svg`) |

Every regression is ≤ **+8 bytes**; net effect is a large reduction with no
meaningful per-fixture loss.

### 4.3 Compressed transfer size (gzip / brotli, per-file, summed)

| level      | raw (B) | gzip (B) | gzip vs orig | brotli (B) | brotli vs orig |
| ---------- | ------: | -------: | -----------: | ---------: | -------------: |
| original   | 1 060 415 | 463 171 |      – | 419 282 |      – |
| aggressive |   718 529 | 330 304 | **28.69%** | 295 231 | **29.59%** |
| maximum    |   605 006 | 282 037 | **39.11%** | 249 841 | **40.41%** |

### 4.4 Runtime & memory (1312 paths / 951 080 d-bytes, 5 iterations, Node 24)

| level      | median | min    | max    | per path | heap Δ |
| ---------- | -----: | -----: | -----: | -------: | -----: |
| aggressive | 267.9 ms | 236.4 ms | 398.1 ms | ~204 µs | ~17 MB |
| maximum    | 197.0 ms | 188.5 ms | 289.7 ms | ~150 µs | ~12 MB |

(Whole-corpus pass over all paths; per-path cost is well under a millisecond, so
the gate is not a build bottleneck. The graph-search controller is bounded by the
memoised `(ia,ib)` hop count.)

### 4.5 Renderer results

See §2: 0.0353% worst pixel mismatch across the entire corpus at all levels and
viewports — rendering corroborates the geometry gate.

> The benchmark harness (`run.mjs`) does **not** emit gzip/brotli, runtime, or
> memory. Those are derived here with an independent script (zlib
> gzip/brotli; `performance.now()` + `process.memoryUsage()`); all raw
> per-fixture evidence is in `benchmarks/optimizer/results/pr-f.json` (and
> `pr-e.json` for the before-state).

---

## 5. Security & release-gate verification

| Gate | Result |
| ---- | ------ |
| **Re-screening after optimization** | `safe-path-stage` re-scans output with `scanSVGSecurityBoundary`; tests confirm it "never emits a document with a security finding". PASS |
| **Unsafe input unchanged (fail-safe)** | Admission/parse/rescan failure → returns **original unchanged**, never "success". Tests: "rejects (returns original) for a non-SVG / unadmitted document", "returns original when the source has unsafe content". PASS |
| **No unsafe-fallback-as-success** | Pipelines fail closed with `E_OPTIMIZER_STAGE_FAILED`; stage returns a `fallbackReason`, not a success signal. PASS |
| **Dependency audit** | Pre-existing: 1 critical (cross-spawn, GHSA-ghv9-86vm-4v8m) + 8 moderate — **all inherited from `main`**. PR-F does not touch the dependency tree; the optional renderer set installed for testing used `--no-save --package-lock=false` (lockfile & audit unchanged, still 1 critical pre-existing). Resolved by **PR #32**. |
| **No baseline changes** | `npm run baseline:policy` → "hash verification only", 0 cancelled/skipped. `git diff` touches no baseline/snapshot/sealed/phase0 files. PASS |
| **Framework / React outputs unchanged** | PR-F diff contains **no** react/preact/svelte/vue/solid/angular/lit files. Full Jest (incl. framework suites) 397 pass. PASS |
| **No Vite / Index modifications** | PR-F diff contains **no** Vite/Index files. PASS |
| **`SEC-INC-001` unchanged** | `check-release-authorization.mjs` → "Publishing is disabled: SEC-INC-001…", exit 1. `governance/release-policy.json` untouched. PASS |

**Code health on final code:** `lint:budget` exit 0 (0 unexpected warnings); Jest
**397/397 pass across 28 suites**; independent visual suite PASS; full build
clean.

---

## 6. Deliverables, remaining risks, and GO/NO-GO

### Deliverables (this qualification)

- `tests/optimizer/visual-qualification.test.mjs` — independent real-renderer
  corpus + adversarial suite (fail-closed).
- CI step in `.github/workflows/visual-regression.yml` (install rasterizer, run
  suite, gate on explicit PASS; SKIP = fail).
- This report: geometry audit (§3), benchmark with reconciled statistics (§4),
  security-gate verification (§5).

### Remaining risks / unsupported cases

1. **Arc mid-curve extreme.** The endpoint/radius perturbations are proven within
   budget, and the corpus is covered empirically; a pathological near-degenerate
   arc produced by an adversarial input has no closed-form mid-arc proof — it
   relies on the point bound + visual corpus (no observed breach).
2. **Sample-density only for skipped curve *replacement*.** The proof for
   matched curves is analytic (convex hull); only the *skip-run realignment*
   replacement polyline is sampled (N=16 internally in `sampleOpPolyline`).
   `skipRunReconciles` bounds every skipped point against that polyline with the
   **same** `geomEps`, so a coarse polyline can only *reject* (fail-safe), never
   over-admit.
3. **Compression parity.** SVGer is a path/attribute optimizer, not a full SVGO
   competitor; it does not aim to match SVGO default overall (§4.1).
4. **Security Audit red until PR #32 lands** (pre-existing, unrelated).

### GO / NO-GO

**Recommendation: GO for human review of PR #33**, contingent on the reviewer
landing **PR #32 first** (or accepting that the Security Audit failure is
pre-existing) and then refreshing #33. Within PR-F's own scope:

- Geometry gate: **proven** Euclidean bound (`√2·rE ≤ 2·rE`); **zero** corpus
  paths over budget; arcs' rotation/flags exact.
- Visual: **0.0353%** worst mismatch across 3696 real-renderer comparisons.
- Behavior: **397/397** tests, lint clean, baselines unchanged, fail-safe on
  unsafe input, dependency/framework surface untouched.
- Release: `SEC-INC-001` **unchanged**; **no** merge, tag, version, or publish
  performed.

NO-GO is **not** warranted for PR-F. Absolute NO-GO conditions (loosened
tolerance, altered baselines, unsafe fallback counted as success,
`publishingAuthorized: true`) were **not** triggered.
