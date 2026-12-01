# Semantic-Safe Attribute / Colour / Group Cleanup — ED-SVGER-2026-03 PR-E

**Status:** IMPLEMENTED (semantic-safe; span-edited; gated to aggressive/maximum).
**Base:** `feat/optimizer-path-qualification` @ PR-D (`c3ae546`)
**Date:** 2026-12-01
**Scope:** add a from-scratch, span-based attribute cleanup stage that
shortens hex colours, removes *provably* redundant default presentation
attributes, and collapses empty `<g>` elements to self-closing form. The stage
edits the admitted source in place (never the lossy tree parser/serializer) and
re-validates through the security scanner. **All legacy stage modules remain
untouched.**

This complements `PATH-OPTIMIZATION.md` (PR-C), `PATH-DEEPENING.md` (PR-D) and
`PATH-QUALIFICATION.md`.

---

## 0. Headline result

> PR-E is **byte-identical to PR-D on the 606-fixture `assets/svges` corpus at
> both wired levels** (0 additional bytes, 0 fixtures changed). This is the
> expected and honestly-measured outcome: the corpus is path+fill only, so it
> contains none of the constructs attribute cleanup can remove. The stage is
> correct and proven on attribute-rich content (see §5), but it is **not** a
> source of savings on this particular corpus.

| level        | PR-D      | PR-E (this) | delta |
| ------------ | --------: | ----------: | ----: |
| basic        |    0.00 % |      0.00 % |     0 |
| balanced     |    0.00 % |      0.00 % |     0 |
| aggressive   |   28.25 % |      28.25 % |     0 |
| maximum      |   37.53 % |      37.53 % |     0 |

Evidence: `benchmarks/optimizer/results/pr-e.json` versus `pr-d.json` — the
per-fixture `svger` output is identical for all 606 fixtures at both levels
(verified programmatically).

---

## 1. Why the measured gain is zero on this corpus

A corpus survey (PR-D and re-run here) of `assets/svges` (606 files, 6163
attributes) shows there is essentially nothing for attribute cleanup to act on:

- **0 removable default presentation attributes** (`opacity="1"`,
  `stroke-linecap="butt"`, `fill-rule="nonzero"`, …).
- **0 shortenable colour literals** (`#rrggbb` → `#rgb`); the 11 upper-case hex
  values are already lower-case after PR-D's numeric stage and none of them are
  pair-repeated.
- **1 `<g>`** element, already collapsed-free.
- No `px` units, no `version="1.1"`, no empty groups, no inline styles beyond
  meaningful ones.

This matches the audit's technique-attribution finding: on path-dense icons,
attribute/colour/shape transforms together yield **< 5 %** — and on *this*
corpus, ~0 %.

---

## 2. Implemented cleanups (all conservative)

All three operate on the admitted, span-annotated document produced by
`collectAdmittedSVGDocument`, never the lossy `svg-tree-parser` /
`tree-serializer`. Edits are applied right-to-left over the original source and
the result is re-scanned by `scanSVGSecurityBoundary`; any finding or parse
failure returns the original source unchanged.

### 2.1 Hex colour shortening

For colour-valued presentation attributes (`fill`, `stroke`, `stop-color`,
`flood-color`, `lighting-color`, `color`) whose raw value is exactly a pure
`#rrggbb` or `#rgb` token (no surrounding whitespace, no entities):

- `#aabbcc` → `#abc` when each channel pair repeats;
- otherwise lower-case the digits (`#ABCDEF` → `#abcdef`).

Named colours, `rgb()`, `url(...)`, `none`, `currentColor`, keywords and
whitespace-padded values are **never** altered. The rendered colour is
identical, so this is always safe.

### 2.2 Removing provably-default presentation attributes

Only attributes whose value equals the SVG **initial** value are candidates,
and only from this fixed set (initial value in parentheses):

`fill-opacity` (1), `stroke-opacity` (1), `opacity` (1), `stroke-linecap`
(butt), `stroke-linejoin` (miter), `stroke-miterlimit` (4), `stroke-dasharray`
(none), `stroke-dashoffset` (0), `fill-rule` (nonzero).

Removing such an attribute is safe **only if** the computed value cannot change
once it is gone. The stage therefore requires all of:

1. the element has **no** local `style` attribute (no local cascade override),
2. the element has **no** local `class` attribute (no selector target),
3. the document contains **no** `<style>` element at all,
4. **no ancestor** sets the same presentation property (otherwise the value
   would become inherited rather than the initial value).

If any condition is uncertain, the attribute is left untouched. This is strict
by construction: the only attributes ever removed resolve to exactly the same
computed value after removal.

### 2.3 Collapsing empty groups

A `<g …></g>` (or `<g …> whitespace </g>`) whose only children are
insignificant whitespace text is rewritten to `<g …/>`. Pure structural
shortening; rendering is identical. Groups with element children or significant
text are never touched.

---

## 3. Safety architecture

Mirrors `safe-path-stage.ts` exactly:

1. **Admit** via `collectAdmittedSVGDocument` (security boundary + ordered
   document with source spans). Failure → return original.
2. **Collect edits** as byte spans against the original source, never mutating
   the admitted tree.
3. **Reject overlaps**: if any two edits overlap, abandon the whole cleanup and
   return the original (never emit a partially-edited document).
4. **Apply** right-to-left so earlier spans stay valid.
5. **Re-scan** with `scanSVGSecurityBoundary`; any finding → return original.
6. The function **never throws**.

---

## 4. Wiring

`attribute-cleanup` is registered in `createProductionOptimizer` **after**
`safe-path`, and **only** for `aggressive` and `maximum`:

```
aggressive  → basic-cleaning, numeric, safe-path(round→2), attribute-cleanup
maximum     → basic-cleaning, numeric, safe-path(round→1), attribute-cleanup
```

It is **not** registered at `balanced`, preserving the sealed
`svg-semantic-preservation.test.mjs` requirement that the admitted source be
preserved byte-for-byte at `balanced`.

---

## 5. Correctness evidence (attribute-rich synthetic)

On content where the cleanups actually apply, the stage behaves as intended.
Example (`src/__tests__/attribute-cleanup-stage.test.ts` covers each rule):

```
in : <svg xmlns="…" viewBox="0 0 100 100">
       <g opacity="1" stroke-linecap="butt">
         <rect fill="#AABBCC" fill-opacity="1" opacity="1" stroke-width="2"/>
         <circle fill="#FFFFFF" stroke-linejoin="miter" stroke="#112233"/>
         <g>   </g>
       </g>
     </svg>
out: <svg xmlns="…" viewBox="0 0 100 100"><g><rect fill="#abc" opacity="1"
       stroke-width="2"/><circle fill="#fff" stroke="#123"/><g/></g></svg>
```

- 3 colour values shortened, 4 default attributes removed, 1 empty group
  collapsed; 252 → 162 bytes (**35.7 %** on this sample).
- `opacity="1"` on the inner `<rect>` is **kept** because the ancestor `<g>`
  sets `opacity` — the conservative inheritance guard.

The 30 tests in `attribute-cleanup-stage.test.ts` additionally prove: admission
failure and unsafe input return the original; the output still passes the
security scanner; the stage is idempotent; text / CDATA / comments / entities
are preserved; local `style`/`class` and document `<style>` block removal; and
ancestor conflicts block removal.

---

## 6. Honest limitations

- **No measured savings on `assets/svges`.** PR-E is byte-identical to PR-D on
  the corpus (0 bytes, 0 fixtures). It is a correctness-and-coverage
  improvement, not a reduction win on this input.
- **SVGO still leads** (46.13 % default vs 37.53 % maximum). PR-E does not close
  that gap; the remaining gap is dominated by path-data optimizations that are
  out of scope for this PR.
- The default-attribute removal is intentionally conservative; it will skip
  some cases a full CSS-cascade engine could safely remove (e.g. an attribute
  under a `<style>` that provably does not target the element). Correctness is
  preferred over marginal bytes.
- Only a fixed allow-list of presentation properties is considered; others are
  left untouched.

---

## 7. Non-goals (unchanged)

- No security-policy change (`publishingAuthorized: false`, `SEC-INC-001`
  unaffected).
- No SVGO runtime dependency and no SVGO source copied.
- No use of the legacy `svg-tree-parser` / `tree-serializer` for these
  transforms.
