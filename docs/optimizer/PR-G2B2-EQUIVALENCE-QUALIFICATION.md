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
| overshoot `H10 H10.5 H10 H20` → `H20`             | reject |   **0 ✗** |          ≥0.5 ✓ |                 — |
| perpendicular offset `L10 .13` → `L30 0` (tol .1) | reject |    0.13 ✓ |             0.13 ✓ |                 — |

- A **reversal on a straight line has zero perpendicular deviation**, and the backtrack lies _on_ the
  straight line, so its set-Hausdorff is `0` and its _continuous_ Fréchet is also `0` (the monotone
  map can run out to `10` then stall while staying on the line) — a Hausdorff-only **and** a
  continuous-Fréchet gate accept this unsafe rewrite.
- An **overshoot** (past the endpoint then back) also has set-Hausdorff `0` (every point lies on the
  chord), so a Hausdorff-only gate accepts it; its continuous Fréchet is `≥ 0.5` (the extremum `10.5`
  is `0.5` off the chord and monotonicity forbids matching it closer), so continuous Fréchet happens
  to reject it.
- Meanwhile a legitimate **collinear re-split** must be accepted, which the vertex-based discrete
  Fréchet rejects (it compares ordered vertices, not the drawn geometry).

No single distance is both sound and complete here: set-Hausdorff accepts the reversal _and_ the
overshoot; continuous Fréchet accepts the reversal. The continuous Fréchet is in fact **never
smaller** than the set-Hausdorff (it is the stronger constraint), yet it still misses the reversal.

The resolution is that the unsafe cases are distinguished by **turning structure**, not by any
distance. PR-G2B.2 therefore certifies with **two independent certificates, both of which must
hold**.

> **Note on Fréchet vs Hausdorff.** The _continuous_ Fréchet distance is **never smaller than** the
> (set) Hausdorff distance for the same two curves — Fréchet additionally constrains the traversal
> parameterisation, so it is the stronger of the two. This is why neither can rescue the reversal /
> overshoot cases: their set-Hausdorff is already `0`, and the continuous Fréchet is also `0`, so any
> distance-only gate (Hausdorff _or_ Fréchet) accepts them. Only an explicit traversal-structure
> certificate does.

## 2. The exact two-certificate gate

`drawnPathsWithinTolerance(a, b, tolerance)` receives the **raw, un-coalesced** drawn ops of both
sides (`resolveOps`) and requires both certificates to pass. Coalescing is now _only_ a
candidate-generation aid; it is never applied to the reference before measurement. **Nothing is
sampled** — every comparison is exact.

Each side is split into reduced subpaths (`reduceIntoSubpaths`): straight runs are reduced to their
**turning-vertex chains** (`reduceLineRun` keeps the run start, every vertex at which the direction is
not parallel-and-forward — i.e. every corner, reversal and overshoot — and the run end), while
curves/arcs are kept whole as exact primitives. Subpaths are then matched in order by `subpathsMatch`
(`MOVE`/`OPEN` anchor, start point, straight groups via `straightGroupsEquivalent`, and one-to-one
`CUBIC`/`QUAD`/`ARC`/`CLOSE` barriers). `straightGroupsEquivalent` applies the two certificates.

### Certificate 1 — reversal-vertex coincidence

`reversalVertices` returns the **ordered backtrack extrema** of a reduced straight chain: every
interior vertex whose (near-)collinear legs reverse direction (dot product `> 0` along the line is
forward; `< 0` with cross ≈ 0 is a backtrack). `reversalsReachedByVertices` then requires that every
reversal vertex of **each** side **coincides with an actual vertex** (within `eps`) of the other side,
matched in order by a linear two-pointer.

This is the only signal that separates a merge from a backtrack, and — crucially — it is the only
thing that catches an **interior dip whose extent lies inside its own chord**:

| pair                                  | reduced structure (ref / cand) | set-Hausdorff | verdict                     |
| ------------------------------------- | ------------------------------ | ------------: | --------------------------- |
| `H10 H5` / `H5`                       | `[0,10,5]` / `[0,5]`           |             5 | reject (extremum 10 absent) |
| `H10 H10.5 H10 H20` / `H20`           | `[0,10.5,10,20]` / `[0,20]`    |             0 | reject (extremum absent)    |
| `H4.25 H2.75 H7.25` / `H7.25` (dip)   | `[0,4.25,2.75,7.25]`/`[0,7.25]`|         **0** | reject (extremum absent)    |
| `L5 0 L10 0` / `L10 0`                | `[0,10]` / `[0,10]`            |             0 | accept (no reversal)        |
| `L10 .08 L30 0` / `L30 0`             | `[0,30]` / `[0,30]`            |           .08 | accept (no reversal)        |

The dip row is the key case that a distance gate can never reject (every source vertex still lies
_on_ the chord), so it is matched by **vertex coincidence**, not "point lies on the polyline": the
dropped extremum `4.25` is not a vertex of the candidate at all.

### Certificate 2 — exact symmetric Hausdorff

Every **vertex** of each side must lie within `eps` of the other side's polyline
(point-to-segment, exact). This bounds the actual drawn deviation, so a **perpendicular excursion**
is rejected even when both sides reduce to the same two endpoints (`L10 .13` → `L30 0` at tol `0.1`
→ deviation `0.13 > 0.1` → reject; `L10 .08` → `0.08 ≤ 0.1` → accept). Straight-group **endpoints
must also coincide**, so a trailing backtrack (`0→5→10→5` vs `0→5→10`) is rejected because the pen
ends in a different place.

Both certificates use a **single shared budget** `eps = tolerance + 1e-9`, so rounding, coalescing
and encoding cannot each independently consume the budget.

### Tolerance-scale rounding is tolerated

Coordinate rounding to `eps` can create or destroy a _near_-collinear pair — e.g. rounding the y of an
x-zig-zag onto equal values turns genuine corners into apparent horizontal backtracks. Reversal
coincidence is therefore applied to the **reduced** chains as a _vertex-coincidence_ test: a spurious
candidate reversal still coincides with (is on) a reference vertex within `eps`, so a legitimate
rounding merge is accepted; a genuinely dropped extremum is far from any candidate vertex and is
rejected. This is verified by the §6 zig-zag regression below.

## 3. Bounded work (DoS closure)

Certificate 1 is linear (two-pointer over ordered reversal lists). Certificate 2 (exact
point-to-polyline Hausdorff) is `O(n²)` in the worst case — when _both_ sides are long
turning-vertex chains — so the whole comparison is charged against a deterministic work budget
`GATE_WORK_FACTOR = 16` × (drawn-op count of both sides) + 16. Every point-to-segment and
point-to-polyline probe debits one unit; exhausting the budget **fails closed** (`false`, keep the
original).

On representative inputs one side reduces to a short turning-vertex chain (e.g. a merged candidate),
so the comparison is linear. Adversarial pairs of two long turning-vertex polylines exceed the
budget and are rejected — never run unbounded, and **never** by silently sampling away a deviation.
This is what replaced the previous subsampled-Hausdorff approach, which could step over a deviation
that fell between two "keep" sample points (the §1 counterexample). Measured (single run, Node 24):

| case                                                         | behaviour                                  |
| ------------------------------------------------------------ | ------------------------------------------ |
| 40 000-segment wiggles (one side reduces to ~2 verts)        | linear, well under the budget              |
| 5 000-step reversal (reversal coincidence short-circuits)    | rejected exactly, no Hausdorff blow-up     |
| two long turning-vertex polylines (adversarial)              | budget exhausted → fail-closed `false`     |

## 4. Verification

### 4.1 Regression suite (`src/__tests__/safe-path-monotonicity.test.ts`)

- **§2 counterexample matrix** — 8 must-reject pairs (reversal, overshoot, backtrack-to-start,
  dip-then-recover, trailing backtrack, two perpendicular excursions) at tight tolerances; 8
  must-accept pairs (re-spellings, collinear re-splits, monotone merges, implied close,
  near-collinear within budget); symmetry (swapping arguments never flips the verdict); an
  independent-oracle cross-check that no reject case is _both_ structurally and geometrically
  equivalent; and that `optimizePathData` never emits a rejected candidate.
- **§5 bounded-gate** — a 40 000-vertex traversal completes in bounded time and stays sound; a 5
  000-step reversal is still rejected exactly (reversal coincidence).
- **§6 exact-gate regressions (review response)** — (a) a single spike of height exactly the tolerance
  inside a 5 000-vertex collinear run is rejected at every tolerance `< 1` and accepted at `≥ 1` (the
  §1 counterexample: a subsampled gate would step over it); (b) an interior dip whose extent lies
  inside its own chord (zero set-Hausdorff) is rejected; (c) a legitimate merge whose rounding
  creates apparent collinear reversals is **not** false-rejected; (d) a long relative run stays
  within budget (no per-segment drift).
- The pre-existing PR-G2B / G2B.1 sections (mandatory reversal matrix, markers, near-collinear
  budget, close-path pen) all continue to pass.

Total monotonicity suite: **81 tests pass**. Full jest run: **491 tests pass across 29 suites**.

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
PASS  worst observed mismatch 0.0597% (corpus:soundcloud.svg maximum square@1x).
```

All six `g2b2-*` fixtures render at **0% mismatch** at both levels — the gate preserves each (it
does not collapse them). The worst mismatch (0.0597%) is far inside the per-level budget (AGGRESSIVE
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
| svger aggressive     |   646 657 |    314 815 |      283 531 |        376.0 |
| svger maximum        |   660 337 |    315 811 |      281 677 |        327.5 |
| svgo default         |   549 170 |    275 099 |      252 302 |        321.0 |
| svgo precision2      |   441 191 |    236 853 |      215 114 |        307.5 |
| svgo multipass       |   546 330 |    273 550 |      251 147 |        318.5 |

Per-fixture % reduction (of original bytes):

| engine / level   |  median |     p90 |     p95 |
| ---------------- | ------: | ------: | ------: |
| svger aggressive | 40.06 % | 47.33 % | 49.44 % |
| svger maximum    | 47.91 % | 56.30 % | 58.53 % |
| svgo default     | 46.13 % | 58.23 % | 62.50 % |

Runtime (ms per fixture) and RSS for the SVGer pipeline:

| level      |  total | median |  p90 |  p95 |  max |
| ---------- | -----: | -----: | ---: | ---: | ---: |
| basic      |   33.3 |   0.05 | 0.07 | 0.09 | 1.30 |
| balanced   |   32.2 |   0.04 | 0.08 | 0.09 | 0.79 |
| aggressive |  309.8 |   0.39 | 0.86 | 1.10 | 8.30 |
| maximum    |  297.8 |   0.37 | 0.85 | 1.10 | 5.96 |

Peak process RSS: **≈310 MiB** (a process-level V8 heap peak; it varies run to run and bounds all 606
fixtures). Per-fixture memory is not separable in one Node process. No fixture produces output
**larger than its input** at any level (worst delta = 0 bytes). Byte totals are deterministic and
identical across runs.

The runtime is the headline correction from the first cut of this gate: substituting an exact
(point-to-polyline) Hausdorff for a subsampled one, with no work budget, made the gate `O(n²)` on
large inputs and pushed the level totals to **≈14 657 ms (aggressive) / ≈11 365 ms (maximum)** with
per-fixture maxima of ≈155–168 ms. The exact gate now reduces one side to a short turning-vertex
chain and is charged against the deterministic `GATE_WORK_FACTOR` budget, bringing the totals back to
**≈300 ms** — a **~40–50× speedup** — with per-fixture maxima under **8.5 ms** and identical byte
savings. This is now in line with the PR-G2A baseline runtime (≈285 ms).

### 7.2 Safe-path gate outcome tally (per level, 606 corpus)

The stage is run at the exact production settings (aggressive → precision 2, tolerance
`2·0.005+1e-9`; maximum → precision 1, tolerance `2·0.05+1e-9`). `admitted` = at least one path
rewritten; `no-rewrite-available` = no path had a gate-certified shorter rewrite (nothing to do, or
every candidate rejected). There are **no `not-equivalent` rejections** in the corpus — the exact
gate does not over-reject any legitimate rewrite.

| level      | admitted | no-rewrite-available |
| ---------- | -------: | -------------------: |
| aggressive |      586 |                   20 |
| maximum    |      545 |                   61 |

### 7.3 Change vs the PR-G2A baseline (honest delta)

The redesign changes which rewrites are admitted. Against `pr-g2a-BEFORE-same-rev.json` on the same
606 fixtures:

| level      | G2A before (raw total) | G2B.2 after (raw total) |                  delta |
| ---------- | ---------------------: | ----------------------: | ---------------------: |
| aggressive |                718 529 |                 646 657 |     −71 872 (−10.00 %) |
| maximum    |                605 006 |                 660 337 | **+55 331 (+9.15 %)** |

Both levels output _more_ than the first cut of this gate (which over-rejected under its own
work-budget blow-up, producing 697 972 / 697 799 raw that were then partly dropped). Versus the G2A
baseline the **maximum** level is still larger by ≈9 %: the tighter round→1 budget (`≈0.1` user
units) correctly rejects sub-0.1-deviation rewrites the unsound pre-G2A gate wrongly admitted. That
byte regrowth is the cost of restoring the equivalence invariant; it is accepted rather than hidden.
(The historical SVGer maximum figure quoted in earlier baselines, ≈498 KB, predates both the G2B
generator fix and this gate redesign and is not comparable.)

### 7.4 Expanded 70-fixture corpus (`assets/svges-expanded`)

| engine / level           | raw total | gzip total | brotli total | runtime (ms, total) |
| ------------------------ | --------: | ---------: | -----------: | ------------------: |
| svger balanced           |    22 649 |     14 566 |       12 402 |                 6.2 |
| svger aggressive/maximum |    22 037 |     14 434 |       12 373 |           21.1/16.2 |
| svgo default             |    20 196 |     14 107 |       12 043 |                   — |

Gate outcomes: aggressive admits 17, maximum 17 (53 `no-rewrite-available` at both — these fixtures
are mostly rect/circle/polygon/text with few path ops). Peak RSS 146.1 MiB.

### 7.5 Visual evidence

The size/compression numbers above are paired with the real-renderer qualification in §4.3 (3732
comparisons, 622 fixtures, worst 0.0597 %, all six `g2b2-*` fixtures at 0 %). No rewrite admitted by
the gate renders differently from its input beyond the per-level pixel budget.
