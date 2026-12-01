#!/usr/bin/env node
/**
 * ED-SVGER-2026-03 PR-G1 — quantify the exact, gate-preserving improvement levers.
 *
 * Evidence-only. This does NOT change the optimizer; it measures, from the
 * production wiring, how many bytes each *proposed* lever could recover:
 *
 *   Lever #1  precision-fallback
 *       Paths that are rejected ("not-equivalent") at `maximum` precision (1)
 *       but become admissible — and shorter — at a lower precision while still
 *       passing the SAME Euclidean gate. This is the safest lever: it only
 *       ever accepts a candidate the existing gate already approves.
 *
 *   Lever #2  leading-zero elision
 *       In the SVGer-maximum output, how many number tokens look like
 *       `0.<digits>` or `-0.<digits>` that could serialise as `.<digits>` /
 *       `-.<digits>` without changing the numeric value. One byte saved per
 *       occurrence. Purely a serialization change; zero geometric effect.
 *
 *   Lever #3  C -> S smooth shorthand
 *       Cubic `C`/`c` segments whose first control point is the *exact*
 *       reflection of the previous segment's outgoing control point about the
 *       current point. Such a segment is byte-for-byte equivalent to an `S`
 *       segment (which omits that control point). Counts are derived from the
 *       parsed absolute segment stream, so they are exact.
 *
 * Usage:
 *   node benchmarks/optimizer/quantify-levers.mjs \
 *     --corpus assets/svges --json benchmarks/optimizer/results/pr-g1-levers.json
 *
 * Requires a prior `npm run build` (it imports from dist/).
 */
import { readFileSync, writeFileSync, readdirSync, mkdirSync } from 'fs';
import path from 'path';
import { pathToFileURL, fileURLToPath } from 'url';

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

const distOptimizers = path.join(repoRoot, 'dist', 'optimizers');
const bytes = s => Buffer.byteLength(s, 'utf8');

const { createProductionOptimizer } = await import(
  pathToFileURL(path.join(distOptimizers, 'production-optimizer.js')).href
);
const { optimizePathData, parsePathData, toAbsoluteSegments } = await import(
  pathToFileURL(path.join(distOptimizers, 'safe-path-optimizer.js')).href
);

// ---- path `d` extraction (same approach as attribute-gap.mjs) -------------
const PATH_TAG_RE = /<path\b[^>]*>/g;
const D_ATTR_RE = /\sd\s*=\s*("([^"]*)"|'([^']*)')/;
function extractPaths(svg) {
  const out = [];
  let m;
  PATH_TAG_RE.lastIndex = 0;
  while ((m = PATH_TAG_RE.exec(svg))) {
    const d = D_ATTR_RE.exec(m[0]);
    const value = d ? (d[2] !== undefined ? d[2] : d[3]) : '';
    if (value) out.push(value);
  }
  return out;
}

// Precisions to try, in order, when falling back from `maximum` (precision 1).
// Each step re-applies the SAME gate (tolerance derived from that precision),
// so an accepted candidate is guaranteed admissible by construction.
function fallbackChain() {
  return [
    { precision: 1, tolerance: 2 * 0.5 * Math.pow(10, -1) + 1e-9 },
    { precision: 2, tolerance: 2 * 0.5 * Math.pow(10, -2) + 1e-9 },
  ];
}
const CHAIN = fallbackChain();

const ZERO_LEAD_RE = /(^|[^0-9.])-?0(?=\.[0-9])/g;

function countLeadingZeros(d) {
  let n = 0;
  ZERO_LEAD_RE.lastIndex = 0;
  let m;
  while ((m = ZERO_LEAD_RE.exec(d))) n++;
  return n;
}

function countSmoothableCubics(d) {
  const parsed = parsePathData(d);
  if (!parsed) return { cubics: 0, smoothable: 0 };
  // AbsSegment = { type, values }. For C: values = [x1,y1,x2,y2,x,y]; the
  // segment's start point is the running current point (previous endpoint).
  const segs = toAbsoluteSegments(parsed);
  let cubics = 0;
  let smoothable = 0;
  let cur = [0, 0];
  let prev = null; // { type, ctrl2:[x2,y2] } of previous segment
  const close = (a, b) => Math.abs(a[0] - b[0]) < 1e-9 && Math.abs(a[1] - b[1]) < 1e-9;
  for (const s of segs) {
    const v = s.values;
    let end = cur;
    if (s.type === 'C') {
      cubics++;
      const x1 = v[0];
      const y1 = v[1];
      const x2 = v[2];
      const y2 = v[3];
      end = [v[4], v[5]];
      if (prev && prev.type === 'C') {
        // C->S is exact when the first control point is the reflection of the
        // previous segment's second control point about the current point.
        const rx = 2 * cur[0] - prev.ctrl2[0];
        const ry = 2 * cur[1] - prev.ctrl2[1];
        if (close([rx, ry], [x1, y1])) smoothable++;
      }
    } else if (v.length >= 2) {
      end = [v[v.length - 2], v[v.length - 1]];
    }
    prev = s.type === 'C' ? { type: 'C', ctrl2: [v[2], v[3]] } : { type: s.type, ctrl2: null };
    cur = end;
  }
  return { cubics, smoothable };
}

// ---- main -----------------------------------------------------------------
const files = readdirSync(corpusDir)
  .filter(f => f.toLowerCase().endsWith('.svg'))
  .sort((a, b) => a.localeCompare(b, 'en'))
  .slice(0, limit > 0 ? limit : undefined);

const optMax = createProductionOptimizer('maximum');

const perFile = [];
const totals = {
  fixtures: 0,
  pathsAtMaximum: 0,
  pathsRejectedAtMaximum: 0,
  lever1RecoverableBytes: 0,
  lever1RecoveredPaths: 0,
  lever2LeadingZeroTokens: 0,
  lever3CubicSegments: 0,
  lever3SmoothableCubics: 0,
};

for (const file of files) {
  const svg = readFileSync(path.join(corpusDir, file), 'utf8');
  const out = await optMax.optimize(svg);
  const outSvg = out.optimizedSvg;

  const origPaths = extractPaths(svg);
  const outPaths = extractPaths(outSvg);

  // Lever #2 — leading zeros still present in the shipped maximum output.
  let leadingZeros = 0;
  // Lever #3 — C->S over the emitted path data.
  let cubics = 0;
  let smoothable = 0;
  for (const d of outPaths) {
    leadingZeros += countLeadingZeros(d);
    const s = countSmoothableCubics(d);
    cubics += s.cubics;
    smoothable += s.smoothable;
  }

  // Lever #1 — precision fallback over ORIGINAL paths (what maximum left big).
  let rejected = 0;
  let recoveredBytes = 0;
  let recoveredPaths = 0;
  for (const d of origPaths) {
    const maxTry = optimizePathData(d, { precision: CHAIN[0].precision, tolerance: CHAIN[0].tolerance });
    if (maxTry.changed) continue; // already optimized at max precision
    rejected++;
    // Try the next precision down; accept the FIRST strictly-shorter candidate.
    for (let k = 1; k < CHAIN.length; k++) {
      const t = optimizePathData(d, { precision: CHAIN[k].precision, tolerance: CHAIN[k].tolerance });
      if (t.changed && bytes(t.data) < bytes(d)) {
        recoveredBytes += bytes(d) - bytes(t.data);
        recoveredPaths++;
        break;
      }
    }
  }

  perFile.push({
    file,
    leadingZeroTokens: leadingZeros,
    cubicSegments: cubics,
    smoothableCubics: smoothable,
    pathsRejectedAtMaximum: rejected,
    lever1RecoveredPaths: recoveredPaths,
    lever1RecoverableBytes: recoveredBytes,
  });

  totals.fixtures++;
  totals.pathsAtMaximum += origPaths.length;
  totals.pathsRejectedAtMaximum += rejected;
  totals.lever1RecoverableBytes += recoveredBytes;
  totals.lever1RecoveredPaths += recoveredPaths;
  totals.lever2LeadingZeroTokens += leadingZeros;
  totals.lever3CubicSegments += cubics;
  totals.lever3SmoothableCubics += smoothable;
}

// Sort per-file rows by each lever's magnitude for the doc.
const topByLever1 = [...perFile]
  .filter(r => r.lever1RecoverableBytes > 0)
  .sort((a, b) => b.lever1RecoverableBytes - a.lever1RecoverableBytes)
  .slice(0, 20);
const topByLever2 = [...perFile]
  .filter(r => r.leadingZeroTokens > 0)
  .sort((a, b) => b.leadingZeroTokens - a.leadingZeroTokens)
  .slice(0, 20);
const topByLever3 = [...perFile]
  .filter(r => r.smoothableCubics > 0)
  .sort((a, b) => b.smoothableCubics - a.smoothableCubics)
  .slice(0, 20);

const report = {
  meta: {
    generatedAt: new Date().toISOString(),
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    corpus: path.relative(repoRoot, corpusDir),
    fixtureCount: files.length,
    maximumPrecision: CHAIN[0].precision,
    fallbackChain: CHAIN,
    baselineLevel: 'maximum',
  },
  totals,
  notes: {
    lever1:
      'Bytes recovered by retrying currently-rejected paths at a lower precision that still passes the SAME Euclidean gate. Zero policy risk: candidates are gate-admissible by construction.',
    lever2:
      'Number tokens of the form 0.x / -0.x present in the shipped maximum output; eliding the leading zero saves exactly one byte each with no numeric change.',
    lever3:
      'Cubic segments whose first control point is the exact reflection of the previous outgoing control point; each is byte-equivalent to an S segment that omits it.',
  },
  rankings: {
    byLever1: topByLever1,
    byLever2: topByLever2,
    byLever3: topByLever3,
  },
  perFile,
};

if (jsonPath) {
  mkdirSync(path.dirname(jsonPath), { recursive: true });
  writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
}

console.log(`Lever quantification over ${files.length} fixtures (level=maximum)`);
console.log(`  Lever #1 precision-fallback : ${totals.lever1RecoveredPaths} paths, ${totals.lever1RecoverableBytes} bytes recoverable`);
console.log(`  Lever #2 leading-zero elision: ${totals.lever2LeadingZeroTokens} tokens (~${totals.lever2LeadingZeroTokens} bytes)`);
console.log(`  Lever #3 C->S smooth        : ${totals.lever3SmoothableCubics}/${totals.lever3CubicSegments} cubics exactly smoothable`);
if (jsonPath) console.log(`\nWrote ${path.relative(repoRoot, jsonPath)}`);
