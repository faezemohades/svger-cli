# Optional Dependencies

Core SVG-to-component generation does not require the visual rasterizer. The `--validate` feature
uses `pixelmatch`, `pngjs`, and a compatible `sharp` installation to rasterize and compare SVG
renderings.

## Runtime dependency set

The package declares its runtime dependency surface explicitly:

- `@babel/parser` is a **runtime dependency** (`dependencies`). The structural extractor used by
  `--validate` statically imports it in the shipped `dist/` code path, so it must be present for the
  CLI to load at all (this is why it is not a development-only dependency).
- `@vue/compiler-sfc`, `svelte`, and `@angular/compiler` are **not** hard runtime dependencies. They
  are loaded lazily, only when validating a component for that framework, through a guarded dynamic
  import. In this repository they are devDependencies (needed to type-check the dynamic import); in
  a consumer project, install the parser you need on demand:
  `npm install --save-dev @vue/compiler-sfc` / `svelte` / `@angular/compiler`.
- `pixelmatch` and `pngjs` are **optional dependencies**; `sharp` is installed on demand (see
  below).

If a framework parser is unavailable and `--validate` is requested for that framework, validation
fails closed with `E_VALIDATION_UNSUPPORTED` and prints the install command needed. Ordinary
generation for that framework (without `--validate`) is unaffected — for example a Vue build runs
fine even when `@vue/compiler-sfc` is absent.

> Note: `@angular/compiler@21` requires Node `^20.19 || ^22.12 || >=24`. On the Node 18 generation
> floor, ordinary Angular generation still works, but `--validate` for Angular requires a supported
> Node version plus the installed compiler.

## Runtime requirements

- Ordinary generation follows the package's declared Node.js floor: `>=18.17.0`.
- Rasterization requires Node.js `>=20.9.0` and `sharp >=0.35.5`.
- `sharp` is not installed automatically. This avoids selecting a native rasterizer version that is
  incompatible with the package's Node 18 generation floor.
- The loader rejects unsupported Node versions and `sharp` versions below the security floor before
  loading the native renderer. Installing an older `sharp` does not bypass this check.

The package manifest lists `pixelmatch` and `pngjs` as optional dependencies. To explicitly prepare
a project for visual validation, install the tested dependency set as development dependencies:

```sh
npm install --save-dev sharp@^0.35.5 pixelmatch pngjs
```

Then run:

```sh
svger build ./icons ./components --validate
```

On Node 18, normal SVG generation remains available, while rasterization is intentionally disabled.
If a required package is absent or incompatible, validation reports that it is unavailable and
provides installation guidance. This documentation does not claim a particular installation speed,
zero installation failures, or pixel identity across rendering environments.

## Visual-validation coverage

Validation reconstructs the rendered SVG structurally from the generated component source (rather
than scraping the first `<svg>` tag it finds). Each framework has a dedicated extractor; geometry,
colour, dimension, and visibility bindings are preserved where they can be resolved from the
component's render context.

- The extracted SVG is bound to the actual render path of the exported target component. An `<svg>`
  tree that is defined but never returned by the exported component (for example an unused helper or
  an unrelated fragment) is not treated as that component's rendering.
- A barrel/index re-export module is excluded from comparison. A generated module that was expected
  to render an SVG but renders no SVG root at all is reported as `E_VALIDATION_UNSUPPORTED` (it is
  never silently excluded). An empty source selection under `--validate` fails closed.
- Colour and geometry fallbacks that have a verifiable default (for example
  `props.fill || "#3b82f6"` or a chained `a || b || "#000"`) are resolved exactly to their terminal
  literal, so a changed default is detected as a regression. When a default cannot be resolved
  structurally (for example a binding derived from an unknown variable), validation reports
  `E_VALIDATION_UNSUPPORTED` and fails non-zero rather than silently discarding the binding.
- When the rasterizer is unavailable on an otherwise unchanged build, validation still runs and
  fails closed with `E_VALIDATION_UNAVAILABLE` instead of skipping comparison.

The real-engine validation suite (`tests/phase0/build-validation-real-engine.test.mjs` and the
companion fail-closed suite) self-skips when `sharp` is absent so the default CI matrix does not
fail on an unavailable engine. To guarantee the real engine is exercised, CI runs a dedicated
`Build Validation - Real Engine Qualification` job that installs the tested optional set on purpose
and then requires an explicit `PASS` from `scripts/report-validation-outcome.mjs`; a zero-exit
self-skip is reported as `SKIP` and fails that required job.

Known unsupported combinations:

- **Angular without TypeScript** — the Angular generator requires TypeScript output, so
  `framework: angular` + `typescript: false` fails generation before validation.
- Framework-specific dynamic expressions that are not part of the documented render context (for
  example `svg` template-literal placeholders outside `this.width`/`this.height` in Lit) are
  reported as `E_VALIDATION_UNSUPPORTED`.

## Package behavior

The rasterizer is loaded only when the visual validation path is requested. It is not a supported
public package subpath; use the CLI `--validate` option. `sharp` is not part of the automatic
package dependency set. No visual validation runs during ordinary generation or documentation page
load.

## Related documentation

- [Visual diff design](./archive/PHASE-6.3-VISUAL-DIFF-DESIGN.md)
- [Support matrix](./SUPPORT-MATRIX.md)
- [README](../README.md)

---

Last reviewed: 2026-10-20. Version 4.1.0 is planned and unreleased.
