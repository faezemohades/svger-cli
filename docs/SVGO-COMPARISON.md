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

The component-generation default is `basic`. The level selects an `OptConfig`
(`getDefaultOptConfig` in `src/optimizers/types.ts`) **and** which pipeline stages run via the
single authoritative wiring in `src/optimizers/production-optimizer.ts`
(`registerStandardStages` / `createProductionOptimizer`), shared by the processor and the benchmark
harness. (The standalone `optimize` command defaults to `balanced`.) Structural cleaners that are
present in the codebase but not in this matrix — path merging, shape conversion, transform baking,
path simplification by tolerance — are **not wired into the production pipeline**.

| Level             | Registered stages                                                       | Observable effect                                                                                                                                    |
| ----------------- | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `none`            | none                                                                    | **Byte-preserving.** XML declaration, comments, whitespace, and full numeric precision are all kept. Use for exact source preservation/debugging.   |
| `basic`           | `basic-cleaning`                                                        | Removes the XML declaration and comments and normalizes formatting whitespace.                                                                        |
| `balanced`        | `basic-cleaning`, `numeric`                                             | Adds `numeric` attribute handling (rounds numeric attributes; see note below).                                                                         |
| `aggressive`      | `basic-cleaning`, `numeric`, `safe-path` (precision 2), `attribute-cleanup` | Adds geometry-gated path rewriting at **nominal path precision 2**, hex shortening, provably-redundant default presentation attribute removal, and empty-group collapse. |
| `maximum`         | `basic-cleaning`, `numeric`, `safe-path` (precision 1), `attribute-cleanup` | Same stages as `aggressive` but `safe-path` at **nominal path precision 1**.                                                                          |

> **`maximum` is not guaranteed to be the smallest.** On the 606-fixture corpus `maximum` improves
> the per-fixture *median* over `aggressive` while producing slightly *more* aggregate bytes. Choose
> a level by measuring your own fixtures, not by assuming a strict size ordering.

> **`safe-path` is geometry-gated and fail-closed.** It edits `<path d>` in place via admitted
> source spans (never the lossy tree parser) and applies an equivalence gate bounded by a
> deterministic work budget; when equivalence cannot be certified it retains the original admitted
> path. See [`docs/optimizer/4.1.0-FREEZE-AND-HANDOFF.md`](./optimizer/4.1.0-FREEZE-AND-HANDOFF.md).
> The `numeric` stage rounds attribute values such as `x`, `y`, `width`, `cx`, `r`, and `viewBox`;
> it does not round path `d` coordinates (that is the job of `safe-path` at `aggressive`+).

```text
none       | <?xml version="1.0"?><!-- c --><svg ...><rect width="10.123456" fill="#ffffff"/></svg>
basic      | <svg ...><rect width="10.123456" fill="#ffffff"/></svg>      (cleaning only)
balanced   | <svg ...><rect width="10.123" fill="#ffffff"/></svg>         (numeric rounding)
aggressive | <svg ...><rect width="10.12" fill="#fff"/></svg>              (+ safe-path, attribute cleanup)
maximum    | <svg ...><rect width="10.1" fill="#fff"/></svg>               (safe-path precision 1)
```

The security re-scan (see [SVG Input Security Policy](./phase0-svg-input-security.md)) runs on
optimizer output at every level and fails closed if optimization were ever to reintroduce unsafe
content.

## Which level should I use?

- **`basic`** — the component-generation default and the conservative choice. Cleaning only;
  geometry is untouched.
- **`balanced`** — the standalone `optimize` default. Adds numeric attribute rounding (safe for
  attributes, path `d` is left alone).
- **`aggressive`** — adds geometry-gated `safe-path` (nominal precision 2) and attribute cleanup.
  Larger reductions; review path-heavy artwork. See the [freeze/handoff record](./optimizer/4.1.0-FREEZE-AND-HANDOFF.md).
- **`maximum`** — same stages as `aggressive` with `safe-path` at nominal precision 1. Improves the
  per-fixture median but is **not guaranteed** to be the smallest in aggregate; review output where
  exact geometry matters (logos, fine detail, small viewBox scales).
- **`none`** — bit-exact preservation of the source document structure; use only for debugging.

For **fidelity-sensitive artwork**, prefer `basic` or `balanced`, keep the original SVG files in
version control, and validate the generated output in a real renderer before shipping.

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

- **Fewer deformations than SVGO.** The production pipeline applies `basic-cleaning`, `numeric`,
  and (at `aggressive`/`maximum`) `safe-path` + `attribute-cleanup` (see the matrix above).
  Structural reductions common to SVGO presets (path merging, shape-to-path conversion, transform
  baking, path simplification by tolerance) are implemented in the codebase but are **not** applied
  during component generation. Expect smaller size deltas than an SVGO preset would produce on
  path-heavy inputs; this is intentional because those transforms carry higher geometry-fidelity risk.
- **Levels differ by stages, not just precision.** `basic` → `balanced` adds `numeric`;
  `balanced` → `aggressive` adds `safe-path` (precision 2) + `attribute-cleanup`; `maximum` differs
  from `aggressive` only in `safe-path` precision (1). Higher levels are not a guaranteed size
  ordering — measure per fixture.
- **Measured corpus result.** On the 606-fixture baseline corpus SVGer `maximum` achieved a 37.73 %
  aggregate raw reduction and a 47.91 % per-fixture median, versus SVGO 4.1.0 default 48.21 %
  aggregate / 46.13 % median. SVGer does not currently beat SVGO overall. Full method and figures:
  [freeze/handoff record](./optimizer/4.1.0-FREEZE-AND-HANDOFF.md#4-measured-results-verified-against-committed-artifacts).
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
