# PR-G2B — Geometry monotonicity (correctness hotfix, qualification)

> ED-SVGER-2026-03 · follow-on to PR-G2A. Companion to the code change in
> `src/optimizers/safe-path-optimizer.ts` and the regression suite in
> `src/__tests__/safe-path-monotonicity.test.ts`.
>
> Severity: **P0 correctness**. A pre-fix optimizer could silently change rendered
> geometry while reporting a smaller, "equivalent" path. This PR removes that
> class of defect. It does **not** add precision fallback or C→S shorthand
> (separate, later PRs).

## 1. Defects fixed

### Defect 1 — non-monotonic H/V coalescing drops reversals

Minimal repro: `M0 0H10H5` was rewritten to `M0 0H5`. The run reaches `x=10`
and returns to `x=5`; the pre-fix code kept only the last endpoint of every
same-axis run, erasing the turning vertex. The **gate** (`coalesceLines`) shared
the same assumption, so it *accepted* the lossy rewrite — a geometric-equivalence
false positive produced by two independent mechanisms.

Three root causes were removed:

1. **`simplifySegments` pass 3** (candidate generation) now coalesces only
   **monotone** same-axis runs. The run's direction is latched from the first
   nonzero step; any step that opposes it (a reversal or overshoot) ends the run,
   so the turning vertex survives as its own segment. Comparing each step against
   a *running* net (`base → current`) is deliberately avoided: a dip-then-recover
   run (`4.25 → 2.75 → 7.25`) keeps a positive net at every point yet reverses.
2. **`coalesceLines`** (the gate) was rewritten to the same monotone rule and now
   actually coalesces runs of any length (the prior `emitSpan` guard
   `span.length === spanOps.length + 1` was always true, so it never merged — see
   §3).
3. **`resolveOps`** now decides zero-length segments and the implied closing line
   with **exact** `===` comparisons, not tolerance. A tolerance-based drop could
   erase a vertex inside a sub-tolerance excursion and let a `p → p ± ε` pair
   relocate the pen onto a different vertex ("extremum absorption").

### Defect 2 — vertex-consuming markers drop marker positions (fixed)

A `marker-mid`/`marker-start`/`marker-end` paints at **every vertex** of the path,
including an explicit closing vertex. A monotone coalesce legitimately removes
interior vertices, which would also drop the markers anchored to them — a
rendered-output change the geometry gate cannot see (markers are a presentation
concern, not part of the drawn path outline).

Fix: when a path carries (or may inherit, see below) a vertex-consuming marker,
its `d` is optimized with **`preserveVertices: true`**, which disables the
vertex-removing Pass-3 monotone coalescing in `simplifySegments`. Representation-
only rewrites still apply (abs↔rel, separator compaction, leading-zero elision),
so a marker path still shrinks without moving any marker; only collinear interior
vertices of a straight run are kept rather than merged. Passes 1–2 never remove a
*positional* vertex (they drop only exact no-ops and the implied closing line that
`Z` redraws at the same point), so every anchor is preserved. The equivalence gate
still coalesces both sides identically, so the source and the un-coalesced
candidate compare equal.

Marker detection (`safe-path-stage.ts`), conservative by design because the
optimizer's common gate cannot reason about presentation:

- **Per path**: recognition of any non-`none` `marker-start`/`marker-mid`/
  `marker-end` presentation attribute **or** inline `style` declaration;
- **Per document**: if the document contains any `<marker>` or `<style>` element,
  every `<path>` is treated as marker-bearing (inheritance through the CSS cascade
  is intentionally not resolved — over-preserving only keeps vertices, never
  changes geometry).

`marker-*="none"` is not treated as a marker. The behaviour is on by default
(`preserveMarkerVertices: true`) and can be disabled by callers. Real-renderer
check (sharp): a `marker-mid` path over a monotone run shrinks (abs→rel) with
**0 pixel** difference versus the input; with preservation forced off it
coalesces to one segment and the four interior markers vanish (576 px diff).

## 2. What "geometry-safe" now means (invariant)

A candidate is returned only if it provably preserves the *ordered traversal*
within the rounding budget. Concretely:

- **No vertex lands off the source polyline** by more than `tolerance`.
- **Every source turning point (local extremum / reversal) is still reached.**
- Endpoints coincide within `tolerance`.

The independent test oracle (`isMonotoneReshapeOf`) checks exactly these three
properties against the ordered `monotoneSignature` traversal, independent of the
production gate — a shared wrong assumption cannot make both agree.

## 3. False-negative fix (optimization ratio)

While validating Defect 1, an independent regression was found: the gate
rejected **valid** ascending coalesces of four or more pieces as
`not-equivalent`. Two independent bugs:

- **pass-3 direction** was derived from a running net rather than a latched
  first-step direction (fixed in §1).
- **`coalesceLines` never actually coalesced**: its `emitSpan` "unchanged" guard
  was always true for a continuous run, so the gate compared many short
  collinear lines against the candidate's single merged line. That realigned only
  while the number of skipped ops stayed within `MAX_SKIP_RUN = 2`, so runs of
  ≥4 pieces failed. `emitSpan` now merges any span of ≥2 ops, symmetrically on
  both sides.

Both fixes make the optimizer **less** conservative only where it is provably
safe, and the benchmark below shows a net **size reduction** versus the
pre-fix build.

## 4. Correctness evidence

`src/__tests__/safe-path-monotonicity.test.ts` — 39 tests, run at every
optimization level and against both surfaces (`optimizePathData` and the exported
gate `pathsEquivalent` with hand-built invalid candidates so candidate generation
cannot mask a gate regression):

- the mandatory reversal matrix (`H10H5`, `V10V5`, `H-10H-5`, `h10h-5`) never
  reaches less than the source's far end, at precisions 0–3;
- `L/l`, multi-group, mixed-command, post-curve/arc, multi-subpath and post-`Z`
  reversals preserved;
- safe ascending runs still coalesce (`H5H10 → H10`);
- a **dip-then-recover** reversal (`…H4.25H2.75H7.25…`) keeps the `2.75`
  extremum while the surrounding ascending pieces still coalesce (locks in the
  §3 direction fix);
- a small reversal nested in a long ascending run is preserved;
- sub-tolerance back-and-forth runs are rejected at the excursion scale;
- 150 randomized direction-change paths preserve every reversal;
- idempotence (re-optimizing output is a fixed point);
- **Defect 2 (markers)**: a marker-bearing monotone run keeps every vertex
  (intermediate and explicit-closing) while a plain path still coalesces it;
  marker detection via attribute / inline style / document-level `<marker>`/
  `<style>`; `marker="none"` not over-preserved; and the opt-out path coalesces
  normally.

Full Jest suite: **449 / 449 pass**. `tsc --noEmit`: clean. The two touched
files are lint-clean (prettier-autofixed).

## 5. Real-renderer visual qualification

`node tests/optimizer/visual-qualification.test.mjs` (sharp → librsvg +
pixelmatch; **not** a mock):

```
PASS  3696 comparisons across 616 fixtures × 2 levels × 3 viewports.
PASS  worst observed mismatch 0.0597% (corpus:soundcloud.svg maximum square@1x).
```

Worst-case mismatch (0.0597%) is far inside the per-level budget
(AGGRESSIVE 0.5%, MAXIMUM 2.0%).

## 6. Benchmark — 606-fixture corpus (`assets/svges`)

Same harness, pre-fix build (commit `6d3c440`) vs post-fix build; SVGO 4 default
shown for reference. Errors: 0 in every row.

| Build | Level | Raw bytes | Gzip bytes |
| --- | --- | ---: | ---: |
| pre-fix | aggressive | 635,583 | 310,247 |
| **post-fix** | aggressive | **595,017** | **294,392** |
| pre-fix | maximum | 534,652 | 265,448 |
| **post-fix** | maximum | **498,483** | **250,715** |
| SVGO 4 default | — | 549,170 | 275,099 |

Post-fix is **smaller** than pre-fix at both levels (the broken gate had been
rejecting valid ascending coalesces):

- aggressive: −40,566 raw (−6.4%), −15,855 gzip (−5.1%)
- maximum: −36,169 raw (−6.8%), −14,733 gzip (−5.5%)

Post-fix maximum also beats SVGO 4 default on both raw and gzip. Runtime is
unchanged (~285 ms for the corpus at maximum).

## 7. Out of scope (explicitly)

- precision fallback / C→S shorthand (separate PRs);
- full CSS-cascade resolution for markers (inheritance through `<style>` rules
  and `class`/element selectors is intentionally not resolved; Defect 2 treats
  any path as marker-bearing when the document defines a `<marker>` or `<style>`);
- SEC-INC-001 remains an independent publication blocker.
