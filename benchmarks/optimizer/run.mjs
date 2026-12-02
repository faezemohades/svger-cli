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
const corpusDir = path.resolve(repoRoot, argVal('--corpus', 'assets/svges'));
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
// PR-G2B.2 §7 addendum: also record brotli byte sizes, per-fixture runtime and
// peak RSS (process/level aggregate), and safe-path rejection reasons. These are
// opt-in so the historical baselines remain byte-for-byte reproducible without them.
const brotli = argv.includes('--brotli');
const timing = argv.includes('--timing');
const safePathReasons = argv.includes('--safe-path-reasons');
const brotliOpts = {
  params: {
    [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
    [zlib.constants.BROTLI_PARAM_LGWIN]: 22,
  },
};
function brotliBytes(s) {
  return bytes(zlib.brotliCompressSync(Buffer.from(s, 'utf8'), brotliOpts));
}

// ---------------------------------------------------------------------------
// Load engines
// ---------------------------------------------------------------------------
const distOptimizers = path.join(repoRoot, 'dist', 'optimizers');
async function loadSvger() {
  const { OptLevel } = await import(
    pathToFileURL(path.join(distOptimizers, 'types.js')).href
  );
  // Use the SAME authoritative wiring as the production `SVGProcessor`
  // (A3 consolidation). No locally-replicated stage list here — if the
  // benchmark re-created the stage list it could silently drift from what
  // actually ships. `createProductionOptimizer` is the single source of truth.
  const { createProductionOptimizer } = await import(
    pathToFileURL(path.join(distOptimizers, 'production-optimizer.js')).href
  );
  // The safe-path stage is the one whose geometric-equivalence gate PR-G2B.2
  // redesigned. We load it directly so the benchmark can record, per fixture,
  // whether the gate admitted a rewrite or rejected it (returned the original).
  const { optimizePathsInSVG } = await import(
    pathToFileURL(path.join(distOptimizers, 'safe-path-stage.js')).href
  );
  return {
    createOptimizer: createProductionOptimizer,
    OptLevel,
    optimizePathsInSVG,
  };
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
  const idx = Math.min(
    s.length - 1,
    Math.max(0, Math.ceil((p / 100) * s.length) - 1)
  );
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

    // SVGer raw optimized output per level (with optional per-fixture timing).
    const svgerOut = {};
    const svgerFail = {};
    const svgerMs = {};
    for (const level of levels) {
      try {
        const opt = svger.createOptimizer(level);
        const t0 = timing ? process.hrtime.bigint() : 0n;
        const r = await opt.optimize(svg);
        if (timing) {
          svgerMs[level] = Number(process.hrtime.bigint() - t0) / 1e6;
        }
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

    // Safe-path gate diagnostics: run the redesigned stage at the SAME
    // precision/tolerance production uses at aggressive(round→2) and
    // maximum(round→1). `changed === false` means the gate rejected every
    // rewrite (returned the original) or there was nothing to rewrite; a
    // `fallbackReason` records a hard fallback. This is the "rejected reasons"
    // evidence required by PR-G2B.2 §7.
    const safePath = {};
    if (safePathReasons) {
      for (const [level, precision] of [
        ['aggressive', 2],
        ['maximum', 1],
      ]) {
        try {
          const roundingEps = 0.5 * Math.pow(10, -precision);
          const res = svger.optimizePathsInSVG(svg, {
            preservePrecision: false,
            precision,
            tolerance: 2 * roundingEps + 1e-9,
          });
          safePath[level] = {
            changed: res.changed,
            pathsChanged: res.pathsChanged,
            bytesSaved: res.bytesSaved,
            reason: res.changed
              ? 'admitted'
              : res.fallbackReason || 'no-rewrite-available',
          };
        } catch (e) {
          safePath[level] = {
            changed: false,
            reason: `error:${e && e.message ? e.message : e}`,
          };
        }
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
      ...(safePathReasons ? { safePath } : {}),
    };
    for (const level of levels) {
      if (svgerOut[level] !== undefined) {
        const out = svgerOut[level];
        row.svger[level] = {
          bytes: bytes(out),
          reductionPct: pct(bytes(out), originalBytes),
          ...(gzip ? { gzipBytes: bytes(zlib.gzipSync(out)) } : {}),
          ...(brotli ? { brotliBytes: brotliBytes(out) } : {}),
          ...(timing ? { ms: svgerMs[level] } : {}),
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
          ...(brotli ? { brotliBytes: brotliBytes(out) } : {}),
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
  // Compressed-byte aggregates (only when the corresponding flag is set).
  const addCompressed = (entry, vals, key) => {
    const got = vals.filter(v => v[key] !== undefined);
    if (got.length) {
      entry[key] = {
        total: got.reduce((a, v) => a + v[key], 0),
        median: median(got.map(v => v[key])),
        p90: percentile(
          got.map(v => v[key]),
          90
        ),
        p95: percentile(
          got.map(v => v[key]),
          95
        ),
      };
    }
  };
  for (const level of levels) {
    const vals = perFixture
      .filter(r => r.svger[level])
      .map(r => r.svger[level]);
    const entry = {
      fixtures: vals.length,
      totalOutputBytes: vals.reduce((a, v) => a + v.bytes, 0),
      medianReductionPct: median(vals.map(v => v.reductionPct)),
      p90ReductionPct: percentile(
        vals.map(v => v.reductionPct),
        90
      ),
      p95ReductionPct: percentile(
        vals.map(v => v.reductionPct),
        95
      ),
    };
    if (gzip) addCompressed(entry, vals, 'gzipBytes');
    if (brotli) addCompressed(entry, vals, 'brotliBytes');
    if (timing) {
      const ms = vals.filter(v => v.ms !== undefined).map(v => v.ms);
      entry.ms = {
        total: ms.reduce((a, v) => a + v, 0),
        median: median(ms),
        p90: percentile(ms, 90),
        p95: percentile(ms, 95),
        max: ms.length ? Math.max(...ms) : 0,
      };
    }
    summary[`svger_${level}`] = entry;
  }
  for (const name of Object.keys(svgoConfigs)) {
    const vals = perFixture.filter(r => r.svgo[name]).map(r => r.svgo[name]);
    const entry = {
      fixtures: vals.length,
      totalOutputBytes: vals.reduce((a, v) => a + v.bytes, 0),
      medianReductionPct: median(vals.map(v => v.reductionPct)),
      p90ReductionPct: percentile(
        vals.map(v => v.reductionPct),
        90
      ),
      p95ReductionPct: percentile(
        vals.map(v => v.reductionPct),
        95
      ),
    };
    if (gzip) addCompressed(entry, vals, 'gzipBytes');
    if (brotli) addCompressed(entry, vals, 'brotliBytes');
    summary[`svgo_${name}`] = entry;
  }
  // Rejection-reason tally across the safe-path stage (per level).
  if (safePathReasons) {
    const tally = { aggressive: {}, maximum: {} };
    for (const r of perFixture) {
      for (const level of ['aggressive', 'maximum']) {
        const reason =
          (r.safePath && r.safePath[level] && r.safePath[level].reason) ||
          'missing';
        tally[level][reason] = (tally[level][reason] || 0) + 1;
      }
    }
    summary.safePathReasons = tally;
  }
  // Aggregate size reduction (sum-based) per engine/level.
  const totalOrig = perFixture.reduce((a, r) => a + r.originalBytes, 0);
  summary.totals = {
    fixtures: perFixture.length,
    totalOriginalBytes: totalOrig,
  };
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
        'createProductionOptimizer (basic + numeric + safe-path @ aggressive/maximum) — same wiring as SVGProcessor',
      gzipMeasured: gzip,
      brotliMeasured: brotli,
      timingMeasured: timing,
      safePathReasonsRecorded: safePathReasons,
      // Peak resident set size of the whole benchmark process (RSS). Node's
      // `maxRSS` is reported in kilobytes on Linux; per-fixture memory is not
      // separable without per-input workers, so this bounds all fixtures.
      peakRssBytes: process.resourceUsage().maxRSS * 1024,
      rssNowBytes: process.memoryUsage().rss,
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
  console.log(
    '\n=== SVGer vs SVGO baseline (% reduction of original bytes) ==='
  );
  console.log(
    'engine/level              fixtures  totalOutBytes  medianRed%  p90Red%  p95Red%'
  );
  for (const key of Object.keys(summary)) {
    if (
      key === 'totals' ||
      key === 'ratioBalancedVsDefault' ||
      key === 'safePathReasons'
    )
      continue;
    const r = summary[key];
    console.log(
      `${key.padEnd(24)}  ${String(r.fixtures).padStart(8)}  ${String(
        r.totalOutputBytes
      ).padStart(
        13
      )}  ${r.medianReductionPct.toFixed(2).padStart(10)}  ${r.p90ReductionPct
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

  if (gzip || brotli) {
    console.log('\n=== Compressed totals (sum over fixtures, bytes) ===');
    console.log(
      'engine/level              rawTotal  gzipTotal  brotliTotal  medianBrotli'
    );
    for (const key of Object.keys(summary)) {
      if (
        key === 'totals' ||
        key === 'ratioBalancedVsDefault' ||
        key === 'safePathReasons'
      )
        continue;
      const r = summary[key];
      const gz = r.gzipBytes ? r.gzipBytes.total : '-';
      const br = r.brotliBytes ? r.brotliBytes.total : '-';
      const brMed = r.brotliBytes ? r.brotliBytes.median.toFixed(1) : '-';
      console.log(
        `${key.padEnd(24)}  ${String(r.totalOutputBytes).padStart(8)}  ${String(gz).padStart(9)}  ${String(br).padStart(11)}  ${String(brMed).padStart(12)}`
      );
    }
  }

  if (timing) {
    console.log('\n=== SVGer runtime (ms per fixture) ===');
    console.log(
      'level                     total    median     p90     p95     max'
    );
    for (const level of levels) {
      const m = summary[`svger_${level}`].ms;
      if (!m) continue;
      console.log(
        `${level.padEnd(24)}  ${m.total.toFixed(1).padStart(7)}  ${m.median.toFixed(2).padStart(7)}  ${m.p90.toFixed(2).padStart(6)}  ${m.p95.toFixed(2).padStart(6)}  ${m.max.toFixed(2).padStart(6)}`
      );
    }
    const rssMb = (result.meta.peakRssBytes / (1024 * 1024)).toFixed(1);
    console.log(`\nPeak process RSS: ${rssMb} MiB (bounds all fixtures)`);
  }

  if (safePathReasons) {
    console.log('\n=== Safe-path gate outcome tally (per level) ===');
    for (const level of ['aggressive', 'maximum']) {
      const t = summary.safePathReasons[level] || {};
      const parts = Object.entries(t)
        .sort((a, b) => b[1] - a[1])
        .map(([k, v]) => `${k}=${v}`);
      console.log(`${level.padEnd(12)} ${parts.join('  ')}`);
    }
  }
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
