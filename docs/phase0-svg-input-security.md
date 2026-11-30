# SVG Input Security Policy

All generation and optimization entry points use the same bounded XML scanner before optimizer
passes, plugins, cache reuse, or artifact writes. It does not construct a DOM, resolve external
entities, access the filesystem during scanning, or perform network requests. File-based public
entry points inspect the opened file size before reading and cap reads at the configured maximum
plus one byte to handle file growth after the size check.

The accepted input is UTF-8 XML with one SVG root. DTDs, entity declarations, unknown entities,
malformed XML, non-SVG element namespaces, ambiguous attribute namespaces, NUL/replacement
characters, and unsupported XML encodings are rejected. The scanner limits input to the configured
byte maximum, nesting to 256 levels, element count to 100,000, attributes per element to 256, unique
findings to 256, strip edits to 10,000, and each stylesheet to 1 MiB / 10,000 text chunks. XML
predefined and numeric character references are decoded before security checks.

By default (`unsafeInputPolicy: "reject"`), generation rejects event-handler attributes, active
embedded/dynamic elements (`script`, `foreignObject`, `iframe`, `object`, `embed`, media, stylesheet
links, and SVG animation elements), non-fragment resource references in `href`, `src`, `poster`, or
`data`, external `xml:base`, CSS imports/expressions, and non-fragment CSS `url()` references.
Internal fragment references such as `href="#shape"` and simple unquoted `url(#paint)` remain
allowed. Quoted or nested URL functions and escaped CSS newlines are unsupported and fail closed.
External, relative, and data resource references are intentionally disallowed because they can fetch
content or embed active formats. No unsafe construct is silently sanitized.

The explicit `unsafeInputPolicy: "strip"` option removes the complete active element or the specific
unsafe attribute/style block and emits a warning. This can alter SVG appearance and is a
compatibility behavior for callers who deliberately opt in; review source semantics before using it.
Structurally invalid or unsupported XML is always rejected, including in strip mode.

The scanner is a narrow security validator, not a general-purpose XML conformance implementation.
Its scope is the accepted SVG subset described above; inputs using unsupported XML features fail
closed. The scanner introduces no new runtime dependency and uses APIs supported by Node.js 18.17+.

## Post-processing re-screening (Phase D)

Admission at the source is necessary but not sufficient. Any pipeline stage that can transform the
admitted bytes must be treated as untrusted producer of new content that is re-screened before it is
templated into a component or written to disk. Two stages mutate admitted content and both are now
re-screened:

- **Optimizer output.** `cleanSVGContent` runs the admission scan, then the optimizer pipeline, then
  re-runs `applySVGInputSafety` (always `reject`) on the optimized result. An optimizer bug or a
  regression that reintroduces an active element or external reference fails closed instead of
  reaching the template.
- **Plugin `after-parse` output.** `SVGProcessor.applyActivePlugins` executes registered plugin
  hooks after admission. A plugin's returned content is re-screened with `applySVGInputSafety`
  (always `reject`, with the same byte limit and source label the source was admitted under) before
  it is passed to `prepareSVGForFramework` / the template engine. This closes the case where a
  plugin injects a `<script>`, event handler, external reference, or unsafe CSS into the generated
  output.

The plugin re-scan is deliberately fixed to `reject` rather than inheriting the caller's
`unsafeInputPolicy`: a plugin must not be able to launder unsafe content by piggybacking on a
consumer that opted into `strip`. Any finding surfaces as `E_UNSAFE_SVG_CONTENT` (exit code
`SecurityViolation`) or `E_SVG_INPUT_TOO_LARGE`, and the component is not generated.

### Entry-point coverage

Every entry point funnels through `SVGProcessor.generateComponent` (or `generateFrameworkComponent`
/ `cleanSVGContent`) and therefore inherits both re-screening passes:

| Entry point                                       | Path to the boundary                                                          |
| ------------------------------------------------- | ----------------------------------------------------------------------------- |
| CLI `generate` / `build`                          | `svgService` → `SVGProcessor.processSVGFile` / `generateComponent`            |
| Vite plugin `load` / `transform`                  | `generateComponent` (loaded and transformed ids)                              |
| Rollup plugin `load` / `transform` / `buildStart` | `generateComponent`                                                           |
| Webpack plugin + `svgerLoader`                    | `processSVGFile` / `generateComponent`                                        |
| Babel plugin (`processAllSVGs`)                   | `generateComponent`                                                           |
| Jest transformer                                  | `generateComponent`                                                           |
| Svelte IR path (`svelteCompiler: 'ir-v1'`)        | `collectAdmittedSVGDocument` re-scans the post-plugin content before lowering |

The Babel helper that rewrites SVG _import paths_ never touches content and therefore introduces no
new risk. Integration options (`optimizationLevel`, `maxInputSizeBytes`, `unsafeInputPolicy`) are
resolved and forwarded consistently by all of Vite, Rollup, Babel, and Webpack (plugin and loader),
so the security-relevant policy is not silently dropped on any integration path.

Adversarial coverage for the plugin path lives in `src/__tests__/plugin-output-safety.test.ts`;
source-level adversarial inputs live in `tests/phase0/svg-security-corpus.fixtures.mjs`.
