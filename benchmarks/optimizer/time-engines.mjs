#!/usr/bin/env node
/**
 * ED-SVGER-2026-03 PR-G1 — wall-clock timing (evidence-only).
 *
 * Warms up, then measures the median total time to optimize the whole corpus
 * once per engine, repeated for a fixed number of iterations. Reports ms per
 * full-corpus pass for SVGer `maximum` and SVGO `default`/`precision2`.
 *
 * This changes nothing; it only times the shipped wiring.
 *
 * Usage:
 *   SVGO_MODULE=/tmp/svger-bench-env/node_modules/svgo/lib/svgo-node.js \
 *     node benchmarks/optimizer/time-engines.mjs \
 *       --corpus assets/svges --warmup 2 --iters 7 \
 *       --json benchmarks/optimizer/results/pr-g1-timing.json
 *
 * Requires a prior `npm run build` (imports from dist/).
 */
import { readFileSync, writeFileSync, readdirSync, mkdirSync } from 'fs';
import path from 'path';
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
const warmup = Number(argVal('--warmup', '2'));
const iters = Number(argVal('--iters', '7'));
const svgoModulePath =
  process.env.SVGO_MODULE ||
  argVal('--svgo-module', '/tmp/svger-bench-env/node_modules/svgo/lib/svgo-node.js');

const distOptimizers = path.join(repoRoot, 'dist', 'optimizers');
const { createProductionOptimizer } = await import(
  pathToFileURL(path.join(distOptimizers, 'production-optimizer.js')).href
);
const svgoMod = await import(pathToFileURL(svgoModulePath).href);
const svgoOptimize = svgoMod.optimize || svgoMod.default?.optimize;
const { configs: svgoConfigs } = await import(
  pathToFileURL(path.join(__dirname, 'svgo-config.mjs')).href
);

const files = readdirSync(corpusDir)
  .filter(f => f.toLowerCase().endsWith('.svg'))
  .sort((a, b) => a.localeCompare(b, 'en'));
const docs = files.map(f => ({ file: f, svg: readFileSync(path.join(corpusDir, f), 'utf8') }));

const median = nums => {
  if (!nums.length) return 0;
  const s = [...nums].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

const optMax = createProductionOptimizer('maximum');

const engines = {
  svger_maximum: async () => {
    for (const d of docs) await optMax.optimize(d.svg);
  },
  svgo_default: async () => {
    for (const d of docs) svgoOptimize(d.svg, svgoConfigs.default);
  },
  svgo_precision2: async () => {
    for (const d of docs) svgoOptimize(d.svg, svgoConfigs.precision2);
  },
};

const results = {};
for (const [name, fn] of Object.entries(engines)) {
  for (let i = 0; i < warmup; i++) await fn();
  const samples = [];
  for (let i = 0; i < iters; i++) {
    const t0 = performance.now();
    await fn();
    samples.push(performance.now() - t0);
  }
  results[name] = {
    medianMs: median(samples),
    minMs: Math.min(...samples),
    maxMs: Math.max(...samples),
    samplesMs: samples,
  };
}

const report = {
  meta: {
    generatedAt: new Date().toISOString(),
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cpu: (readFileSync('/proc/cpuinfo', 'utf8').match(/model name\s*:\s*(.+)/) || [])[1] || 'unknown',
    corpus: path.relative(repoRoot, corpusDir),
    fixtures: files.length,
    warmup,
    iters,
  },
  results,
};

if (jsonPath) {
  mkdirSync(path.dirname(jsonPath), { recursive: true });
  writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
}

console.log(`Wall-clock timing over ${files.length} fixtures (warmup=${warmup}, iters=${iters})`);
for (const [name, r] of Object.entries(results)) {
  console.log(`  ${name.padEnd(18)} median=${r.medianMs.toFixed(1)}ms  min=${r.minMs.toFixed(1)}  max=${r.maxMs.toFixed(1)}`);
}
if (jsonPath) console.log(`\nWrote ${path.relative(repoRoot, jsonPath)}`);
