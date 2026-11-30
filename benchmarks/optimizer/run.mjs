#!/usr/bin/env node
/**
 * ED-SVGER-2026-03 Phase B — reproducible SVGer vs SVGO 4.1.0 benchmark.
 *
 * Track 1 (raw SVG): compares, per fixture, the byte size of
 *   - the original SVG input,
 *   - SVGer's optimized raw SVG (raw optimizer output, NOT a component file),
 *   - SVGO 4.1.0 under pinned configurations (default / precision2 / multipass).
 *
 * It NEVER compares a generated React component against SVGO's raw output.
 *
 * SVGO is loaded from an isolated benchmark environment so it is not a
 * dependency of svger-cli. Point SVGO_MODULE at that environment's Node entry:
 *
 *   SVGO_MODULE=/tmp/svger-bench-env/node_modules/svgo/lib/svgo-node.js \
 *     node benchmarks/optimizer/run.mjs
 *
 * Outputs machine-readable JSON (--json <path>) plus a human summary.
 */

import { readFileSync, writeFileSync, readdirSync, mkdirSync } from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import { createRequire } from 'module';
import { fileURLToPath, pathToFileURL } from 'url';

const require = createRequire(import.meta.url);
const zlib = require('zlib');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');

const argv = process.argv.slice(2);
const argVal = (flag, fallback) => {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : fallback;
};
const corpusDir = path.resolve(
  repoRoot,
  argVal('--corpus', 'assets/svges')
);
const limit = Number(argVal('--limit', '0')) || 0;
const jsonPath = argVal('--json', '');
// SVGO 4.x exposes its Node ESM entry at `lib/svgo-node.js`.
const svgoModulePath =
  process.env.SVGO_MODULE ||
  argVal(
    '--svgo-module',
    '/tmp/svger-bench-env/node_modules/svgo/lib/svgo-node.js'
  );
const gzip = argv.includes('--gzip');

// ---------------------------------------------------------------------------
// Load engines
// ---------------------------------------------------------------------------
const distOptimizers = path.join(repoRoot, 'dist', 'optimizers');
async function loadSvger() {
  const { OptimizerPipeline } = await import(
    pathToFileURL(path.join(distOptimizers, 'optimizer-pipeline.js')).href
  );
  const { OptLevel, getDefaultOptConfig } = await import(
    pathToFileURL(path.join(distOptimizers, 'types.js')).href
  );
  const { basicCleaningStage } = await import(
    pathToFileURL(path.join(distOptimizers, 'basic-cleaner.js')).href
  );
  const { numericStage } = await import(
    pathToFileURL(path.join(distOptimizers, 'advanced-stages.js')).href
  );
  // Mirror the production `SVGProcessor.createOptimizer` wiring exactly.
  function createOptimizer(level) {
    const o = new OptimizerPipeline(getDefaultOptConfig(level));
    if (level !== OptLevel.NONE) o.registerStage('basic-cleaning', basicCleaningStage);
    if ([OptLevel.BALANCED, OptLevel.AGGRESSIVE, OptLevel.MAXIMUM].includes(level))
      o.registerStage('numeric', numericStage);
    return o;
  }
  return { createOptimizer, OptLevel };
}

async function loadSvgo() {
  // svgo's package exports a `svgo` binding; load the Node entry directly.
  const svgoUrl = pathToFileURL(svgoModulePath).href;
  const mod = await import(svgoUrl);
  const optimize = mod.optimize || (mod.default && mod.default.optimize);
  if (typeof optimize !== 'function') {
    throw new Error(`Could not load SVGO optimize() from ${svgoModulePath}`);
  }
  let version = 'unknown';
  try {
    // lib/svgo-node.js -> ../package.json (the svgo package root)
    const pkgPath = path.resolve(
      path.dirname(svgoModulePath),
      '..',
      'package.json'
    );
    version = JSON.parse(readFileSync(pkgPath, 'utf8')).version;
  } catch {}
  return { optimize, version };
}

const svgoConfigModule = await import(
  pathToFileURL(path.join(__dirname, 'svgo-config.mjs')).href
);
const svgoConfigs = svgoConfigModule.configs;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const sha256 = buf => createHash('sha256').update(buf).digest('hex');
const bytes = s => Buffer.byteLength(s, 'utf8');

function pct(a, b) {
  return b > 0 ? ((b - a) / b) * 100 : 0;
}
function median(nums) {
  if (!nums.length) return 0;
  const s = [...nums].sort((x, y) => x - y);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
function percentile(nums, p) {
  if (!nums.length) return 0;
  const s = [...nums].sort((x, y) => x - y);
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return s[idx];
}

async function main() {
  const svger = await loadSvger();
  const svgo = await loadSvgo();
  const svgoVersion = svgo.version;
  if (!svgoVersion.startsWith('4.1.')) {
    console.warn(
      `WARNING: expected SVGO 4.1.x, loaded ${svgoVersion}. Results may not be comparable.`
    );
  }

  let files = readdirSync(corpusDir)
    .filter(f => f.toLowerCase().endsWith('.svg'))
    .sort((a, b) => a.localeCompare(b, 'en'));
  if (limit > 0) files = files.slice(0, limit);

  const levels = ['basic', 'balanced', 'aggressive', 'maximum'];
  const perFixture = [];
  const fixtures = [];

  for (const file of files) {
    const abs = path.join(corpusDir, file);
    const raw = readFileSync(abs);
    const svg = raw.toString('utf8');
    const originalBytes = bytes(svg);

    const fixtureDigest = sha256(raw);
    const fixture = {
      file,
      sha256: fixtureDigest,
      originalBytes,
    };
    fixtures.push(fixture);

    // SVGer raw optimized output per level.
    const svgerOut = {};
    const svgerFail = {};
    for (const level of levels) {
      try {
        const opt = svger.createOptimizer(level);
        const r = await opt.optimize(svg);
        svgerOut[level] = r.optimizedSvg;
      } catch (e) {
        svgerFail[level] = String(e && e.message ? e.message : e);
      }
    }

    // SVGO outputs per pinned config.
    const svgoOut = {};
    const svgoFail = {};
    for (const [name, cfg] of Object.entries(svgoConfigs)) {
      try {
        const r = svgo.optimize(svg, cfg);
        if (r.error) throw new Error(r.error);
        svgoOut[name] = r.data;
      } catch (e) {
        svgoFail[name] = String(e && e.message ? e.message : e);
      }
    }

    const row = {
      file,
      sha256: fixtureDigest,
      originalBytes,
      svger: {},
      svgo: {},
      svgerFail,
      svgoFail,
    };
    for (const level of levels) {
      if (svgerOut[level] !== undefined) {
        const out = svgerOut[level];
        row.svger[level] = {
          bytes: bytes(out),
          reductionPct: pct(bytes(out), originalBytes),
          ...(gzip ? { gzipBytes: bytes(zlib.gzipSync(out)) } : {}),
        };
      }
    }
    for (const name of Object.keys(svgoConfigs)) {
      if (svgoOut[name] !== undefined) {
        const out = svgoOut[name];
        row.svgo[name] = {
          bytes: bytes(out),
          reductionPct: pct(bytes(out), originalBytes),
          ...(gzip ? { gzipBytes: bytes(zlib.gzipSync(out)) } : {}),
        };
      }
    }
    // Ratio SVGer(balanced) / SVGO(default): <=1.00 means SVGer is smaller or equal.
    if (row.svger.balanced && row.svgo.default) {
      row.ratioBalancedVsDefault =
        row.svger.balanced.bytes / row.svgo.default.bytes;
    }
    perFixture.push(row);
  }

  // -------------------------------------------------------------------------
  // Summary statistics
  // -------------------------------------------------------------------------
  const summary = {};
  for (const level of levels) {
    const vals = perFixture.filter(r => r.svger[level]).map(r => r.svger[level]);
    summary[`svger_${level}`] = {
      fixtures: vals.length,
      totalOutputBytes: vals.reduce((a, v) => a + v.bytes, 0),
      medianReductionPct: median(vals.map(v => v.reductionPct)),
      p90ReductionPct: percentile(vals.map(v => v.reductionPct), 90),
      p95ReductionPct: percentile(vals.map(v => v.reductionPct), 95),
    };
  }
  for (const name of Object.keys(svgoConfigs)) {
    const vals = perFixture.filter(r => r.svgo[name]).map(r => r.svgo[name]);
    summary[`svgo_${name}`] = {
      fixtures: vals.length,
      totalOutputBytes: vals.reduce((a, v) => a + v.bytes, 0),
      medianReductionPct: median(vals.map(v => v.reductionPct)),
      p90ReductionPct: percentile(vals.map(v => v.reductionPct), 90),
      p95ReductionPct: percentile(vals.map(v => v.reductionPct), 95),
    };
  }
  // Aggregate size reduction (sum-based) per engine/level.
  const totalOrig = perFixture.reduce((a, r) => a + r.originalBytes, 0);
  summary.totals = { fixtures: perFixture.length, totalOriginalBytes: totalOrig };
  const ratios = perFixture
    .filter(r => r.ratioBalancedVsDefault !== undefined)
    .map(r => r.ratioBalancedVsDefault);
  summary.ratioBalancedVsDefault = {
    median: median(ratios),
    p90: percentile(ratios, 90),
    p95: percentile(ratios, 95),
    within5pct:
      ratios.length > 0
        ? (ratios.filter(x => x <= 1.05).length / ratios.length) * 100
        : 0,
    betterOrEqual: ratios.filter(x => x <= 1.0).length,
    worse: ratios.filter(x => x > 1.0).length,
  };

  const result = {
    meta: {
      generatedAt: new Date().toISOString(),
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      corpus: path.relative(repoRoot, corpusDir),
      fixtureCount: perFixture.length,
      svgoVersion,
      svgoModulePath,
      svgerWiring:
        'basic + numeric stages only (mirrors SVGProcessor.createOptimizer)',
      gzipMeasured: gzip,
    },
    summary,
    fixtures,
    perFixture,
  };

  if (jsonPath) {
    mkdirSync(path.dirname(path.resolve(jsonPath)), { recursive: true });
    writeFileSync(path.resolve(jsonPath), JSON.stringify(result, null, 2));
    console.log(`Wrote ${jsonPath}`);
  }

  // Human summary table.
  console.log('\n=== SVGer vs SVGO baseline (% reduction of original bytes) ===');
  console.log(
    'engine/level              fixtures  totalOutBytes  medianRed%  p90Red%  p95Red%'
  );
  for (const key of Object.keys(summary)) {
    if (key === 'totals' || key === 'ratioBalancedVsDefault') continue;
    const r = summary[key];
    console.log(
      `${key.padEnd(24)}  ${String(r.fixtures).padStart(8)}  ${String(
        r.totalOutputBytes
      ).padStart(13)}  ${r.medianReductionPct.toFixed(2).padStart(10)}  ${r.p90ReductionPct
        .toFixed(2)
        .padStart(7)}  ${r.p95ReductionPct.toFixed(2).padStart(7)}`
    );
  }
  const rb = summary.ratioBalancedVsDefault;
  console.log('\n=== SVGer(balanced) / SVGO(default) size ratio ===');
  console.log(
    `median=${rb.median.toFixed(3)} p90=${rb.p90.toFixed(3)} p95=${rb.p95.toFixed(3)}`
  );
  console.log(
    `within 5% or better: ${rb.within5pct.toFixed(1)}% | better-or-equal: ${rb.betterOrEqual} | worse: ${rb.worse}`
  );
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
