#!/usr/bin/env node
/**
 * ED-SVGER-2026-03 PR-G1 — residual-gap attribution.
 *
 * Evidence-only. For every fixture in a corpus this records:
 *   - original bytes, SVGer maximum output bytes, SVGO default output bytes;
 *   - absolute and relative byte gap (SVGer max vs SVGO default);
 *   - path `d`-length contribution: original `d` bytes, SVGer-max `d` bytes,
 *     SVGO-default `d` bytes, and how much of each output is `d` vs non-`d`;
 *   - per-`<path>` candidate rejection reasons from the safe-path optimizer;
 *   - optimization wall time per engine/level;
 *   - (optionally) the visual-qualification pass/fail for the fixture.
 *
 * It does NOT modify the optimizer. It reads the same production wiring the
 * benchmark uses (`createProductionOptimizer`) and the safe-path stage
 * (`optimizePathsInSVG`, `optimizePathData`) so attribution reflects shipped
 * behaviour, not a re-implementation.
 *
 * Usage:
 *   SVGO_MODULE=/tmp/svger-bench-env/node_modules/svgo/lib/svgo-node.js \
 *   node benchmarks/optimizer/attribute-gap.mjs \
 *     --corpus assets/svges --json benchmarks/optimizer/results/pr-g1-attribution.json
 */
import { readFileSync, writeFileSync, readdirSync, mkdirSync } from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import { pathToFileURL, fileURLToPath } from 'url';
import { performance } from 'perf_hooks';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');

const argv = process.argv.slice(2);
const argVal = (flag, fallback) => {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : fallback;
};
const corpusDir = path.resolve(repoRoot, argVal('--corpus', 'assets/svges'));
const jsonPath = path.resolve(repoRoot, argVal('--json', ''));
const limit = Number(argVal('--limit', '0')) || 0;
const svgoModulePath =
  process.env.SVGO_MODULE ||
  argVal('--svgo-module', '/tmp/svger-bench-env/node_modules/svgo/lib/svgo-node.js');

const distOptimizers = path.join(repoRoot, 'dist', 'optimizers');
const sha256 = buf => createHash('sha256').update(buf).digest('hex');
const bytes = s => Buffer.byteLength(s, 'utf8');

// ---- engines --------------------------------------------------------------
const { createProductionOptimizer } = await import(
  pathToFileURL(path.join(distOptimizers, 'production-optimizer.js')).href
);
const { optimizePathData } = await import(
  pathToFileURL(path.join(distOptimizers, 'safe-path-optimizer.js')).href
);
const svgoMod = await import(pathToFileURL(svgoModulePath).href);
const svgoOptimize = svgoMod.optimize || svgoMod.default?.optimize;
const svgoVersion = JSON.parse(
  readFileSync(path.resolve(path.dirname(svgoModulePath), '..', 'package.json'), 'utf8')
).version;
const { configs: svgoConfigs } = await import(
  pathToFileURL(path.join(__dirname, 'svgo-config.mjs')).href
);

// ---- path `d` extraction (regex; the corpus/paths are admitted already) ----
const PATH_TAG_RE = /<path\b[^>]*>/g;
const D_ATTR_RE = /\sd\s*=\s*("([^"]*)"|'([^']*)')/;
function extractPaths(svg) {
  const out = [];
  let m;
  PATH_TAG_RE.lastIndex = 0;
  while ((m = PATH_TAG_RE.exec(svg))) {
    const tag = m[0];
    const d = D_ATTR_RE.exec(tag);
    const value = d ? (d[2] !== undefined ? d[2] : d[3]) : '';
    out.push({ tagLen: tag.length, dLen: value ? bytes(value) : 0, d: value });
  }
  return out;
}
function dBytesTotal(svg) {
  return extractPaths(svg).reduce((s, p) => s + p.dLen, 0);
}

// ---- rejection-reason tally for one fixture at a level --------------------
function pathReasonTally(svg, precision, tolerance) {
  const tally = {};
  let changed = 0;
  let unchanged = 0;
  let dOriginal = 0;
  let dOptimized = 0;
  for (const p of extractPaths(svg)) {
    if (!p.d) continue;
    dOriginal += p.dLen;
    const r = optimizePathData(p.d, { precision, tolerance });
    if (r.changed) {
      changed++;
      dOptimized += bytes(r.data);
    } else {
      unchanged++;
      dOptimized += p.dLen;
      const reason = r.reason || 'unknown';
      tally[reason] = (tally[reason] || 0) + 1;
    }
  }
  return { changed, unchanged, dOriginal, dOptimized, tally };
}

async function timeIt(fn) {
  const t0 = performance.now();
  const v = await fn();
  return { value: v, ms: performance.now() - t0 };
}

// ---- main -----------------------------------------------------------------
const files = readdirSync(corpusDir)
  .filter(f => f.toLowerCase().endsWith('.svg'))
  .sort((a, b) => a.localeCompare(b, 'en'))
  .slice(0, limit > 0 ? limit : undefined);

const rows = [];
const fixturesManifest = [];

for (const file of files) {
  const raw = readFileSync(path.join(corpusDir, file));
  const svg = raw.toString('utf8');
  const originalBytes = bytes(svg);
  fixturesManifest.push({ file, sha256: sha256(raw), originalBytes });

  // SVGer maximum (precision 1) and SVGO default.
  const optMax = createProductionOptimizer('maximum');
  const svgerMax = await timeIt(() => optMax.optimize(svg));
  const svgoDef = await timeIt(() => svgoOptimize(svg, svgoConfigs.default));

  const svgerMaxOut = svgerMax.value.optimizedSvg;
  const svgoDefOut = svgoDef.value.error ? null : svgoDef.value.data;

  const dOrig = dBytesTotal(svg);
  const dSvger = dBytesTotal(svgerMaxOut);
  const dSvgo = svgoDefOut != null ? dBytesTotal(svgoDefOut) : null;

  const svgerBytes = bytes(svgerMaxOut);
  const svgoBytes = svgoDefOut != null ? bytes(svgoDefOut) : null;

  // Per-path rejection reasons at maximum (precision 1, tolerance 0.1).
  const reasons = pathReasonTally(svg, 1, 0.1);

  const absGap = svgoBytes != null ? svgerBytes - svgoBytes : null; // + => SVGer bigger
  const relGap =
    svgoBytes != null && svgoBytes > 0 ? (svgerBytes - svgoBytes) / svgoBytes : null;

  rows.push({
    file,
    sha256: sha256(raw),
    originalBytes,
    svgerMaxBytes: svgerBytes,
    svgoDefaultBytes: svgoBytes,
    absGapBytes: absGap,
    relGap,
    d: {
      original: dOrig,
      svgerMax: dSvger,
      svgoDefault: dSvgo,
      // non-d byte share of each output (attributes, elements, whitespace)
      svgerNonD: svgerBytes - dSvger,
      svgoNonD: svgoBytes != null ? svgoBytes - dSvgo : null,
    },
    pathReasons: reasons,
    timingMs: {
      svgerMax: svgerMax.ms,
      svgoDefault: svgoDef.ms,
    },
    svgerFail: svgerMax.value.error ? String(svgerMax.value.error) : null,
    svgoFail: svgoDef.value.error || null,
  });
}

// ---- rankings -------------------------------------------------------------
const withGap = rows.filter(r => r.absGapBytes != null);
const byAbs = [...withGap].sort((a, b) => b.absGapBytes - a.absGapBytes).slice(0, 50);
const byRel = [...withGap]
  .filter(r => r.relGap != null)
  .sort((a, b) => b.relGap - a.relGap)
  .slice(0, 50);

// ---- category attribution ------------------------------------------------
// Quantify how much of the residual gap is attributable to `d` (path data) vs
// everything else (attributes/elements/separators), using per-fixture d-vs-non-d
// bytes on BOTH engines so the comparison is like-for-like.
let sumAbsGap = 0;
let sumDAbsGap = 0; // gap that lives in `d` bytes (svger d - svgo d)
let sumNonDAbsGap = 0; // gap that lives outside `d`
for (const r of withGap) {
  sumAbsGap += r.absGapBytes;
  const dGap = r.d.svgoDefault != null ? r.d.svgerMax - r.d.svgoDefault : 0;
  sumDAbsGap += dGap;
  sumNonDAbsGap += r.absGapBytes - dGap;
}

// reason tally aggregated across all paths
const aggReasons = {};
for (const r of rows) {
  for (const [k, v] of Object.entries(r.pathReasons.tally)) {
    aggReasons[k] = (aggReasons[k] || 0) + v;
  }
}
let totalPaths = 0;
let changedPaths = 0;
for (const r of rows) {
  totalPaths += r.pathReasons.changed + r.pathReasons.unchanged;
  changedPaths += r.pathReasons.changed;
}

const report = {
  meta: {
    generatedAt: new Date().toISOString(),
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    svgoVersion,
    corpus: path.relative(repoRoot, corpusDir),
    fixtureCount: files.length,
    baselineRef: 'PR-F maximum (precision 1) vs SVGO 4.1.0 preset-default',
  },
  fixtureManifest: fixturesManifest,
  rows,
  rankings: { byAbsoluteGapTop50: byAbs, byRelativeGapTop50: byRel },
  attribution: {
    totalAbsGapBytes: sumAbsGap,
    dGapBytes: sumDAbsGap,
    nonDGapBytes: sumNonDAbsGap,
    dGapShare: sumAbsGap !== 0 ? sumDAbsGap / sumAbsGap : null,
    nonDGapShare: sumAbsGap !== 0 ? sumNonDAbsGap / sumAbsGap : null,
    totalPaths,
    changedPaths,
    unchangedPaths: totalPaths - changedPaths,
    rejectionReasonsAggregate: aggReasons,
  },
};

if (jsonPath) {
  mkdirSync(path.dirname(jsonPath), { recursive: true });
  writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
}

// ---- human summary --------------------------------------------------------
console.log(`Attribution over ${files.length} fixtures (SVGer maximum vs SVGO default)`);
console.log(`  total absolute gap (SVGer - SVGO) = ${sumAbsGap} bytes`);
console.log(`  ...of which lives in path 'd'      = ${sumDAbsGap} bytes`);
console.log(`  ...of which lives outside 'd'      = ${sumNonDAbsGap} bytes`);
console.log(
  `  paths: ${changedPaths}/${totalPaths} changed; rejection reasons: ${JSON.stringify(aggReasons)}`
);
console.log('\nTop 10 by absolute gap:');
for (const r of byAbs.slice(0, 10)) {
  console.log(
    `  ${r.file.padEnd(28)} gap=+${r.absGapBytes}B (svger ${r.svgerMaxBytes} vs svgo ${r.svgoDefaultBytes}) d: orig ${r.d.original} -> svger ${r.d.svgerMax} / svgo ${r.d.svgoDefault}`
  );
}
console.log('\nTop 10 by relative gap:');
for (const r of byRel.slice(0, 10)) {
  console.log(
    `  ${r.file.padEnd(28)} relGap=${(r.relGap * 100).toFixed(1)}% (+${r.absGapBytes}B)`
  );
}
if (jsonPath) console.log(`\nWrote ${path.relative(repoRoot, jsonPath)}`);
