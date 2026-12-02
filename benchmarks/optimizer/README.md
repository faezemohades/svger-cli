# Optimizer benchmark harness (ED-SVGER-2026-03 Phase B)

Reproducible measurement of the svger-cli optimizer against **SVGO 4.1.0** on a checked-in corpus.
This harness is evidence-only: it does not change the optimizer, and SVGO is **never** a dependency
of svger-cli.

See [`docs/optimizer/SVGO-4-BASELINE.md`](../../docs/optimizer/SVGO-4-BASELINE.md) for the current
measured baseline and
[`docs/optimizer/ARCHITECTURE-AUDIT.md`](../../docs/optimizer/ARCHITECTURE-AUDIT.md) for the
architecture findings.

## Files

| File                     | Purpose                                                                                                                              |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| `run.mjs`                | Track-1 (raw SVG) runner: per-fixture bytes for SVGer (all levels) and SVGO (pinned configs), with summary stats and `--json` output |
| `svgo-config.mjs`        | Pinned SVGO 4.1.0 configs (`default`, `precision2`, `multipass`)                                                                     |
| `manifest.mjs`           | Emits the fixture manifest (name, bytes, sha256, feature tags)                                                                       |
| `fixtures.manifest.json` | Committed manifest for the current corpus (integrity + drift detection)                                                              |
| `results/`               | Committed machine-readable results                                                                                                   |

## Prerequisites

```sh
npm ci && npm run build          # produces dist/optimizers/*.js used by the runner
```

SVGO 4.1.0 must be installed in an **isolated** environment so it is not added to this project's
dependency graph:

```sh
mkdir -p /tmp/svger-bench-env && cd /tmp/svger-bench-env
echo '{"type":"module","private":true}' > package.json
npm install svgo@4.1.0 --no-save --no-package-lock
```

## Run

```sh
# regression manifest
node benchmarks/optimizer/manifest.mjs

# full corpus benchmark (Track 1), writing machine-readable results
SVGO_MODULE=/tmp/svger-bench-env/node_modules/svgo/lib/svgo-node.js \
  node benchmarks/optimizer/run.mjs \
  --json benchmarks/optimizer/results/baseline-2026-11-30.json

# options
#   --corpus <dir>        fixture directory (default: assets/svges)
#   --limit <n>          first n fixtures only (quick smoke)
#   --gzip               also record gzip byte sizes
#   --brotli             also record brotli byte sizes (q11 / window 22)
#   --timing             record per-fixture runtime (ms) per level + peak RSS
#   --safe-path-reasons  record, per fixture, whether the safe-path equivalence
#                        gate admitted a rewrite or returned the original
#   --svgo-module <path> alternate SVGO Node entry (or set SVGO_MODULE)
```

The `--brotli`, `--timing` and `--safe-path-reasons` flags are the PR-G2B.2 §7 addendum. They are
opt-in so the historical baselines remain reproducible byte-for-byte without them. See
[`docs/optimizer/PR-G2B2-EQUIVALENCE-QUALIFICATION.md`](../../docs/optimizer/PR-G2B2-EQUIVALENCE-QUALIFICATION.md)
§7.

## Output

- A human summary table (per engine/level: fixtures, total output bytes, median / p90 / p95 %
  reduction) and the `SVGer(balanced) / SVGO(default)` size ratio.
- JSON with `meta` (node/platform/corpus/SVGO version), `summary`, `fixtures` (digests) and
  `perFixture` (bytes + reduction for every fixture and engine).

## Fairness rules

- Track 1 compares **raw SVG to raw SVG** only. A generated component file is never compared against
  SVGO's raw output.
- SVGer is measured with the **same** wiring production uses (`basic-cleaning` + `numeric`). If
  wiring changes, the runner's `createOptimizer` must be updated to match, and the baseline
  re-measured.
- SVGO configs are explicit and pinned in `svgo-config.mjs`.
- No favorable filtering: unsupported/malformed inputs are reported, not dropped.
