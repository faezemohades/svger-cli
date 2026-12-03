# SVGO 4.1.0 Baseline & SVGer Competitiveness Measurement — ED-SVGER-2026-03 Phase B

**Status:** VERIFIED (measured + reproducible)
**SVGer Git SHA:** `09acb07336a271d5fae196f738b6e166de1da53d`
**Benchmark harness:** `benchmarks/optimizer/` (this PR)
**Raw results:** `benchmarks/optimizer/results/baseline-2026-11-30.json`
**Run date:** 2026-11-30

> This document publishes **measured** numbers only. It makes **no** claim of
> SVGO parity or superiority. The data shows a large, honest gap that the
> subsequent phases (C–H) exist to close.

---

## 1. Reference environment (pinned)

| Item | Value |
|---|---|
| SVGO version | **4.1.0** |
| SVGO tarball | `https://registry.npmjs.org/svgo/-/svgo-4.1.0.tgz` |
| SVGO integrity (sha512) | `bkxnTg1kSU0guhIBmibA6UUhrQmPVA1XsQLN+ylCd+UWzbnLkySOcXpyk1mrl05f+pcaCx2eHb+sp6BgMZWX+Q==` |
| SVGO license | MIT |
| SVGO install location | isolated `/tmp/svger-bench-env` (NOT a svger-cli dependency) |
| Node.js | v24.13.1 |
| Platform | linux x64 |
| CPU | AMD Ryzen 9 7845HX (24 threads) |
| RAM | 33 GB |
| OS | Linux 6.12.112-1-MANJARO |
| SVGer wiring under test | At the time of this recording: `basic-cleaning` + `numeric` stages only. The current production wiring is broader — see [`4.1.0-FREEZE-AND-HANDOFF.md`](./4.1.0-FREEZE-AND-HANDOFF.md) §3. |

SVGO is installed in a **separate** environment with `npm install svgo@4.1.0
--no-save --no-package-lock`. It is never added to svger-cli's dependencies, and
no SVGO source is copied into the repository.

---

## 2. Corpus

| Item | Value |
|---|---|
| Corpus | `assets/svges/` (brand-logo development corpus) |
| Fixtures (valid) | **606** |
| Total input bytes | 1 060 415 |
| Manifest (digests) | `benchmarks/optimizer/fixtures.manifest.json` |
| Provenance | in-repo development corpus, documented in `docs/SAMPLE-SVGS-TESTING.md`; excluded from the npm package |

Feature coverage on this corpus (from the manifest):

| Tag | Count |
|---|---:|
| `path` | 606 |
| `bezier` | 585 |
| `fill-rule` | 214 |
| `group` | 1 |

**Coverage limitation (honest):** this corpus is dominated by *path-dense,
already-minified monochrome/multicolor logos*. It is excellent for the dominant
real-world workload (icon libraries) but under-represents gradients, patterns,
clips/masks, transforms, `<use>` reference graphs, text/`xml:space`, and very
large designer exports. Expanding to those categories (target ≥ 1 000 fixtures)
is tracked as Phase B follow-up; this baseline is therefore **specific to icon
workloads** and must not be generalized to grading, illustration, or
text-bearing SVGs without additional fixtures.

---

## 3. Method (like for like)

Track 1 — **raw SVG optimization**. For every fixture we measure byte size of:

- original input,
- SVGer optimized raw SVG (the optimizer output itself, **not** a component
  file), at each of `basic` / `balanced` / `aggressive` / `maximum`,
- SVGO 4.1.0 under three pinned configs (`benchmarks/optimizer/svgo-config.mjs`):
  - `default` — `preset-default` (`cleanupIds` disabled; no `removeViewBox`),
  - `precision2` — `preset-default` with numeric precision pinned to 2,
  - `multipass` — `preset-default` applied twice (labelled comparison only).

`cleanupIds` is disabled in all SVGO configs so ID rewriting does not distort the
raw-size comparison (SVGer does not rewrite IDs). `removeViewBox` is not added
(it changes scaling semantics).

> A full React/Preact/Vue/… **component** byte comparison (Track 2) is deferred
> to Phase E/G; it is never mixed into these raw-SVG numbers.

Gzip is available via `--gzip` but excluded from the committed result to keep the
artifact small; re-run with `--gzip` to reproduce.

---

## 4. Results (measured)

### 4.1 Per-engine reduction vs original

| Engine / level | fixtures | total out bytes | median reduction | p90 | p95 |
|---|---:|---:|---:|---:|---:|
| **svger_basic** | 606 | 1 060 414 | **0.00 %** | 0.00 % | 0.00 % |
| **svger_balanced** | 606 | 1 060 414 | **0.00 %** | 0.00 % | 0.00 % |
| **svger_aggressive** | 606 | 1 060 414 | **0.00 %** | 0.00 % | 0.00 % |
| **svger_maximum** | 606 | 1 060 414 | **0.00 %** | 0.00 % | 0.00 % |
| **svgo_default** | 606 | 549 170 | 46.13 % | 58.23 % | 62.50 % |
| **svgo_precision2** | 606 | 441 191 | 53.87 % | 65.96 % | 69.06 % |
| **svgo_multipass** | 606 | 546 330 | 46.15 % | 58.52 % | 63.04 % |

**All four SVGer levels are byte-identical** on this corpus: the only wired
transform that ever fires here is formatting-whitespace normalization, and these
logos are already minified (dense single-line paths), so it removes nothing.
SVGer's total output (1 060 414) is ~1 byte less than the input (1 060 415)
because of a single trailing-newline normalization; it is effectively 0 %.

### 4.2 SVGer(balanced) / SVGO(default) size ratio

| Metric | Value |
|---|---|
| median ratio | **1.856** |
| p90 | 2.394 |
| p95 | 2.667 |
| fixtures within 5 % of SVGO or better | **0.0 %** |
| fixtures better-or-equal | 0 |
| fixtures worse | **606 / 606** |

A ratio of 1.856 means SVGer's output is ~86 % larger than SVGO's for the
median icon.

### 4.3 Technique attribution (what actually matters)

Toggling SVGO plugins on the corpus (total bytes, 1 060 415 original):

| SVGO configuration | reduction |
|---|---:|
| `preset-default` (full) | 48.21 % |
| `preset-default` **without** `convertPathData` | **4.67 %** |
| precision 2 | 58.39 % |
| precision 3 | 48.21 % |
| precision 4 | 37.27 % |

**Path-data optimization is ~90 % of the achievable reduction on this workload**
(≈44 of ≈48 points). Precision is the next lever (each step ≈ ±10 points).
Attribute/color/shape/group cleanups together yield < 5 %.

---

## 5. Honest verdict against the pre-declared targets (Phase H1)

Targets are *engineering goals*, evaluated here for the first time. **All are
currently unmet.**

| Target | Status | Actual |
|---|---|---|
| Median raw-SVG ratio `SVGer/SVGO ≤ 1.00` | **FAILED** | 1.856 |
| ≥ 75 % of fixtures within 5 % of SVGO or better | **FAILED** | 0 % |
| No unexplained critical visual/semantic regression | NOT STARTED (no active stages yet) | n/a |
| No security boundary regression | PASS (unchanged) | n/a |
| Deterministic output across runs | PASS (whitespace-only, deterministic) | verified |
| Bounded processing & memory | PASS (tiny inputs; see Phase D/G) | n/a |

These numbers are the **starting point**, not a result to market. The plan in
`ARCHITECTURE-AUDIT.md` §6 (path-data optimization first, then context-aware
precision, supported by a lossless parse-and-edit layer) is the route to
narrowing the gap.

---

## 6. Reproduce

```sh
# 1. build svger-cli optimizers
npm ci && npm run build

# 2. fixture manifest (digests)
node benchmarks/optimizer/manifest.mjs

# 3. isolated SVGO 4.1.0 (never a repo dependency)
mkdir -p /tmp/svger-bench-env && cd /tmp/svger-bench-env \
  && echo '{"type":"module","private":true}' > package.json \
  && npm install svgo@4.1.0 --no-save --no-package-lock && cd -

# 4. run the benchmark (Track 1)
SVGO_MODULE=/tmp/svger-bench-env/node_modules/svgo/lib/svgo-node.js \
  node benchmarks/optimizer/run.mjs \
  --json benchmarks/optimizer/results/baseline-2026-11-30.json
```

On a different host, treat the numbers as descriptive, not comparable
guarantees: config, Node version, and machine change results.

---

## 7. Limitations

- Corpus is icon/logos only (see §2); results are workload-specific.
- Track 2 (component output) not yet measured.
- Latency/memory are not yet reported per-fixture (Phase G will add controlled
  timing; shared-runner timings are not used as gates).
- Visual/semantic equivalence of any *active* stage is not yet assessed because
  no geometry-changing stage is active yet.
