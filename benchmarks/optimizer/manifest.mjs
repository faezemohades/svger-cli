#!/usr/bin/env node
/**
 * Emit a fixture manifest (file name, byte size, sha256, feature tags) for the
 * optimizer benchmark corpus. The manifest is committed so that runs are
 * independently reproducible and fixture drift is detectable.
 *
 *   node benchmarks/optimizer/manifest.mjs --corpus assets/svges \
 *     --out benchmarks/optimizer/fixtures.manifest.json
 */
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const argv = process.argv.slice(2);
const argVal = (flag, fallback) => {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : fallback;
};
const corpusDir = path.resolve(repoRoot, argVal('--corpus', 'assets/svges'));
const outPath = path.resolve(
  repoRoot,
  argVal('--out', 'benchmarks/optimizer/fixtures.manifest.json')
);

function classify(square) {
  const tags = [];
  const dBlob = (square.match(/ d="[^"]*"/g) || []).join('');
  if (/<path/.test(square)) tags.push('path');
  if (/[CcSsQqTt]/.test(dBlob)) tags.push('bezier');
  if (/[Aa]/.test(dBlob)) tags.push('arc');
  if (/<linearGradient|<radialGradient/.test(square)) tags.push('gradient');
  if (/<pattern/.test(square)) tags.push('pattern');
  if (/<clipPath|<mask/.test(square)) tags.push('clip/mask');
  if (/transform=/.test(square)) tags.push('transform');
  if (/<use/.test(square)) tags.push('use');
  if (/<text|<tspan/.test(square)) tags.push('text');
  if (/ id=/.test(square)) tags.push('id');
  if (/<g[\s>]/.test(square)) tags.push('group');
  if (/stroke=/.test(square)) tags.push('stroke');
  if (/fill-rule|clip-rule/.test(square)) tags.push('fill-rule');
  if (/<title|<desc|aria-/.test(square)) tags.push('a11y');
  if (/<polygon|<polyline|<rect|<circle|<ellipse|<line/.test(square))
    tags.push('basic-shapes');
  return tags;
}

const files = readdirSync(corpusDir)
  .filter(f => f.toLowerCase().endsWith('.svg'))
  .sort((a, b) => a.localeCompare(b, 'en'));

const entries = [];
const tagCounts = {};
let totalBytes = 0;
for (const file of files) {
  const raw = readFileSync(path.join(corpusDir, file));
  const square = raw.toString('utf8');
  const tags = classify(square);
  for (const t of tags) tagCounts[t] = (tagCounts[t] || 0) + 1;
  totalBytes += raw.length;
  entries.push({
    file,
    bytes: raw.length,
    sha256: createHash('sha256').update(raw).digest('hex'),
    tags,
  });
}

const manifest = {
  corpus: path.relative(repoRoot, corpusDir),
  fixtureCount: entries.length,
  totalBytes,
  tagCounts,
  entries,
};

mkdirSync(path.dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify(manifest, null, 2));
console.log(
  `Wrote ${path.relative(repoRoot, outPath)} (${entries.length} fixtures, ${totalBytes} bytes)`
);
console.log('tagCounts:', tagCounts);
