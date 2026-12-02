# PR-G2A — Exact leading-zero elision (qualification)

> ED-SVGER-2026-03 · follow-on to PR-G1. Evidence-only companion to the code
> change in `src/optimizers/safe-path-optimizer.ts`.
>
> Scope: **only** the exact textual rewrite `0.5 → .5` and `-0.5 → -.5`.
> This PR does **not** touch precision-fallback or C→S shorthand (later,
> separate PRs).

## 1. What changed

`serializePathData` now runs every emitted number token (already produced by
`formatNumber`) through a small, exact `elideLeadingZero` helper, and it
separates the two dangerous adjacencies that this rewrite introduces:

1. **Arc-flag adjacency.** An arc flag is a single `0`/`1` character. Gluing an
   elided `.5` after a flag `1` reads as the single number `1.5`. The serializer
   now forces a separator after any arc flag (parameter positions 3 and 4 of a
   7-parameter arc group).
2. **Integer-then-fraction adjacency.** A token may be glued to a following `.5`
   only when the *previous* token already contained a decimal point (`1.5.5`
   re-tokenizes as `1.5`, `.5`). An *integer* previous token must be separated:
   `-1` + `.53` would otherwise read as `-1.53`.

Both are exact: the emitted token parses (SVG 1.1 §8.3.1) to the **identical
float64 value**, so geometry cannot change. `formatNumber`'s public contract is
unchanged (it still returns `0.5`).

## 2. Correctness evidence

Test matrix in `src/__tests__/safe-path-optimizer.test.ts` —
`describe('… leading-zero elision (PR-G2A)')` (13 tests):

- exact elision + float round-trip of `0.1 … -0.125`;
- integers (`0`, `10`, `100`, `-5`) and canonical `-0 → 0` untouched;
- idempotence (re-serializing the optimized path is a fixed point);
- consecutive-decimal adjacency (`1.5.5 == 1.5,.5`);
- **arc flag / rotation / flag→flag** adjacency never fuses tokens;
- absolute + relative arcs with fractional endpoints and radii;
- very small / very large magnitudes;
- no bare `.`/`-.` token;
- randomized property (60 deterministic streams): serialize→reparse preserves
  geometry within one rounding step and is idempotent.

Full gate at head (`perf/pr-g2a-leading-zero`, based on `ccfb962`):
`lint:budget` PASS (0 errors, 14/14 warnings) · `typecheck` clean · `build` OK ·
`test:jest` **410/410** (397 + 13 new).

### Real-renderer visual qualification

`tests/optimizer/visual-qualification.test.mjs` with `sharp 0.35.6`
(`--no-save`; `package.json`/lock untouched):

```
PASS visual-qualification: 3696 comparisons across 616 fixtures × 2 levels × 3 viewports.
PASS visual-qualification: worst observed mismatch 0.0353% (corpus:diners-club.svg maximum square@1x).
```

Identical worst-case to the PR-G1 baseline — no new visible difference.

## 3. Quantified impact (606-fixture corpus `assets/svges`, SVGO 4.1.0 pinned)

Measured at the **same revision**, elision disabled vs enabled (temporarily
stashed, rebuilt; nothing else differs). Results:
`benchmarks/optimizer/results/pr-g2a-{BEFORE,AFTER}-same-rev.json`.

| SVGer level | before (B) | after (B) | saved | saved % | median red. before → after |
|-------------|-----------:|----------:|------:|--------:|----------------------------|
| aggressive  |    718,529 |   635,583 | 82,946 | 11.54% | 33.39% → **40.54%** |
| maximum     |    605,006 |   534,652 | 70,354 | 11.63% | 43.83% → **50.12%** |

Per-fixture (SVGer `maximum`): **571 improved, 35 unchanged, 0 worse**. Same at
aggressive.

### Against SVGO default

SVGO default total = **549,170 B** (unchanged). SVGer `maximum` (after) =
**534,652 B** is now **smaller than SVGO default** on the whole corpus.

- **Regression-watch set (260 fixtures where SVGer ≤ SVGO before): all 260 still
  ≤ SVGO after — 0 broke.**
- **New wins: 123 fixtures** that previously lost now beat SVGO default
  (SVGer-≤-SVGO count rises 260 → 383).

### Compression (gzip)

`benchmarks/optimizer/results/pr-g2a-{BEFORE,AFTER}-gzip.json`:

| level | raw saved | gzip before → after | gzip saved |
|-------|----------:|---------------------|-----------:|
| aggressive | 82,946 B (11.54%) | 330,340 → 310,247 B | 20,093 B (6.08%) |
| maximum    | 70,354 B (11.63%) | 282,075 → 265,448 B | 16,627 B (5.89%) |

### Latency / memory

`time-engines.mjs` (warmup 2, iters 7), whole-corpus pass, `svger_maximum`:
**270.1 ms → 260.1 ms** median — within noise; no regression (shorter strings
are marginally cheaper to emit). Elision is O(1) per token and allocates no
buffers, so peak RSS is unchanged.

## 4. Scope / safety notes

- No precision-fallback, no C→S, no arc simplification in this PR.
- `governance/release-policy.json` unchanged; `publishingAuthorized: false`
  (SEC-INC-001) still blocks any release action.
- Pre-existing, **out-of-scope** finding surfaced while writing the randomized
  property test (reported separately, NOT fixed here): `simplifySegments` pass 3
  and the gate's `coalesceLines` merge consecutive same-axis `H`/`V` runs into a
  single command **without checking monotonicity**, so a backtracking run
  (e.g. `M0 0H10H5 → M0 0H5`) is mis-considered equivalent. That is unrelated to
  elision (reproduces at `ccfb962`) and should be tracked as its own fix.
