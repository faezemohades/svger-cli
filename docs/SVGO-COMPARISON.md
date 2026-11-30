# SVGO Comparison and Reproducible Optimization Baseline

This document explains how SVGER-CLI's built-in optimizer relates to
[SVGO](https://github.com/svg/svgo), describes the behavior each `svgerOptimizationLevel` actually
produces in the component-generation pipeline, and gives a reproducible procedure for anyone who
wants to measure the two tools side by side on their own fixtures.

It intentionally publishes **no** cross-tool speed or size numbers as product claims. The repository
[performance evidence policy](./performance/REAL-WORLD-BENCHMARKS.md) prohibits unsourced competitor
estimates; any comparison published from this procedure must include exact versions, fixture data,
raw output, and host metadata. Treat results from different hosts or runs as descriptive, not
comparable guarantees.

## Relationship to SVGO

SVGER-CLI does not bundle or call SVGO at runtime. Its dependency surface is intentionally minimal
(the only runtime dependency is `@babel/parser`), and optimization is performed by the internal
`OptimizerPipeline` in `src/optimizers`. SVGO remains available to consumers of SVGER-CLI's output
as a downstream step if they choose to run it themselves.

Because SVGER-CLI generates framework components (React, Preact, Solid, Vue, Svelte, Angular, Lit,
vanilla, React Native), its optimizer also performs component-oriented transforms that a generic SVG
optimizer does not: JSX attribute-name conversion for JSX frameworks, inline-style-to-object
conversion, and framework-specific attribute handling. These run _after_ generic structural
optimization and are not comparable one-to-one with an SVGO plugin list.

### The `svgo` option is deprecated

The legacy `svgo` integration option is **deprecated and has no effect**. It is accepted for
backward compatibility and emits a one-time warning. Use `svgerOptimizationLevel` instead (exposed
internally as the `optimizationLevel` field of `ComponentGenerationOptions`):

```js
// Vite
svgerVitePlugin({ svgerOptimizationLevel: 'balanced' });

// Rollup
svgerRollupPlugin({ svgerOptimizationLevel: 'aggressive' });

// Babel / Webpack (plugin and loader) / Next.js all accept the same option.
```

All integrations resolve `svgerOptimizationLevel` through a single helper so the policy cannot be
silently dropped on one entry point and honored on another.

## Optimization levels

The default is `basic`. The level selects an `OptConfig` (`getDefaultOptConfig` in
`src/optimizers/types.ts`) **and** which pipeline stages run (`createOptimizer` in
`src/processors/svg-processor.ts`). The component-generation path currently registers only the
`basic-cleaning` and `numeric` stages; several cleaners and the richer stages (path merging, group
collapsing, shape conversion, transform baking, path simplification) are present in the codebase but
are **not wired into this pipeline**. This document describes the behavior you actually get, which
was verified against the built `dist/` (see "What is and is not claimed" and the probe below) — not
the aspirational `OptConfig` flags.

| Level             | Pipeline stages              | Observable effect (measured)                                                                                                                                                       |
| ----------------- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `none`            | none registered              | **Byte-preserving.** XML declaration, comments, whitespace, and full numeric precision are all kept. Use for exact source preservation/debugging.                                  |
| `basic` (default) | `basic-cleaning` + `numeric` | Removes the XML declaration and comments, normalizes formatting whitespace, shortens hex colors (`#ffffff` → `#fff`), and rounds numeric attribute values to **3 decimal places**. |
| `balanced`        | `basic-cleaning` + `numeric` | Identical output to `basic` for the current pipeline (the `balanced`-only `OptConfig` flags such as hidden-element removal are not applied by the basic cleaners).                 |
| `aggressive`      | `basic-cleaning` + `numeric` | Same cleaning as `basic`, but numeric attribute values are rounded to **2 decimal places**.                                                                                        |
| `maximum`         | `basic-cleaning` + `numeric` | Same cleaning as `basic`, but numeric attribute values are rounded to **1 decimal place**.                                                                                         |

> **Precision applies to numeric attributes, not path data.** The `numeric` stage transforms
> attribute values (e.g. `x`, `y`, `width`, `cx`, `r`, `viewBox`) but deliberately leaves the path
> `d` attribute untouched, because rounding path coordinates independently of a path-aware
> simplifier can deform geometry. Measured on the built `dist/`: `<path d="M1.23456 …">` is
> unchanged at every level, while `<rect x="1.23456">` becomes `1.235` / `1.23` / `1.2` at
> `basic` / `aggressive` / `maximum` respectively. To round path data you must add the (currently
> unregistered) `pathOptimizationStage`, which is off by default at every level.

Example (built `dist/`, input `width="10.123456" fill="#ffffff"` plus an XML declaration and a
comment):

```text
none       | <?xml version="1.0"?><!-- c --><svg ...><rect width="10.123456" ... fill="#ffffff"/>...</svg>
basic      | <svg ...><rect width="10.123" ... fill="#fff"/>...</svg>
balanced   | <svg ...><rect width="10.123" ... fill="#fff"/>...</svg>
aggressive | <svg ...><rect width="10.12" ... fill="#fff"/>...</svg>
maximum    | <svg ...><rect width="10.1" ... fill="#fff"/>...</svg>
```

The security re-scan (see [SVG Input Security Policy](./phase0-svg-input-security.md)) runs on
optimizer output at every level and fails closed if optimization were ever to reintroduce unsafe
content.

## Which level should I use?

- **`basic`** — the default and the recommended choice. Removes comments/declaration, normalizes
  formatting, shortens colors, and rounds coordinates to a safe 3 decimals while preserving
  geometry.
- **`balanced`** — currently produces the same output as `basic`; kept for forward compatibility as
  additional balanced-level stages are wired in.
- **`aggressive`** — identical cleaning to `basic` but with 2-decimal coordinate rounding. Slightly
  smaller output; review path-heavy artwork where sub-hundredth precision matters.
- **`maximum`** — identical cleaning to `basic` but with 1-decimal coordinate rounding. Smallest
  numeric payload; review output before shipping where exact geometry matters (logos, fine detail,
  small viewBox scales).
- **`none`** — bit-exact preservation of the source document structure; use only for debugging.

## Reproducible comparison procedure

To measure SVGER-CLI against SVGO on your own fixtures, follow this procedure and keep the raw
artifacts. **Do not** publish a result without the exact versions and fixture data.

1. **Pin versions.** Record `node --version`, `npm --version`, the SVGER-CLI package version, and
   the SVGO version you install for comparison.
2. **Build SVGER-CLI** from the checkout you are measuring:
   ```sh
   npm ci
   npm run build
   ```
3. **Install SVGO only in a scratch directory** (it is not a dependency of SVGER-CLI):
   ```sh
   mkdir /tmp/svger-vs-svgo && cd /tmp/svger-vs-svgo
   npm init -y
   npm install svgo@<pinned-version>
   ```
4. **Use a fixed, checked-in fixture set.** Record the byte size and element count of every input.
5. **Run SVGER-CLI's optimizer** on each fixture at each level (`none` through `maximum`) via the
   public API, and record output byte size and a structural digest:
   ```js
   import { SVGProcessor } from '<checkout>/dist/processors/svg-processor.js';
   import { OptLevel } from '<checkout>/dist/optimizers/types.js';

   const processor = new SVGProcessor();
   for (const level of Object.values(OptLevel)) {
     const out = await processor.cleanSVGContent(source, {}, level);
     // record: fixture, level, bytes, sha256(out)
   }
   ```
6. **Run SVGO** with a fixed, recorded plugin configuration (default preset or an explicit list) on
   the same fixtures. Record the SVGO config verbatim.
7. **Measure wall-clock time fairly.** Warm up, capture multiple samples, and report median and p95
   — never a single run. Use the same process for both tools, alternating samples to reduce drift.
8. **Publish the raw JSON** (inputs, versions, configs, per-sample timings, output sizes/digests) so
   the result can be re-run. State host load and runtime explicitly.

The opt-in [local evaluation workflow](./EVALUATION.md) (`npm run evaluate:local`) establishes the
same methodology standards (deterministic fixtures, environment metadata, median/p95) for internal
compiler comparisons; reuse its conventions when producing a public report.

## Limitations

These are known, deliberate limitations of the current optimizer and comparison approach:

- **Fewer deformations than SVGO.** The component pipeline applies only the `basic-cleaning` and
  `numeric` stages. Structural reductions common to SVGO presets (path merging, group collapsing,
  shape-to-path conversion, transform baking, path simplification by tolerance) are implemented in
  the codebase but are **not** applied during component generation. Expect smaller size deltas than
  an SVGO preset would produce on path-heavy inputs; this is intentional because those transforms
  carry higher geometry-fidelity risk.
- **Precision-only level separation.** Beyond `basic`, levels differ only in numeric rounding
  precision (3 → 2 → 1 decimals). There is no additional structural optimization at higher levels in
  the current pipeline.
- **No bundled SVGO.** SVGER-CLI cannot be compared to a version of SVGO it does not ship. You must
  install SVGO separately and record its version and plugin config; comparisons are only meaningful
  when both tools are pinned and run on identical fixtures.
- **Not a size guarantee.** Reported sizes depend on the input; a level that shrinks one fixture may
  grow another (e.g., escaping or attribute ordering). Measure per fixture.
- **Security policy, not sanitizer.** Re-screened output is validated against the unsafe-input
  policy; it is not a general-purpose sanitizer for arbitrary XML. See the
  [SVG Input Security Policy](./phase0-svg-input-security.md) for the accepted subset and the
  [security policy](../SECURITY.md) for scope.

## What is and is not claimed

- **Not claimed:** any specific speedup, size reduction, or ranking versus SVGO. The two tools
  optimize for different outputs (SVG text vs. framework components) and any number depends on the
  fixture set and host.
- **Claimed:** SVGER-CLI's optimizer levels are deterministic for a given input and level, run a
  security re-scan on their output, and are consistent across all integrations via a single
  resolution path. The per-level effects documented above were measured against the built `dist/`.
  Those properties are covered by the test suite (`src/__tests__/svg-processor.test.ts`,
  `tests/integrations/*`) and the phase-0 security corpus.
