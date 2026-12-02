# PR-G2B.2 — End-to-end equivalence gate redesign (qualification)

> ED-SVGER-2026-03 · follow-on to PR-G2B / PR-G2B.1. Companion to the change in
> `src/optimizers/safe-path-optimizer.ts` and the regression suite in
> `src/__tests__/safe-path-monotonicity.test.ts`.
>
> Severity: **P0 correctness**. PR-G2B fixed the _candidate generator_ (`simplifySegments`) so it no
> longer erases reversals, but the **gate** that certifies candidates was still unsound for a whole
> class of inputs. PR-G2B.2 redesigns the gate so that it _independently_ certifies the true
> end-to-end invariant, catching the defect classes the old gate accepted even when a buggy
> generator produced the bad candidate.

## 1. The defect: no distance metric satisfies the invariant

The PR-G2B.1 gate compared two drawn shapes with a Fréchet/Hausdorff traversal distance. Probing
showed **no distance metric can accept every legitimate rewrite while rejecting every unsafe one**,
because the two classes are geometrically indistinguishable to a point-set distance:

| Input pair (reference → candidate)                | Must   | Hausdorff | Continuous Fréchet | Vertex-DP Fréchet |
| ------------------------------------------------- | ------ | --------: | -----------------: | ----------------: |
| collinear re-split `L5 0 L10 0` → `L10 0`         | accept |       0 ✓ |                0 ✓ |              10 ✗ |
| reversal `H10 H5` → `H5`                          | reject |       5 ✓ |            **0 ✗** |                 — |
| overshoot `H10 H10.5 H10 H20` → `H20`             | reject |   **0 ✗** |            **0 ✗** |                 — |
| perpendicular offset `L10 .13` → `L30 0` (tol .1) | reject |    0.13 ✓ |             0.13 ✓ |                 — |

- A **reversal on a straight line has zero perpendicular deviation**, so both its Hausdorff and its
  _continuous_ Fréchet distance to the trivially-collapsed path are `0` — a distance gate accepts an
  unsafe rewrite.
- An **overshoot** (past the endpoint then back) likewise has `0` Fréchet.
- Meanwhile a legitimate **collinear re-split** must be accepted, which the vertex-based discrete
  Fréchet rejects (it compares ordered vertices, not the drawn geometry).

The resolution is that the unsafe cases are distinguished by **turning structure**, not by any
distance. PR-G2B.2 therefore certifies with **two independent certificates, both of which must
hold**.

## 2. The two-certificate gate

`drawnPathsWithinTolerance(a, b, tolerance)` receives the **raw, un-coalesced** drawn ops of both
sides (`resolveOps`) and requires both certificates to pass. Coalescing is now _only_ a
candidate-generation aid; it is never applied to the reference before measurement.

### Certificate 1 — structural turning signature

`flattenDrawnItems` yields ordered items (`line` / `curve` / `arc` / `move` / `close`).
`canonicalDrawnItems` reduces each maximal straight run to its **significant vertices**: its start,
then every vertex whose incoming and outgoing direction vectors have a **negative dot product** (a
reversal / backtrack / extremum), then its end. A merely re-split or slightly-off-axis collinear run
(the direction keeps a positive projection, e.g. `L10 .08 L30 0`) collapses to its two endpoints.
Curves/arcs break runs and are kept whole.

`reducedItemsMatch` then requires a **one-to-one, in-order** correspondence: same length, same
roles, `move`↔`move`, `close`↔`close`, `line`↔`line` with both endpoints within `tolerance`,
`curve`/`arc`↔same kind (parameters via `opsMatch`, ordered start/end, and sampled shape within
`tolerance`; arc flags exact).

This is the **only** signal that distinguishes a merge from a backtrack, and it works with **zero
geometric slack**:

| pair                        | reduced structure (ref / cand) | verdict                     |
| --------------------------- | ------------------------------ | --------------------------- |
| `H10 H5` / `H5`             | `[0,10,5]` / `[0,5]`           | reject (length differs)     |
| `H10 H10.5 H10 H20` / `H20` | `[0,10.5,10,20]` / `[0,20]`    | reject                      |
| `L5 0 L10 0` / `L10 0`      | `[0,10]` / `[0,10]`            | accept                      |
| `L10 .08 L30 0` / `L30 0`   | `[0,30]` / `[0,30]`            | accept (structure)          |
| `M10 0 H0` / `M0 0 H10`     | `[10,0]` / `[0,10]`            | reject (opposite traversal) |

### Certificate 2 — bounded geometric deviation

The symmetric Hausdorff distance between the two **full traversals** (`itemsTraversal`) must be
within `tolerance`. This bounds the actual drawn-shape deviation, so a **perpendicular excursion**
is rejected even when both sides reduce to the same two endpoints (`L10 .13` → `L30 0` at tol `0.1`
→ deviation `0.13 > 0.1` → reject; `L10 .08` → `0.08 ≤ 0.1` → accept).

Both certificates use a **single shared budget** `eps = tolerance + 1e-9`, so rounding, coalescing
and encoding cannot each independently consume the budget.

## 3. Bounded work (DoS closure)

Certificate 1 is linear in the number of drawn items. Certificate 2 is `O(n²)` in traversal length.
To close the quadratic escalation an adversarial path (e.g. 100 000 stacked collinear `H` steps)
would induce on top of the token budget, the two traversals are **uniformly subsampled to
`MAX_HAUSDORFF_POINTS = 1200`** points before the Hausdorff test. This bounds the work to ≈1.4 M
point-segment ops per certificate, independent of input size.

The subsample is only applied to the geometric certificate. The **structural certificate still runs
on the full, unsampled item lists**, so every reversal / overshoot / backtrack is still detected
exactly regardless of size. Measured (single run, Node 24):

| Hausdorff-only case                                  |            before cap | after cap |
| ---------------------------------------------------- | --------------------: | --------: |
| n = 8 000 collinear vertices                         |              1 792 ms |     73 ms |
| n = 40 000 collinear vertices                        | ≈ 45 s (extrapolated) |    137 ms |
| 5 000-step reversal (structural cert short-circuits) |                     — |     16 ms |

## 4. Verification

### 4.1 Regression suite (`src/__tests__/safe-path-monotonicity.test.ts`)

- **§2 counterexample matrix** — 8 must-reject pairs (reversal, overshoot, backtrack-to-start,
  dip-then-recover, trailing backtrack, two perpendicular excursions) at tight tolerances; 8
  must-accept pairs (re-spellings, collinear re-splits, monotone merges, implied close,
  near-collinear within budget); symmetry (swapping arguments never flips the verdict); an
  independent-oracle cross-check that no reject case is _both_ structurally and geometrically
  equivalent; and that `optimizePathData` never emits a rejected candidate.
- **§5 bounded-gate** — a 40 000-vertex traversal completes in bounded time and stays sound; a 5
  000-step reversal is still rejected (structural cert).
- The pre-existing PR-G2B / G2B.1 sections (mandatory reversal matrix, markers, near-collinear
  budget, close-path pen) all continue to pass.

Total monotonicity suite: **77 tests pass**. Full three-suite run: **135 pass**.

### 4.2 Independent fuzz

20 000 random H/V path pairs × 6 tolerances (`0, 1e-9, 1e-3, .1, .5, 2`) = **120 000 checks**: **0
asymmetries** (the gate is a symmetric relation), **0 errors**, and **self-equivalence always
holds**.

### 4.3 Real-renderer visual qualification (sharp → librsvg + pixelmatch; not a mock)

`node tests/optimizer/visual-qualification.test.mjs` — fail-closed when the rasterizer is absent.
Six new adversarial fixtures target the PR-G2B.2 defect classes (reversal run, overshoot,
dip-then-recover, corner-vs-diagonal, near-collinear drift, post-`Z` reversal), rendered through a
real renderer:

```
PASS  3732 comparisons across 622 fixtures × 2 levels × 3 viewports.
PASS  worst observed mismatch 0.0326% (corpus:file-format-zip.svg maximum square@1x).
```

All six `g2b2-*` fixtures render at **0% mismatch** at both levels — the gate preserves each (it
does not collapse them). The worst mismatch (0.0326%) is far inside the per-level budget (AGGRESSIVE
0.5%, MAXIMUM 2.0%).

## 5. SVG semantic contract (what "equivalent" does and does not cover)

The gate certifies **drawn geometry** only. It does not, and cannot, reason about presentation or
rendering context. The contract, made explicit:

- **Covered (certified):** the ordered path outline — every drawn segment, curve, arc and closing
  line, its traversal order, and every turning point — within the numeric tolerance. Rewrites that
  change only the _spelling_ (absolute↔relative, `L`↔`H`↔`V`, separator/leading-zero elision) or
  merge **monotone** collinear runs are certified equivalent.
- **Not covered — external CSS:** `stroke-width`, `stroke-dasharray`, `stroke-linejoin`/`linecap`,
  `fill-rule`, `vector-effect`, `shape-rendering`, and any style assigned through the cascade
  (classes, element selectors, `@import`) are **not** consulted by the gate. The optimizer preserves
  the vertex/segment geometry, which is invariant under those properties; it makes no claim about
  cascade-specific rendering beyond that.
- **Not covered — markers:** a `marker-*` reference paints at _vertices_, so a vertex-consuming
  rewrite changes rendered output even when the outline is unchanged. This is handled **outside**
  the gate by the stage's marker detection (`preserveVertices`, PR-G2B Defect 2): marker-bearing
  paths keep every vertex. The gate alone treats markers as a presentation concern.
- **Rounding is bounded, not exact:** at `precision < 17` coordinates are rounded and the gate
  admits deviations up to `2·(0.5·10⁻ᵖʳᵉᶜᶦˢᶦᵒⁿ)` user units (Euclidean, per point). It does **not**
  preserve bit-exact coordinates unless `preservePrecision` is set (precision 17 = exact
  round-trip).
- **Coordinates are treated as user units:** the deviation bound is in the same units as the path
  data and is not scaled by any `viewBox`/`transform`. A small tolerance on a tiny `viewBox` is
  proportionally larger on screen — callers choosing `tolerance` are responsible for that
  interpretation.

## 6. Out of scope (explicitly)

- precision fallback / C→S shorthand (separate, later PRs);
- full CSS-cascade resolution for markers (inheritance through `<style>` rules and selectors is
  intentionally not resolved);
- adaptive precision selection;
- SEC-INC-001 remains an independent publication blocker (`publishingAuthorized` stays false).

## 7. Benchmark (size, compression, runtime/RSS, rejection reasons)

The stricter gate necessarily admits **fewer** rewrites than the unsound one, so its byte savings
are lower. This is reported honestly, not compensated for — no unsafe rewrite is kept merely to
retain a compression/ratio advantage over SVGO. Reproduce with the extended harness (SVGO 4.1.0 in
`/tmp/svger-bench-env`, never a project dependency):

```sh
SVGO_MODULE=/tmp/svger-bench-env/node_modules/svgo/lib/svgo-node.js \
  node benchmarks/optimizer/run.mjs --gzip --brotli --timing --safe-path-reasons \
    --json benchmarks/optimizer/results/pr-g2b2-main.json            # 606 corpus
#   --corpus assets/svges-expanded  → pr-g2b2-expanded.json          # 70 corpus
```

Raw / gzip / brotli are all summed over the 606-fixture corpus. `brotli` is quality 11, window 22.
Runtime is `hrtime` over the full pipeline per level; peak RSS is `process.resourceUsage().maxRSS`.
Committed artifacts: `benchmarks/optimizer/results/pr-g2b2-main.json` and `pr-g2b2-expanded.json`.

### 7.1 606-fixture corpus (`assets/svges`)

| engine / level       | raw total | gzip total | brotli total | medianBrotli |
| -------------------- | --------: | ---------: | -----------: | -----------: |
| svger basic/balanced | 1 060 414 |    461 557 |      418 076 |        536.5 |
| svger aggressive     |   697 972 |    334 972 |      301 306 |        380.5 |
| svger maximum        |   697 799 |    330 948 |      295 795 |        339.5 |
| svgo default         |   549 170 |    275 099 |      252 302 |        321.0 |
| svgo precision2      |   441 191 |    236 853 |      215 114 |        307.5 |
| svgo multipass       |   546 330 |    273 550 |      251 147 |        318.5 |

Per-fixture % reduction (of original bytes):

| engine / level   |  median |     p90 |     p95 |
| ---------------- | ------: | ------: | ------: |
| svger aggressive | 38.90 % | 46.75 % | 49.02 % |
| svger maximum    | 46.63 % | 55.47 % | 58.00 % |
| svgo default     | 46.13 % | 58.23 % | 62.50 % |

Runtime (ms per fixture) and RSS for the SVGer pipeline:

| level      |    total | median |   p90 |    p95 |    max |
| ---------- | -------: | -----: | ----: | -----: | -----: |
| basic      |     41.2 |   0.06 |  0.09 |   0.10 |   1.31 |
| balanced   |     32.7 |   0.05 |  0.08 |   0.10 |   0.51 |
| aggressive | 15 018.9 |  10.33 | 77.97 | 124.71 | 165.67 |
| maximum    | 11 515.1 |   8.88 | 48.41 |  87.61 | 158.75 |

Peak process RSS: **≈318–364 MiB** across runs (a process-level V8 heap peak; it varies run to run
and bounds all 606 fixtures). Per-fixture memory is not separable in one Node process. No fixture
produces output **larger than its input** at any level (worst delta = 0 bytes). Byte totals are
deterministic and identical across runs.

### 7.2 Safe-path gate outcome tally (per level, 606 corpus)

The stage is run at the exact production settings (aggressive → precision 2, tolerance
`2·0.005+1e-9`; maximum → precision 1, tolerance `2·0.05+1e-9`). `admitted` = at least one path
rewritten; `no-rewrite-available` = no path had a gate-certified shorter rewrite (nothing to do, or
every candidate rejected).

| level      | admitted | no-rewrite-available |
| ---------- | -------: | -------------------: |
| aggressive |      562 |                   44 |
| maximum    |      516 |                   90 |

Broken down by admission overlap: both levels admits 510 fixtures, aggressive only 52, maximum only
6, neither 38. The 52 aggressive-only fixtures are cases where the looser `≈0.01` budget admits a
rewrite that the tighter `≈0.1` maximum budget (round→1) correctly rejects — e.g. `airbnb.svg` saves
1481 bytes at aggressive but is (correctly) **not** admitted at maximum.

### 7.3 Change vs the PR-G2A baseline (honest delta)

The redesign changes which rewrites are admitted. Against `pr-g2a-BEFORE-same-rev.json` on the same
606 fixtures:

| level      | G2A before (raw total) | G2B.2 after (raw total) |                  delta |
| ---------- | ---------------------: | ----------------------: | ---------------------: |
| aggressive |                718 529 |                 697 972 |      −20 557 (−2.86 %) |
| maximum    |                605 006 |                 697 799 | **+92 793 (+15.34 %)** |

The **maximum** level is now _larger_ than under the unsound gate: the tighter round→1 budget
(`≈0.1` user units) correctly rejects the many sub-0.1-deviation rewrites the old gate wrongly
admitted. That byte regrowth is the cost of restoring the equivalence invariant; it is accepted
rather than hidden. (The historical SVGer maximum figure quoted in earlier baselines, ≈498 KB,
predates both the G2B generator fix and this gate redesign and is not comparable.)

### 7.4 Expanded 70-fixture corpus (`assets/svges-expanded`)

| engine / level           | raw total | gzip total | brotli total |
| ------------------------ | --------: | ---------: | -----------: |
| svger balanced           |    22 649 |     14 566 |       12 402 |
| svger aggressive/maximum |    22 037 |     14 434 |       12 373 |
| svgo default             |    20 196 |     14 107 |       12 043 |

Gate outcomes: aggressive admits 17, maximum 17 (53 `no-rewrite-available` at both — these fixtures
are mostly rect/circle/polygon/text with few path ops). Peak RSS 140.6 MiB.

### 7.5 Visual evidence

The size/compression numbers above are paired with the real-renderer qualification in §4.3 (3732
comparisons, 622 fixtures, worst 0.0326 %, all six `g2b2-*` fixtures at 0 %). No rewrite admitted by
the gate renders differently from its input beyond the per-level pixel budget.
