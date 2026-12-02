# PR-G1 — Performance Baseline, Gap Attribution & Levers — ED-SVGER-2026-03

**Status:** EVIDENCE-ONLY (measured + reproducible). No optimizer behaviour is
changed by this PR.
**Base commit:** `789df56` (`origin/main`, merge of PR #33).
**Branch:** `perf/pr-g1-baseline-attribution`.
**Scope:** PR-G1 (baseline, residual-gap attribution, corpus expansion,
profiling, top-3 levers). PR-G2 onward are out of scope here.

> This document publishes **measured** numbers only. Where an improvement
> target is aspirational (not yet achieved) it is labelled **TARGET**. The
> data shows the current SVGer-vs-SVGO gap, attributes it to concrete causes,
> and quantifies three exact, gate-preserving levers for later PRs to implement.
> No SVGO code is copied and SVGO is never a repository dependency.

---

## 1. Reference environment (pinned)

| Item | Value |
|---|---|
| SVGO version | **4.1.0** (isolated `/tmp/svger-bench-env`, never a repo dependency) |
| Node.js | v24.13.1 |
| Platform | linux x64 |
| CPU | AMD Ryzen 9 7845HX (24 threads) |
| RAM | 30 GiB |
| OS | Linux 6.12.112-1-MANJARO |
| Level under test (SVGer) | `createProductionOptimizer('maximum')` = basic-cleaning + numeric + safe-path (@ precision 1) + attribute-cleanup |
| Reference engine (SVGO) | `preset-default` (SVGO default), plus `precision2` and `multipass` for context |

---

## 2. Corpus

| Corpus | Fixtures | Input bytes | Notes |
|---|---:|---:|---|
| **Main** (`assets/svges`) | **606** | 1 060 415 | brand-logo development corpus (path-dense) |
| **Expanded** (`assets/svges-expanded`) | **70** | — | self-authored, provenance documented (see §2.1) |
| **Combined** | **676** | — | target was ≥ 1 000 — see §2.2 (honest limitation) |

### 2.1 Expanded corpus provenance

The expanded corpus (`assets/svges-expanded/`, manifest
`benchmarks/optimizer/fixtures.expanded.manifest.json`) contains **70
self-authored** fixtures created specifically for PR-G1:

- **Original works**, MIT-licensed (same license as the repository).
- **Not** a copy of any third-party asset — no external corpus was downloaded,
  so there is no third-party licensing entanglement.
- Coverage added beyond the path-dense main corpus: gradients (14 linear, 6
  radial), masks (5), clipPaths (5), transforms (6), text (6), patterns (5),
  strokes (23 tags), plus shape primitives (`rect` 55, `circle` 27, `polygon`
  11, `line` 20, `ellipse` 6) and designer-export style fixtures.

### 2.2 Honest limitation — corpus size

The mission target was ≥ 1 000 fixtures "when licensing and available fixtures
permit". Self-authoring 70 category fixtures was done within this PR; reaching
1 000 **without** pulling in third-party logos would require authoring several
hundred more by hand. We therefore report **606 main + 70 expanded = 676** and
state plainly that the ≥ 1 000 target is **not met**. Expanding further is a
safe follow-up (authoring more original fixtures) and would not change the
qualitative conclusions below, which are dominated by the path-dense main
corpus.

---

## 3. Baseline (measured, reproduced exactly)

Command (byte-for-byte reproducible; see §8):

```
SVGO_MODULE=/tmp/svger-bench-env/node_modules/svgo/lib/svgo-node.js \
  node benchmarks/optimizer/run.mjs --json benchmarks/optimizer/results/pr-g1-baseline.json
```

Main corpus (606 fixtures, 1 060 415 input bytes). **Total-byte** reduction and
**median per-fixture** reduction are both shown; they answer different
questions (aggregate wire size vs typical file) and must not be conflated.

| Engine / level | Total output (bytes) | Total reduction | Median per-fixture reduction |
|---|---:|---:|---:|
| SVGer `basic` | 1 060 414 | 0.00 % | 0.00 % |
| SVGer `balanced` | 1 060 414 | 0.00 % | 0.00 % |
| SVGer `aggressive` | 718 529 | 32.24 % | 33.39 % |
| **SVGer `maximum`** | **605 006** | **42.95 %** | **43.83 %** |
| **SVGO `default`** | **549 170** | **48.21 %** | **46.13 %** |
| SVGO `precision2` | 441 191 | 58.39 % | 53.87 % |
| SVGO `multipass` | 546 330 | 48.48 % | 46.15 % |

- **Residual gap (SVGer maximum vs SVGO default): 55 836 bytes** total over the
  corpus (~5.3 % of input). On the median fixture the gap is ~2.3 pp of
  reduction (43.83 % vs 46.13 %).
- `basic`/`balanced` are intentionally lossless-with-no-path-rewrite and do not
  move bytes on this corpus (only path/numeric rewrites at `aggressive`+ change
  size). This matches shipped behaviour; it is not a regression.
- SVGO `precision2` (53.87 %) is shown for context only — it spends more of the
  precision budget than SVGer's `maximum` gate allows, so it is not a like-for-
  like target.

**Expanded corpus (70 fixtures):**

| Engine / level | Total output (bytes) | Median per-fixture reduction |
|---|---:|---:|
| SVGer `maximum` | 22 037 | 0.00 % |
| SVGO `default` | 20 196 | 9.04 % |

On the expanded corpus SVGer's *median* reduction is 0 % because those fixtures
are the categories SVGer does not yet rewrite (gradients/transforms/attributes);
they contain little or integer-precision path data. This is the exact blind spot
§4.2 quantifies.

---

## 4. Residual-gap attribution

Tool: `benchmarks/optimizer/attribute-gap.mjs` (evidence-only; imports the
shipped pipeline, does not re-implement it). Reports:
`benchmarks/optimizer/results/pr-g1-attribution-main.json` and
`pr-g1-attribution-expanded.json`.

### 4.1 Main corpus — where the 55 836 bytes go

The gap is split into bytes that live **inside path `d` data** vs **outside
`d`** (attributes, element structure, separators), computed like-for-like on
both engines' outputs:

| Bucket | Bytes | Share of gap |
|---|---:|---:|
| Gap inside path `d` | **40 476** | **72.5 %** |
| Gap outside `d` (attributes / structure / separators) | 15 360 | 27.5 % |

Path gating at `maximum` precision: **1 312** total `<path>`s, **1 293**
changed, **19** unchanged. The 19 unchanged paths are all rejected with reason
`not-equivalent` — i.e. the rounded candidate would exceed the Euclidean gate
budget. **This is the safety gate working as designed, not a bug.**

### 4.2 Top-50 fixtures by absolute gap (SVGer max − SVGO default, bytes)

`Δ` is bytes SVGer is *larger* than SVGO. `Rel` is `Δ / SVGO output`.

| File | Orig | SVGer max | SVGO def | Δ (bytes) | Rel |
|---|---:|---:|---:|---:|---:|
| nasa.svg | 22 146 | 22 146 | 11 358 | 10 788 | 95.0 % |
| kubernetes.svg | 11 127 | 10 167 | 4 963 | 5 204 | 104.9 % |
| instagram-logotype.svg | 9 721 | 9 721 | 4 998 | 4 723 | 94.5 % |
| soundcloud.svg | 7 319 | 7 319 | 3 909 | 3 410 | 87.2 % |
| intel.svg | 4 330 | 4 310 | 1 899 | 2 411 | 127.0 % |
| discover.svg | 3 990 | 3 990 | 1 913 | 2 077 | 108.6 % |
| postman.svg | 3 265 | 3 265 | 1 475 | 1 790 | 121.4 % |
| connectdevelop.svg | 4 076 | 4 076 | 2 302 | 1 774 | 77.1 % |
| cisco.svg | 8 218 | 3 896 | 2 290 | 1 606 | 70.1 % |
| reddit.svg | 3 921 | 2 121 | 929 | 1 192 | 128.3 % |
| refresh-dollar-1.svg | 2 908 | 2 039 | 972 | 1 067 | 109.8 % |
| ibm.svg | 2 347 | 2 347 | 1 337 | 1 010 | 75.5 % |
| claude.svg | 2 581 | 2 581 | 1 605 | 976 | 60.8 % |
| shopify.svg | 2 115 | 2 115 | 1 263 | 852 | 67.5 % |
| calculator-2.svg | 2 444 | 1 662 | 924 | 738 | 79.9 % |
| bar-chart-dollar.svg | 2 733 | 2 005 | 1 280 | 725 | 56.6 % |
| gauge-1.svg | 3 735 | 1 889 | 1 189 | 700 | 58.9 % |
| hand-taking-dollar.svg | 2 730 | 1 891 | 1 244 | 647 | 52.0 % |
| discord-chat.svg | 2 039 | 1 813 | 1 196 | 617 | 51.6 % |
| keyboard.svg | 2 816 | 1 548 | 983 | 565 | 57.5 % |
| android.svg | 2 145 | 1 012 | 493 | 519 | 105.3 % |
| car-2.svg | 1 445 | 1 296 | 777 | 519 | 66.8 % |
| spinner-2-sacle.svg | 1 944 | 1 104 | 610 | 494 | 81.0 % |
| safari.svg | 8 583 | 4 487 | 4 009 | 478 | 11.9 % |
| sun-1.svg | 2 476 | 1 390 | 915 | 475 | 51.9 % |
| line-dotted.svg | 1 520 | 863 | 391 | 472 | 120.7 % |
| cloud-refresh-clockwise.svg | 2 362 | 1 262 | 813 | 449 | 55.2 % |
| car-4.svg | 1 112 | 1 112 | 664 | 448 | 67.5 % |
| refresh-circle-1-clockwise.svg | 1 805 | 966 | 526 | 440 | 83.7 % |
| coral.svg | 5 033 | 2 528 | 2 098 | 430 | 20.5 % |
| heart.svg | 884 | 884 | 455 | 429 | 94.3 % |
| bulb-4.svg | 2 458 | 1 381 | 973 | 408 | 41.9 % |
| calendar-days.svg | 2 067 | 1 236 | 832 | 404 | 48.6 % |
| trees-3.svg | 2 131 | 1 142 | 742 | 400 | 53.9 % |
| refresh-user-1.svg | 2 501 | 1 327 | 932 | 395 | 42.4 % |
| calculator-1.svg | 2 265 | 1 293 | 901 | 392 | 43.5 % |
| google-pay.svg | 3 131 | 1 580 | 1 208 | 372 | 30.8 % |
| user-multiple-4.svg | 3 832 | 1 786 | 1 416 | 370 | 26.1 % |
| hierarchy-1.svg | 2 875 | 1 628 | 1 264 | 364 | 28.8 % |
| menu-cheesburger.svg | 1 482 | 876 | 517 | 359 | 69.4 % |
| select-cursor-1.svg | 2 677 | 1 546 | 1 187 | 359 | 30.2 % |
| menu-meatballs-2.svg | 1 532 | 873 | 526 | 347 | 66.0 % |
| sort-high-to-low.svg | 1 468 | 846 | 503 | 343 | 68.2 % |
| arrow-all-direction.svg | 2 107 | 1 082 | 740 | 342 | 46.2 % |
| pagination.svg | 1 356 | 812 | 485 | 327 | 67.4 % |
| bike.svg | 1 926 | 1 113 | 793 | 320 | 40.4 % |
| cloud-rain.svg | 1 724 | 946 | 639 | 307 | 48.0 % |
| chat-bubble-2.svg | 2 227 | 1 202 | 896 | 306 | 34.2 % |
| line-height.svg | 1 691 | 929 | 625 | 304 | 48.6 % |
| scoter.svg | 1 703 | 1 105 | 811 | 294 | 36.3 % |

### 4.3 Top-50 fixtures by relative gap

| File | Orig | SVGer max | SVGO def | Δ (bytes) | Rel |
|---|---:|---:|---:|---:|---:|
| reddit.svg | 3 921 | 2 121 | 929 | 1 192 | 128.3 % |
| intel.svg | 4 330 | 4 310 | 1 899 | 2 411 | 127.0 % |
| postman.svg | 3 265 | 3 265 | 1 475 | 1 790 | 121.4 % |
| line-dotted.svg | 1 520 | 863 | 391 | 472 | 120.7 % |
| refresh-dollar-1.svg | 2 908 | 2 039 | 972 | 1 067 | 109.8 % |
| discover.svg | 3 990 | 3 990 | 1 913 | 2 077 | 108.6 % |
| android.svg | 2 145 | 1 012 | 493 | 519 | 105.3 % |
| kubernetes.svg | 11 127 | 10 167 | 4 963 | 5 204 | 104.9 % |
| microsoft.svg | 755 | 443 | 223 | 220 | 98.7 % |
| nasa.svg | 22 146 | 22 146 | 11 358 | 10 788 | 95.0 % |
| instagram-logotype.svg | 9 721 | 9 721 | 4 998 | 4 723 | 94.5 % |
| heart.svg | 884 | 884 | 455 | 429 | 94.3 % |
| soundcloud.svg | 7 319 | 7 319 | 3 909 | 3 410 | 87.2 % |
| refresh-circle-1-clockwise.svg | 1 805 | 966 | 526 | 440 | 83.7 % |
| info.svg | 689 | 393 | 215 | 178 | 82.8 % |
| spinner-2-sacle.svg | 1 944 | 1 104 | 610 | 494 | 81.0 % |
| calculator-2.svg | 2 444 | 1 662 | 924 | 738 | 79.9 % |
| connectdevelop.svg | 4 076 | 4 076 | 2 302 | 1 774 | 77.1 % |
| ibm.svg | 2 347 | 2 347 | 1 337 | 1 010 | 75.5 % |
| text-paragraph.svg | 973 | 620 | 358 | 262 | 73.2 % |
| cisco.svg | 8 218 | 3 896 | 2 290 | 1 606 | 70.1 % |
| menu-cheesburger.svg | 1 482 | 876 | 517 | 359 | 69.4 % |
| sort-high-to-low.svg | 1 468 | 846 | 503 | 343 | 68.2 % |
| align-text-left.svg | 998 | 607 | 361 | 246 | 68.1 % |
| car-4.svg | 1 112 | 1 112 | 664 | 448 | 67.5 % |
| shopify.svg | 2 115 | 2 115 | 1 263 | 852 | 67.5 % |
| pagination.svg | 1 356 | 812 | 485 | 327 | 67.4 % |
| align-text-center.svg | 998 | 614 | 368 | 246 | 66.9 % |
| car-2.svg | 1 445 | 1 296 | 777 | 519 | 66.8 % |
| menu-meatballs-2.svg | 1 532 | 873 | 526 | 347 | 66.0 % |
| align-text-right.svg | 998 | 606 | 368 | 238 | 64.7 % |
| claude.svg | 2 581 | 2 581 | 1 605 | 976 | 60.8 % |
| gauge-1.svg | 3 735 | 1 889 | 1 189 | 700 | 58.9 % |
| underline.svg | 584 | 442 | 279 | 163 | 58.4 % |
| keyboard.svg | 2 816 | 1 548 | 983 | 565 | 57.5 % |
| bar-chart-dollar.svg | 2 733 | 2 005 | 1 280 | 725 | 56.6 % |
| cloud-refresh-clockwise.svg | 2 362 | 1 262 | 813 | 449 | 55.2 % |
| trees-3.svg | 2 131 | 1 142 | 742 | 400 | 53.9 % |
| hand-taking-dollar.svg | 2 730 | 1 891 | 1 244 | 647 | 52.0 % |
| sun-1.svg | 2 476 | 1 390 | 915 | 475 | 51.9 % |
| discord-chat.svg | 2 039 | 1 813 | 1 196 | 617 | 51.6 % |
| emoji-expressionless.svg | 1 128 | 727 | 481 | 246 | 51.1 % |
| paperclip-1.svg | 1 151 | 589 | 391 | 198 | 50.6 % |
| scissors-1-vertical.svg | 1 402 | 745 | 495 | 250 | 50.5 % |
| scroll-down-2.svg | 1 282 | 766 | 514 | 252 | 49.0 % |
| line-height.svg | 1 691 | 929 | 625 | 304 | 48.6 % |
| calendar-days.svg | 2 067 | 1 236 | 832 | 404 | 48.6 % |
| cloud-rain.svg | 1 724 | 946 | 639 | 307 | 48.0 % |
| menu-hamburger-1.svg | 786 | 495 | 335 | 160 | 47.8 % |
| question-mark-circle.svg | 1 327 | 824 | 563 | 261 | 46.4 % |

### 4.4 Root-cause example — `nasa.svg`

`nasa.svg` has 5-decimal coordinates on a single dense path. At `maximum`
precision (1) the rounded candidate deviates beyond the Euclidean gate budget,
so the gate correctly **rejects** it (`not-equivalent`; path stays 22 015 B).
Measured admissibility of that path across precisions (same gate each time):

| Precision | Gate | Result |
|---|---|---|
| 0–3 | applied | **rejected** (`not-equivalent`) — still 22 015 B |
| 4 | applied | accepted → **17 367 B** |
| 5 | applied | accepted → 18 068 B |
| `preservePrecision` | applied | accepted → 21 481 B |

So this path is only admissible once coordinates are rounded to **4 decimals**;
precisions 1–3 all break the gate, which is why `maximum` leaves the whole file
untouched. SVGO's default reaches ~11 230 B for that `d` because it rounds *far*
more aggressively (3 decimals, beyond SVGer's gate budget for this path) **plus**
uses `c`/`s` shorthands and separator elision. nasa is therefore the clearest
illustration of the **safety-vs-size tradeoff** — SVGer is not wrong, it is
conservative — and it is a case where the same-gate Lever #1 (§5) cannot help
(even precision 2 is a `not-equivalent` reject); recovering it needs the exact
Lever #2/#3 serialization wins or a larger, explicitly-permitted precision
budget (out of scope for the same-gate levers).

### 4.5 Expanded corpus — where SVGer is *already* better on `d`

Expanded attribution (`pr-g1-attribution-expanded.json`): total gap **+1 841
B**, of which **`d`-gap = −1 434 B** (SVGer **smaller** on path data) and
**+3 275 B outside `d`**. Conclusion: on the expanded categories SVGer already
matches or beats SVGO on paths; the *entire* remaining gap there is attributes /
structure / gradients / transforms / text / style — capabilities SVGer does not
yet implement. This is where Track "non-`d`" work (a later PR) pays off.

---

## 5. Improvement levers (quantified, exact, gate-preserving)

Tool: `benchmarks/optimizer/quantify-levers.mjs` (evidence-only). Reports:
`pr-g1-levers-main.json`, `pr-g1-levers-expanded.json`. All three levers below
are **exact** (no geometric change) or **gate-preserving** (candidate admitted
only if the existing Euclidean gate approves it), so none weakens the safety
policy. These are **implementation targets for PR-G2+**, not changes made here.

| # | Lever | Recoverable on main corpus | Safety |
|---|---|---:|---|
| 1 | **Precision-fallback** for gate-rejected paths | **20 paths, 21 780 B** | Zero policy risk — candidate is admitted by the *same* gate at a lower precision |
| 2 | **Leading-zero elision** (`0.5`→`.5`) | **46 526 tokens ≈ 46 526 B** | Zero geometric effect — pure serialization |
| 3 | **`C`→`S` smooth shorthand** | **2 661 / 17 463 cubics** (15.2 %) ≈ 4–7 KB | Exact — control point equals the literal reflection |

Combined, levers #1–#3 could plausibly recover on the order of **≥ 30 KB** of
the 55 836 B residual gap (a large fraction of the 72.5 % that lives inside
`d`), **without touching the safety gate's semantics**. The expanded corpus
shows **0** opportunity for all three (its paths are low-precision/integer), so
these gains are specific to the path-dense workload.

### 5.1 Lever #1 — precision-fallback (top contributors)

`Δrec` = bytes recoverable by retrying a gate-rejected path one precision step
down (1→2) where the lower-precision candidate still passes the gate.

| File | Recoverable (bytes) | Paths |
|---|---:|---:|
| instagram-logotype.svg | 3 808 | 1 |
| kubernetes.svg | 3 635 | 1 |
| soundcloud.svg | 2 958 | 1 |
| connectdevelop.svg | 1 692 | 1 |
| intel.svg | 1 606 | 1 |
| discover.svg | 1 544 | 1 |
| ibm.svg | 1 057 | 1 |
| claude.svg | 895 | 1 |
| diners-club.svg | 890 | 2 |
| shopify.svg | 818 | 1 |

### 5.2 Lever #2 — leading-zero elision (top contributors)

Count of `0.x` / `-0.x` tokens still emitted in the `maximum` output (each
saves exactly one byte). SVGer's `formatNumber` currently keeps the leading
zero; SVGO elides it.

| File | `0.x` tokens |
|---|---:|
| diners-club.svg | 1 427 |
| postgresql.svg | 713 |
| cisco.svg | 700 |
| jaguar.svg | 655 |
| ford.svg | 437 |
| nodejs-alt.svg | 407 |
| yarn.svg | 407 |
| apple-pay.svg | 396 |
| amazon.svg | 394 |
| mastercard.svg | 373 |

### 5.3 Lever #3 — `C`→`S` exact smooth shorthand (top contributors)

`sm` = exactly-smoothable cubics, `C` = total cubics in that fixture's output.

| File | Smoothable / Cubics |
|---|---:|
| diners-club.svg | 71 / 404 |
| cisco.svg | 44 / 156 |
| instagram.svg | 34 / 132 |
| audi.svg | 31 / 94 |
| postgresql.svg | 28 / 213 |
| coral.svg | 24 / 100 |
| apple-pay.svg | 23 / 88 |
| apple-music.svg | 22 / 75 |
| ford.svg | 22 / 118 |
| bittorrent.svg | 21 / 106 |

---

## 6. Profiling (CPU)

Captured with `node --cpu-prof` over the full 606-fixture corpus at `maximum`
(`pr-g1-cpu-profile.cpuprofile`). Self-time share by function:

| Function | Self-time % |
|---|---:|
| `formatNumber` | **15.4 %** |
| `serializePathData` | **11.9 %** |
| `scanSVGSecurityBoundary` | 7.7 % |
| `parsePathData` | 6.9 % |
| `readNumber` | 6.1 % |
| (garbage collector) | 4.2 % |
| `X` (security regex helpers) | 3.6 % |
| `optimizePathData` | 3.3 % |
| `applySVGInputSafety` | 2.2 % |

**Findings:**

- **Serialization dominates** — `formatNumber` + `serializePathData` ≈ **27 %**
  of self time (≈ 30 % including their regex helpers). Number formatting
  (`toFixed` + trailing-zero `RegExp` per coordinate) is the single biggest
  hotspot.
- **Security re-scanning is material** — `scanSVGSecurityBoundary` (+ regex
  helpers) ≈ **11 %**. The path/attribute stages each re-scan the document
  boundary; this is correct-by-design but a candidate for de-duplication.
- **Parsing is non-trivial** — `parsePathData` + `readNumber` ≈ **13 %**.
- The **equivalence gate is *not* the bottleneck**: `alignOps`/`opsMatch` are a
  small fraction. Correctness is preserved cheaply.

### 6.1 Wall-clock timing

Tool `benchmarks/optimizer/time-engines.mjs`, 2 warm-up + 7 measured
full-corpus passes (`pr-g1-timing.json`):

| Engine | Median (ms) | Min (ms) | Max (ms) |
|---|---:|---:|---:|
| SVGer `maximum` | **271.6** | 268.3 | 306.2 |
| SVGO `default` | 159.9 | 152.2 | 176.2 |
| SVGO `precision2` | 150.7 | 145.3 | 160.7 |

SVGer is currently **≈ 1.7× slower** than SVGO-default (271.6 / 159.9) on this
corpus. Given §6, the clear PR-G3 performance target is the **serialization
path** (functionally pure, no gate interaction) and **security-scan
de-duplication**. These are **TARGETS**, not achieved results.

---

## 7. Top-3 recommendations (for PR-G2+)

Ordered by (impact × safety):

1. **Leading-zero elision in `formatNumber`** — highest byte win (~46 KB),
   **exact**, zero gate interaction. A pure serialization change in
   `src/optimizers/safe-path-optimizer.ts:formatNumber`. Must be validated with
   the existing path-equivalence + visual-qualification gates (should be
   byte-identical geometry).
2. **Precision-fallback for gate-rejected paths** — ~22 KB, **gate-preserving**
   by construction (only admits candidates the *same* gate approves at a lower
   precision). Converts the deliberate safety conservatism into recovered bytes
   without lowering the safety bar.
3. **`C`→`S` smooth shorthand** — ~4–7 KB, **exact** (reflection equality).
   Requires a serializer step that detects adjacency and emits `S`/`s`.

Supporting (PR-G3, performance): optimize the **serialization hot path**
(`formatNumber`/`serializePathData`, ~27 % self-time) and **de-duplicate the
security boundary scan** (~11 %), targeting the ≈ 1.8× wall-clock gap.

> All three content levers must pass the full existing gates
> (`path-equivalence`, visual qualification, `quality:release`) before merge.
> None of them is implemented in this PR.

---

## 8. Reproduce

```bash
# 0. build (tools import from dist/)
npm ci && npm run build

# 1. baseline (main corpus)
SVGO_MODULE=/tmp/svger-bench-env/node_modules/svgo/lib/svgo-node.js \
  node benchmarks/optimizer/run.mjs --json benchmarks/optimizer/results/pr-g1-baseline.json

# 2. residual-gap attribution (main + expanded)
SVGO_MODULE=/tmp/svger-bench-env/node_modules/svgo/lib/svgo-node.js \
  node benchmarks/optimizer/attribute-gap.mjs --corpus assets/svges \
    --json benchmarks/optimizer/results/pr-g1-attribution-main.json
SVGO_MODULE=/tmp/svger-bench-env/node_modules/svgo/lib/svgo-node.js \
  node benchmarks/optimizer/attribute-gap.mjs --corpus assets/svges-expanded \
    --json benchmarks/optimizer/results/pr-g1-attribution-expanded.json

# 3. expanded baseline
SVGO_MODULE=/tmp/svger-bench-env/node_modules/svgo/lib/svgo-node.js \
  node benchmarks/optimizer/run.mjs --corpus assets/svges-expanded \
    --json benchmarks/optimizer/results/pr-g1-baseline-expanded.json

# 4. lever quantification (main + expanded)
node benchmarks/optimizer/quantify-levers.mjs --corpus assets/svges \
  --json benchmarks/optimizer/results/pr-g1-levers-main.json
node benchmarks/optimizer/quantify-levers.mjs --corpus assets/svges-expanded \
  --json benchmarks/optimizer/results/pr-g1-levers-expanded.json

# 5. wall-clock timing (§6.1)
SVGO_MODULE=/tmp/svger-bench-env/node_modules/svgo/lib/svgo-node.js \
  node benchmarks/optimizer/time-engines.mjs --corpus assets/svges \
    --warmup 2 --iters 7 --json benchmarks/optimizer/results/pr-g1-timing.json

# 6. CPU profile (optional)
node --cpu-prof --cpu-prof-dir=benchmarks/optimizer/results \
  benchmarks/optimizer/run.mjs --corpus assets/svges
```

SVGO 4.1.0 is installed **only** into `/tmp/svger-bench-env`
(`npm install svgo@4.1.0 --no-save --no-package-lock`). It is never added to
`package.json`, and no SVGO source is copied into the repository.

---

## 9. Evidence index

| File | Contents |
|---|---|
| `benchmarks/optimizer/attribute-gap.mjs` | attribution tool (new, evidence-only) |
| `benchmarks/optimizer/quantify-levers.mjs` | lever-quantification tool (new, evidence-only) |
| `benchmarks/optimizer/time-engines.mjs` | wall-clock timing tool (new, evidence-only) |
| `benchmarks/optimizer/fixtures.expanded.manifest.json` | expanded-corpus manifest (70 fixtures, digests) |
| `assets/svges-expanded/` | 70 self-authored fixtures (MIT, original works) |
| `benchmarks/optimizer/results/pr-g1-baseline.json` | main-corpus baseline (606) |
| `benchmarks/optimizer/results/pr-g1-baseline-expanded.json` | expanded-corpus baseline (70) |
| `benchmarks/optimizer/results/pr-g1-attribution-main.json` | main-corpus attribution |
| `benchmarks/optimizer/results/pr-g1-attribution-expanded.json` | expanded-corpus attribution |
| `benchmarks/optimizer/results/pr-g1-levers-main.json` | main-corpus lever quantification |
| `benchmarks/optimizer/results/pr-g1-levers-expanded.json` | expanded-corpus lever quantification |
| `benchmarks/optimizer/results/pr-g1-cpu-profile.cpuprofile` | CPU profile (606-fixture run) |

---

## 10. Scope & safety statement

- **Evidence-only.** No optimizer source, no `package.json`, no
  `governance/release-policy.json` is modified in this PR. `src/integrations/path-utils.ts`
  (pre-existing untracked WIP) is **not** touched or staged.
- **No policy change.** `publishingAuthorized: false` and `SEC-INC-001` release
  authorization are untouched. No merge / tag / version bump / publish is done
  by this work.
- **No SVGO dependency, no SVGO source copied.** SVGO runs from an isolated
  `/tmp` environment only.
- **Honest limitations:** corpus is 606 + 70 = **676** (target ≥ 1 000 not met
  without third-party assets); SVGO **parity is not yet achieved** (the 55 836 B
  gap is real); timing (~1.8× slower) and levers are **targets** for PR-G2/PR-G3,
  not delivered here.
