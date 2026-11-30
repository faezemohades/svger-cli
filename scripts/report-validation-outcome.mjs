#!/usr/bin/env node
/**
 * G1-REVIEW-04 evidence #5: make a rasterizer-dependent run's outcome
 * EXPLICIT.
 *
 * Suites that need the optional rasterizer (sharp/pixelmatch/pngjs) self-skip
 * (exit 0) when it is absent. A zero exit code must NOT be mistaken for
 * success, so this reporter scans the captured output and requires:
 *   - no `SKIP` line,
 *   - at least one explicit `PASS` marker, and
 *   - a `<suite> suite passed.` completion marker.
 * It:
 *   - writes a `PASS` or `SKIP`/`FAIL` line into the job summary, and
 *   - exits 0 only for an explicit PASS, 1 for SKIP or for no recognizable
 *     outcome. On a required job (where the rasterizer is installed on
 *     purpose) an unexpected SKIP therefore fails the job.
 *
 * Works for any suite that prints an explicit `PASS ... suite passed.` line
 * (real-engine, visual diff, visual integration).
 *
 * Usage: node scripts/report-validation-outcome.mjs <output-file> <suite-label>
 */
import { readFileSync, appendFileSync } from 'node:fs';

const [, , outputPath, label = 'real-engine validation'] = process.argv;
const summaryPath = process.env.GITHUB_STEP_SUMMARY;

function writeSummary(marker, detail) {
  if (!summaryPath) return;
  appendFileSync(summaryPath, `### ${marker} — ${label}\n\n${detail}\n\n`);
}

if (!outputPath) {
  console.error('usage: report-validation-outcome.mjs <output-file> [label]');
  process.exit(2);
}

let output = '';
try {
  output = readFileSync(outputPath, 'utf8');
} catch (error) {
  const detail = `could not read suite output "${outputPath}": ${error.message}`;
  console.error(`FAIL  ${label}: ${detail}`);
  writeSummary('FAIL', detail);
  process.exit(1);
}

const lines = output.split(/\r?\n/);
const passCount = lines.filter(line => /^PASS\b/u.test(line)).length;
// Accept any "<suite> suite passed." completion marker so this reporter can
// gate the real-engine, visual diff, and visual integration suites alike.
const suitePassed = lines.some(line => /\bsuite passed\.$/u.test(line));
const skipLines = lines.filter(line => /^SKIP\b/u.test(line));

if (skipLines.length > 0) {
  const detail = [
    'the suite self-skipped; the required rasterizer was expected to be present.',
    ...skipLines.map(line => `> ${line}`),
  ].join('\n');
  console.error(`SKIP  ${label}`);
  console.error(detail);
  writeSummary('SKIP', detail);
  process.exit(1);
}

if (!suitePassed || passCount === 0) {
  const detail = [
    'no explicit PASS marker was produced by the suite.',
    `found ${passCount} PASS line(s); suite-complete marker ${
      suitePassed ? 'present' : 'absent'
    }.`,
  ].join('\n');
  console.error(`FAIL  ${label}: ${detail}`);
  writeSummary('FAIL', detail);
  process.exit(1);
}

const detail = `${passCount} scenario(s) reported PASS; suite-complete marker present.`;
console.log(`PASS  ${label}: ${detail}`);
writeSummary('PASS', detail);
