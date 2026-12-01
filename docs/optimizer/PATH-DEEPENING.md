# Geometry-Preserving Path Deepening — ED-SVGER-2026-03 PR-D

**Status:** IMPLEMENTED (geometry-safe; equivalence gated).
**Base:** `feat/optimizer-path-qualification` @ PR-C (`7d746c2`)
**Date:** 2026-12-01
**Scope:** deepen the from-scratch path optimizer introduced in PR-C with
geometry-preserving rewrites (axis-aligned lines, zero-length removal, implied
closing lines, collinear coalescing) and replace the equivalence gate with a
robust "drawn-geometry" comparison. **Legacy `path-parser.ts` /
`path-shortener.ts` remain untouched** and stay blocked.

This complements `PATH-OPTIMIZATION.md` (PR-C) and `PATH-QUALIFICATION.md`
(why the legacy modules could not be reused).

---

## 0. Headline result

> PR-D improves on PR-C at **both** wired levels, with output that passes the
> (now stricter, representation-invariant) equivalence gate across the full
> 606-fixture corpus. SVGO 4.1.0 `default` remains the reference target.

| level        | PR-C      | PR-D (this) | SVGO 4.1.0 default |
| ------------ | --------: | ----------: | -----------------: |
| basic        |    0.00 % |      0.00 % |                  – |
| balanced     |    0.00 % |      0.00 % |                  – |
| aggressive   |   27.48 % | **28.25 %** |                  – |
| maximum      |   37.38 % | **37.53 %** |                  – |
| (SVGO)       |         – |           – |         **46.13 %** |

Evidence: `benchmarks/optimizer/results/pr-d.json` (per-fixture + summary),
compared against `pr-c.json`.

Per-fixture, PR-D is strictly better on **437 fixtures** and worse on 42 at
`maximum` (445/29 at `aggressive`); the net byte reduction improves at both
levels. No fixture became longer or non-equivalent.

---

## 1. Why "attribute / color / shape cleanup" was deferred

The Phase-A audit sequenced PR-D as "attribute/color/shape cleanup (#4) +
transform/group (#5)". A corpus survey conducted for this PR shows that on the
`assets/svges` corpus this work would yield **approximately zero** additional
reduction:

- **1312 `<path>` `d` values** — essentially all reducible geometry.
- **0 removable default attributes** (`fill="black"`, `stroke="none"`, etc.).
- **0 shortenable color literals** (`#rrggbb` → `#rgb` candidates).
- **1 `<g>`** element (nothing to collapse).
- **0 primitive shapes** (`rect`/`circle`/`ellipse`/`line`/`polyline`/`polygon`)
  convertible to/from paths.

The corpus is **path-only**. Attribute/color/shape/transform stages therefore
add risk (SVG semantics, paint inheritance, transform stacking) for no measured
gain on the target corpus. They are **deferred until a corpus that exercises
them is assembled**; PR-D instead deepens the path optimizer — the one stage
with measurable headroom against SVGO.

---

## 2. What ships

### 2.1 Geometry-preserving simplification (`simplifySegments`)

Applied to the absolute segment stream before candidate encoding. Every
transform is an **identity on rendered geometry**:

1. **Axis-aligned lines** — an `L` with `dy == 0` becomes `H`; with `dx == 0`
   becomes `V` (1 coordinate instead of 2).
2. **Zero-length removal** — an `L`/`H`/`V` that does not move the pen is
   dropped (except the final segment before a `Z`, which may be that `Z`'s
   implied closing line).
3. **Implied closing line** — a straight segment immediately before a `Z` that
   returns exactly to the current subpath start is dropped; `Z` draws it.
4. **Collinear coalescing** — consecutive `H` (or `V`) commands trace the same
   line; only the final endpoint is kept.

Tolerances here are exact (`===`): a *near*-axis-aligned segment is not
axis-aligned and must be preserved. Coordinate *rounding* happens later at
serialization and is separately gated.

### 2.2 Robust equivalence gate (`pathsEquivalent`)

The PR-C gate compared normalized *segment lists* index-by-index. That is fragile
once rounding is involved: a coordinate that rounds to an axis-aligned value can
flip an `L→H` decision on one side of the comparison but not the other, misaligning
every subsequent index and producing a **spurious "not-equivalent"** — which
silently disabled optimization on large files (a measured regression against
PR-C).

PR-D replaces it with a **drawn-geometry** comparison:

- Each path is resolved to a sequence of `ResolvedOp`s (`M`/`LINE`/`CUBIC`/`QUAD`/
  `ARC`/`CLOSE`) of **absolute** coordinates. `L`/`H`/`V` all collapse to a single
  `LINE` op; zero-length straights and an implied closing line are removed.
- Both sequences are **coalesced with the same tolerance** (a straight run split
  into several collinear pieces compares equal to the same run as one segment;
  axis tests are tolerance-aware so a rounded, no-longer-exactly-axis-aligned run
  coalesces the same way on both sides).
- Ops are then compared one-by-one within tolerance. **Arc flags are always
  exact** (never rounded).

`optimizePathData` resolves the **original's** drawn geometry once as the
reference and accepts a candidate only if it draws the same picture. This asks
the real correctness question — "does the output render the same image?" — and is
robust to absolute/relative spelling, `L↔H↔V`, collinear splitting, and rounding.

### 2.3 `S`/`T` correctness fix

`toAbsoluteSegments` expands `S`/`T` to their fully-resolved control points (6
and 4 values). The command encoders now emit `C`/`Q` (arity 6/4) for expanded
`S`/`T` — emitting shorthand `S`/`T` (arity 4/2) with an expanded group would have
mis-serialized them. Relative encoding of an expanded `S`/`T` likewise uses full
`c`/`q`.

---

## 3. Safety evidence

- **Corpus stress test** — 1312 `d` values in `assets/svges`, at precision 2 and
  1: **0 non-equivalent**, **0 longer**, **0 errors** (validated with the public
  `pathsEquivalent`). Raw `d` byte reduction: **29.01 % (p2) / 37.08 % (p1)**.
- **Unit tests** — `safe-path-optimizer.test.ts` gains a PR-D block (8 tests)
  asserting the observable rewrites (`H`/`V`, zero-length drop, implied-close
  drop, coalescing, rounding) and the gate's behaviour (accepts representation-
  only changes, rejects genuine geometric differences, including a changed arc
  flag). Full suite: **363 tests pass**.
- **Phase-0 gates** — `svg-semantic-preservation`, `svg-security-corpus`,
  `entrypoint-safety-matrix`, `configuration-pipeline-consistency`,
  `integrated-workflow-certification` all pass; `lint:budget` within budget.
- The sealed `balanced` level still requires byte-exact `d` and is unchanged
  (the safe-path stage is gated to `aggressive`/`maximum` only).

---

## 4. Honest limitations

- **SVGO still leads** (46.13 % vs 37.53 % at the deepest wired level). The
  remaining gap is dominated by curve reduction (segment→curve fitting / `C→S`
  path reconstruction) and multipass optimization, neither of which is
  geometry-trivial or attempted here.
- **One known conservative fallback**: a small number of very large files
  (e.g. `nasa.svg`) are left unoptimized rather than risk a rounding-boundary
  equivalence misjudgement. This is a **safe under-optimization**, not a
  correctness defect — such files are returned byte-identical to input.
- No attribute/color/shape/transform stages (see §1); deferred on measurement.

Parity with SVGO is **not** claimed. The improvements above are measured on the
`assets/svges` corpus with the same harness as the baseline.

---

## 5. Files

- `src/optimizers/safe-path-optimizer.ts` — simplification passes, drawn-geometry
  equivalence gate, `S`/`T` encoding fix.
- `src/__tests__/safe-path-optimizer.test.ts` — new "geometry-preserving
  deepening (PR-D)" block.
- `benchmarks/optimizer/results/pr-d.json` — measured results.
