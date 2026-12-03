# Optimizer Architecture Audit — ED-SVGER-2026-03 Phase A

**Status:** VERIFIED (evidence-based; measured on the repository corpus)
**Base:** `main` @ `09acb07336a271d5fae196f738b6e166de1da53d` (after PR #29)
**Audit date:** 2026-11-30
**Author role:** optimizer engineering (audit only — no optimizer rewrite authorized by this document)

This document records the *actual, measured* behaviour of the svger-cli optimizer
before any optimization changes. It deliberately separates what code **exists**
from what code **runs**, and what **changes output bytes**. Every claim below
has a reproduction command.

> **Historical record — superseded for current behavior.** The findings below
> describe `main` @ `09acb073` (2026-11-30), before the PR-D…PR-G series. The
> production pipeline has since been extended: `aggressive`/`maximum` now also
> register `safe-path` and `attribute-cleanup`. For the current stage matrix,
> measured results, and freeze status see
> [`4.1.0-FREEZE-AND-HANDOFF.md`](./4.1.0-FREEZE-AND-HANDOFF.md). Sections 1, 2,
> 4, and 5 below should be read as audit-time snapshots, not as the present state.

---

## 0. Headline finding

> The production optimizer is, in effect, a **formatting-whitespace normalizer**.
> On the 606-file brand-logo corpus it reduces total bytes by **0.00%** at every
> level (`basic`, `balanced`, `aggressive`, `maximum` produce byte-identical
> output), while SVGO 4.1.0 (pinned `preset-default`) reduces the same corpus by
> **46.13%** at the median. The median `SVGer(balanced) / SVGO(default)` size
> ratio is **1.856** — SVGer output is ~86 % larger.

This is not a tuning problem; the path/numeric/shape/transform optimizer stages
required to close the gap are **implemented but not wired** into the production
pipeline, and the two modules that *are* wired (`basic-cleaning`, `numeric`)
either no-op or skip the attributes that matter (`d`, `points` precision).

See `SVGO-4-BASELINE.md` for the full measurement and `benchmarks/optimizer/`
for the reproducible harness.

---

## 1. What actually runs (production call graph)

```
CLI `build`/`generate`/`optimize`
  └─ SVGCompilerApplicationService / SVGService
       └─ SVGProcessor.generateComponent / processSVGFile
            └─ SVGProcessor.cleanSVGContent
                 ├─ applySVGInputSafety  (security: real, bounded scanner)
                 └─ OptimizerPipeline.optimize
                      └─ SVGProcessor.createOptimizer(level)   ← ONLY 2 STAGES WIRED
                           ├─ 'basic-cleaning'  → basicCleaningStage   (level != none)
                           └─ 'numeric'         → numericStage         (balanced/aggressive/maximum)
                 └─ applySVGInputSafety  (re-scan output, reject)

Framework path (generateFrameworkComponent)
  └─ PerformanceEngine.optimizeSVGContent   ← NO-OP (all strategies return input)

Jest transformer (jest-preset)
  └─ cleanSVGContentSync   ← separate regex cleaner (DESTRUCTIVE; strips xmlns/title/desc/metadata)
```

**`SVGProcessor.createOptimizer` (verbatim, `src/processors/svg-processor.ts`):**

```ts
private createOptimizer(level: OptLevel): OptimizerPipeline {
  const optimizer = new OptimizerPipeline(getDefaultOptConfig(level));
  if (level !== OptLevel.NONE) {
    optimizer.registerStage('basic-cleaning', basicCleaningStage);
  }
  if (level === BALANCED || AGGRESSIVE || MAXIMUM) {
    optimizer.registerStage('numeric', numericStage);
  }
  return optimizer;
}
```

That is the **entire** production pipeline. Nothing else is registered.

---

## 2. Stage inventory

Legend — **Implemented**: code exists. **Wired**: registered on the production
pipeline. **Used at level**: which `svgerOptimizationLevel` reaches it. **Safe**:
per the current security/semantic policy. **Effect**: measured change on the
606-logo corpus (see §4).

| Stage | Implemented | Wired | Used at level | Semantically safe | Visual tests | Measured effect (corpus) |
|---|---|---|---|---|---|---|
| Basic cleaning (XML decl / comments / whitespace) | Yes (`basic-cleaner.ts`) | **Yes** | basic+ | Mostly (whitespace only) | partial | ~0.75 % on *small formatted* icons; **0.00 %** on minified logos |
| Numeric (attr precision) | Yes (`numeric-optimizer.ts` / `numericStage`) | **Yes** | balanced+ | Yes (guarded) | no | **0 %** — skips `d`, `points`; only tiny gains on attr numbers |
| Style (colors) | Yes (`style-optimizer.ts`) | **No** | — | unclear (tree) | no | 0 % (wired `shortenColors` never fires on corpus; 0/18 changed) |
| Transform optimization | Yes (`transform-optimizer.ts`) | **No** | — | untested | no | 0 % |
| Transform collapsing | Yes (`transform-collapsing.ts`) | **No** | — | untested | no | 0 % |
| Group collapsing | Yes (`collapse-useless-groups.ts`, `tree-stages`) | **No** | — | untested | no | 0 % |
| Path optimization | Yes (`path-parser`, `path-shortener`, `command-optimizer`) | **No** | — | parser unqualified (see §3) | no | 0 % (would be the dominant lever — see §4) |
| Path simplification (lossy) | Yes (`path-simplifier.ts`) | **No** | maximum (config only) | lossy | no | 0 % |
| Shape conversion | Yes (`shape-conversion.ts`) | **No** | — | untested | no | 0 % |
| ID optimization | **No** (no rewriter) | No | — | — | no | 0 % |
| Move attrs to parent | Yes (`move-attrs-to-parent.ts`) | **No** | — | untested | no | 0 % |
| Remove unused defs | Yes (`remove-unused-defs.ts`) | **No** | — | untested | no | 0 % |
| Remove hidden/empty | Yes (`remove-hidden-empty.ts`) | **No** | — | untested | no | 0 % |

**Conclusion of A1a:** twenty-plus optimizer modules exist; **two** run. The rest
are dead in production and must be *qualified* (parser + serializer + semantics)
before wiring, not simply switched on.

---

## 3. Parser / serializer fidelity audit (A2)

### 3.1 Lightweight tree parser (`svg-tree-parser.ts`) — NOT lossless

Used by every tree-based stage (`style`, `transform`, `transformCollapsing`,
`pathOptimization`, `pathSimplification`, `advanced`). Findings:

| Property | Preserved? | Evidence |
|---|---|---|
| Namespaces / qualified names | **Partially** | attribute regex `[a-zA-Z][a-zA-Z0-9-:]*` keeps `xlink:href` but there is no ns resolution |
| XML entities | **No** | values captured raw; `&amp;` etc. not decoded/round-tripped |
| Text content & `xml:space` | **No** | `parseChildren` does `textContent.trim()` and serializer re-trims; whitespace significance lost |
| Significant whitespace | **No** | `.trim()` in both parse and serialize |
| CDATA | **No** | not recognized; treated as malformed text |
| Attribute semantics | **Mostly** | order kept, but `<`/`>` etc. not validated |
| Nested structures | **Yes (basic)** | recursive descent with `findClosingTag` |
| `<defs>` / `<use>` | Structure kept | references not resolved |
| CSS / presentation attrs | Structure kept | style/script content preserved raw |
| Gradient / clip relationships | Structure kept | not semantically tracked |
| Accessibility metadata | **At risk** | unsupported tags are *dropped entirely* |

**Unsupported-element data loss:** `parseChildren` skips elements not in
`SUPPORTED_ELEMENTS` by jumping past their closing tag (`findClosingTag`), i.e.
the element and its content vanish from the tree. This means the tree stages
would silently delete any element outside the hard-coded allowlist.

**Verdict:** the tree parser is **not fit to gate advanced optimization**.
Per ED-SVGER-2026-03 §A2 we must not enable tree-based stages on it.

### 3.2 Minified serializer (`tree-serializer.ts`) — normalizes content

- Escapes attributes/text on *write* but **never unescapes on read**, so a raw
  `&amp;` becomes `&amp;amp;` after a parse→serialize round-trip (double-escape).
- Minified mode **drops all comments** and **trims text**.
- No CDATA path.
- `selfClosing` collapses any childless element to `<x/>` (fine for SVG, but
  combined with trim it changes text-only elements).

**Verdict:** not lossless; combined with §3.1 it forbids enabling the tree stages
until replaced.

### 3.3 Path parser/shortener (`path-parser.ts`, `path-shortener.ts`, `command-optimizer.ts`)

- Exists and is the intended basis for `pathOptimizationStage`.
- **Not qualified**: no property/grammar tests; `parse → serialize → parse`
  round-trip fidelity, arc-flag handling, scientific notation, and
  implicit-command handling are unproven.
- Per ED-SVGER-2026-03 §14, **do not activate `pathOptimizationStage` until its
  parser, serializer, path semantics, and visual fidelity are qualified.**

### 3.4 The one good parser we already have: the security scanner

`src/security/svg-xml-safety.ts` is a **real, bounded, namespace-aware XML
scanner**. With `collectDocument: true` it builds an `AdmittedSVGDocument` that
retains: namespaces (resolved to `namespaceUri`), qualified names, decoded
attribute values, text vs CDATA vs comment node kinds, and **source spans**
(`start`/`end` in UTF-16 code units) for every element, attribute and text node.
It enforces depth (256), element (100k), attribute (256/250k), decoded-text
(10 MB) and total-input budgets *before* building anything expensive.

**This is the safe foundation for a future lossless, span-based optimizer** — and
crucially, source spans enable *in-place, byte-range* edits (the same
non-destructive technique used for the index barrel in PR #29) rather than a
lossy re-serialization. Any parser replacement should be justified against this
existing infrastructure rather than introducing a new dependency.

---

## 4. Optimization authority consolidation (A3)

There are **four** different "optimization" meanings in the codebase today:

1. **`OptimizerPipeline`** (via `SVGProcessor.cleanSVGContent`) — the only path
   that does *anything* (whitespace + a little numeric). Reached by `build`,
   `generate`, `optimize`, and integration `generateComponent`.
2. **`PerformanceEngine.optimizeSVGContent(content, level)`** — reached by
   `SVGProcessor.generateFrameworkComponent`. **All three strategies
   (`fast`/`balanced`/`maximum`) return the input unchanged** (`applyFastOptimizations`
   → `return content`). It is a **no-op**, and its `level` strings
   (`'fast' | 'balanced' | 'maximum'`) do **not** match `OptLevel`
   (`'none'|'basic'|…`).
3. **Jest `cleanSVGContentSync`** — a *separate* regex cleaner that removes
   `xmlns`, `<title>`, `<desc>`, `<metadata>` and collapses whitespace. This is
   **destructive** (drops accessibility metadata and the namespace) and
   **diverges** from the `OptimizerPipeline` used everywhere else.
4. **The deprecated `svgo` option** — accepted, warned once, no effect
   (documented in `SVGO-COMPARISON.md`).

**Risk:** the same public "optimization level" produces different results
depending on which entry point is used (`generateComponent` vs
`generateFrameworkComponent` vs the Jest transformer). For example,
`generateFrameworkComponent` performs **no** optimization at all, and the Jest
path performs **destructive** cleaning that neither of the others does.

**Required direction (Phase G/F, not this PR):** a single authoritative pipeline
whose level semantics are identical across every entry point, with the Jest
sync path explicitly documented as a *separate compatibility transform* (or
retired in favour of an async transform). A legacy path may remain only if its
divergence is documented and tested.

**Note on `OptConfig` vs reality:** `getDefaultOptConfig(level)` sets many flags
(`enablePathOptimization`, `shapeConversion`, `collapseGroups`, …) that are
**never consulted by the wired pipeline** because the corresponding stages are
never registered. Config flags therefore do **not** imply behaviour. This is
exactly the "do not infer behaviour from flags/comments" warning in §A1.

---

## 5. Measured baseline (summary)

Full numbers and method in `SVGO-4-BASELINE.md`. Corpus: `assets/svges/` (606
logos, 1 060 415 bytes; manifest in `benchmarks/optimizer/fixtures.manifest.json`).

| Engine / level | fixtures | total out bytes | median reduction | p90 | p95 |
|---|---:|---:|---:|---:|---:|
| svger_basic | 606 | 1 060 414 | 0.00 % | 0.00 % | 0.00 % |
| svger_balanced | 606 | 1 060 414 | 0.00 % | 0.00 % | 0.00 % |
| svger_aggressive | 606 | 1 060 414 | 0.00 % | 0.00 % | 0.00 % |
| svger_maximum | 606 | 1 060 414 | 0.00 % | 0.00 % | 0.00 % |
| svgo_default | 606 | 549 170 | 46.13 % | 58.23 % | 62.50 % |
| svgo_precision2 | 606 | 441 191 | 53.87 % | 65.96 % | 69.06 % |
| svgo_multipass | 606 | 546 330 | 46.15 % | 58.52 % | 63.04 % |

`SVGer(balanced)/SVGO(default)` ratio: median **1.856**, p90 2.394, p95 2.667;
within-5 %-or-better: **0 %** of fixtures.

### Technique attribution (which SVGO plugins matter on this corpus)

By toggling SVGO plugins on the corpus (total bytes, 1 060 415 original):

| SVGO configuration | reduction |
|---|---:|
| `preset-default` (full) | 48.21 % |
| `preset-default` **without** `convertPathData` | **4.67 %** |
| precision 2 | 58.39 % |
| precision 3 | 48.21 % |
| precision 4 | 37.27 % |

**Interpretation:** on path-dense icons, **path-data optimization alone accounts
for ~44 of the ~48 points** (≈90 % of the achievable reduction). Attribute,
color, shape and group transforms together yield < 5 %. Numeric precision is the
next-largest lever (each precision step ≈ ±10 points).

---

## 6. The five highest-value, lowest-risk opportunities (prioritized)

Scores are qualitative; **savings** and **precision leverage** come from §5.

| # | Opportunity | Est. size saving | Fidelity risk | Security risk | Impl. cost | Priority |
|---|---|---|---|---|---|---|
| 1 | **Path-data numeric + relative/absolute + H/V + separator shortening** on `d`, built on a *qualified* parser with `parse→serialize→parse` + raster equivalence | **Very high (~30–44 pts)** | Medium (geometry) → mitigated by qualification + per-path equivalence gate | Low (operate on already-admitted tree) | High | **P0** — the dominant lever; must be qualified first (Phase C1/C2) |
| 2 | **Context-aware numeric precision** for real-valued coords/opacity/stroke (not arc flags, not one global rule), default precision 2–3 | **High (~10 pts/step)** | Low–Medium | Low | Medium | **P0** — cheap, high leverage, pairs with #1 |
| 3 | **Serialize from an already-parsed structure** (stop re-parsing per stage; use the security scanner's `collectDocument` spans for lossless, byte-range edits) | Indirect (enables #1/#2 safely) | **Reduces** risk | **Reduces** risk | Medium–High | **P0** — prerequisite: replaces the lossy tree parser/serializer (A2) |
| 4 | **Attribute/whitespace/color/shape cleanup** (remove defaults, shorten colors/units, self-closing, attribute order) — non-path | **~4.7 pts** | Low | Low | Low | **P1** — safe filler once #3 exists |
| 5 | **Transform & group collapsing** (identity removal, single-child group collapse, matrix composition) | Low–Medium (~1–3 pts on this corpus; higher on designer exports) | Medium | Low | Medium | **P2** — defer until #1–#3 are stable |

**Recommended sequence (matches ED-SVGER-2026-03 §12 PR-B…PR-D):**

1. **PR-B:** qualify the path representation against the security scanner's
   admitted document; add grammar + property + `parse→serialize→parse` tests
   (no production wiring yet).
2. **PR-C:** wire a *geometry-safe* path-data optimizer (#1) behind the `balanced`
   level with a per-path equivalence gate and raster tests, and context-aware
   numeric precision (#2).
3. **PR-D:** attribute/color/shape cleanup (#4) and later transform/group (#5).

Opportunity #3 (lossless parse-and-edit) is not "free money" but it is the
**risk-reduction prerequisite** that makes #1 and #2 safe and keeps the security
guarantees of the preceding boundary intact.

---

## 7. Reproduction

```sh
npm ci && npm run build                     # build dist/ optimizers
node benchmarks/optimizer/manifest.mjs      # fixture digests
# isolated SVGO 4.1.0 (not a repo dependency):
mkdir -p /tmp/svger-bench-env && cd /tmp/svger-bench-env \
  && echo '{"type":"module","private":true}' > package.json \
  && npm install svgo@4.1.0 --no-save --no-package-lock && cd -
node benchmarks/optimizer/run.mjs --json benchmarks/optimizer/results/baseline.json --gzip
```

---

## 8. Non-goals of this audit (explicit)

- No optimizer rewrite, no stage activation, `pathOptimizationStage` **not** on.
- No change to security policy, Vite, SVGO integration, sealed baselines, or
  release governance (`publishingAuthorized: false`, `SEC-INC-001` unaffected).
- No runtime SVGO dependency and no SVGO source copied in.
