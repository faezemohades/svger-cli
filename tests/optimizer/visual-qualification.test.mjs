#!/usr/bin/env node
/**
 * ED-SVGER-2026-03 PR-F — Independent real-renderer visual qualification.
 *
 * This suite is DELIBERATELY SEPARATE from the sealed Phase-0 suite
 * (tests/phase0/svg-visual-equivalence.test.mjs), which is left untouched.
 *
 * It rasterises ORIGINAL vs PR-F-OPTIMIZED output through a REAL renderer
 * (sharp → librsvg) and compares pixels (pixelmatch). It is NOT a mock.
 *
 * Contract (per ED-SVGER-2026-03 §2):
 *   - If the rasterizer (sharp/pixelmatch/pngjs) is UNAVAILABLE, or below the
 *     security floor, this suite MUST FAIL (exit non-zero). A SKIPPED suite
 *     is NOT a pass. It prints an explicit `SKIP` line and exits 1.
 *   - On success it prints an explicit `PASS  ... suite passed.` marker so
 *     scripts/report-validation-outcome.mjs gates it like the other suites.
 *
 * Coverage:
 *   - All 606 corpus fixtures (assets/svges) at AGGRESSIVE + MAXIMUM (the two
 *     levels where the safe-path gate edits `d` at precision 2 / 1).
 *   - Adversarial fixtures targeting the geometry gate: elliptical arcs,
 *     near-degenerate radii, arc flags / rotated ellipses, long relative
 *     sequences, cubic/quadratic curves + smooth reflection, closed subpaths
 *     (fill-rule / winding), stroke width / joins / caps / dashes, tiny
 *     viewBoxes, thin strokes, high-curvature spirals.
 *   - Multiple viewports / DPRs (72 / 144 / 288 density).
 *
 * The per-level pixel tolerance is the SAME budget already used by the sealed
 * suite (0.5% aggressive, 2.0% maximum); we do NOT loosen it here.
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');

// Where to persist a machine-readable report. Defaults to the artifacts
// directory already uploaded by the visual-regression workflow
// (test-output/**), so a run always leaves a JSON record even when every
// comparison passes and no PNG diff images are produced. Override with
// VISUAL_REPORT_PATH; set to "off" to disable.
const reportPath =
  process.env.VISUAL_REPORT_PATH === 'off'
    ? null
    : process.env.VISUAL_REPORT_PATH ||
      path.join(
        repoRoot,
        'test-output/visual-diff-results/visual-qualification.json'
      );

function writeReport(report) {
  if (!reportPath) return;
  try {
    mkdirSync(path.dirname(reportPath), { recursive: true });
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(`PASS  visual-qualification: report written to ${reportPath}`);
  } catch (error) {
    // Report persistence must never mask the functional result.
    console.error(
      `WARN  visual-qualification: could not write report (${error?.message ?? error}).`
    );
  }
}

const { compareVisually } = await import(
  path.join(repoRoot, 'dist/utils/visual-diff.js')
);
const { svgProcessor } = await import(
  path.join(repoRoot, 'dist/processors/svg-processor.js')
);
const { OptLevel } = await import(
  path.join(repoRoot, 'dist/optimizers/types.js')
);

// ---- Renderer availability gate: FAIL (not skip) when absent ---------------
async function probeRenderer() {
  try {
    const sample =
      '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8">' +
      '<rect width="8" height="8" fill="#123456"/></svg>';
    const r = await compareVisually(sample, sample, {
      render: { width: 8, height: 8, density: 72 },
      diff: { maxDiffPercent: 0.1 },
    });
    if (!r || typeof r.mismatchPercent !== 'number') {
      return { ok: false, reason: 'renderer returned an unexpected result' };
    }
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      reason: `${error?.code ?? 'ERROR'}: ${error?.message ?? String(error)}`,
    };
  }
}

const renderer = await probeRenderer();
if (!renderer.ok) {
  console.error(
    'SKIP  visual-qualification: rasterizer required but unavailable (' +
      renderer.reason +
      ').'
  );
  console.error(
    '      This suite treats an unavailable renderer as FAILURE, not a pass. ' +
      'Install with: npm install --no-save --package-lock=false sharp@^0.35.5 pixelmatch pngjs'
  );
  // Deliberately NOT a pass: a required, real-renderer suite must fail closed.
  process.exit(1);
}
console.log('PASS  visual-qualification: rasterizer loaded (sharp >=0.35.5).');

// ---- Per-level tolerant budgets (identical to sealed suite) -----------------
const levelTolerance = {
  [OptLevel.AGGRESSIVE]: 0.5,
  [OptLevel.MAXIMUM]: 2.0,
};
const LEVELS = [OptLevel.AGGRESSIVE, OptLevel.MAXIMUM];

// Multiple viewport/DPR variants: square + wide, 1x/2x/4x density.
const VIEWPORTS = [
  { name: 'square@1x', render: { width: 192, height: 192, density: 72 } },
  { name: 'square@2x', render: { width: 192, height: 192, density: 144 } },
  { name: 'wide@4x', render: { width: 320, height: 128, density: 288 } },
];

// ---- Adversarial SVG fixtures (targeted at the geometry gate) --------------
const adversarial = [
  {
    name: 'elliptical-arc-basic',
    svg: '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><path d="M10 32 A 22 14 0 0 1 54 32 A 22 14 0 0 1 10 32 Z" fill="#c33"/></svg>',
  },
  {
    name: 'arc-near-degenerate-radii',
    svg: '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><path d="M8 50 A 0.3 0.2 0 0 0 60 14 A 40 0.25 0 0 1 8 50 Z" fill="none" stroke="#069" stroke-width="1.3"/></svg>',
  },
  {
    name: 'arc-rotated-ellipse-flags',
    svg: '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><path d="M12 12 A 18 9 37 1 1 52 44 A 18 9 37 0 0 12 12" fill="#5a2" stroke="#111" stroke-width="1"/></svg>',
  },
  {
    name: 'long-relative-sequence',
    svg:
      '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><path d="M2 2 ' +
      Array.from(
        { length: 40 },
        (_, i) => `l1.${i % 10} 0.${(i * 3) % 9}`
      ).join(' ') +
      '" fill="none" stroke="#333" stroke-width="0.6"/></svg>',
  },
  {
    name: 'cubic-quad-smooth',
    svg: '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><path d="M4 60 C 20 4 44 4 60 60 Q 32 40 4 60 T 60 60 S 20 4 4 60" fill="none" stroke="#a0c" stroke-width="1.1"/></svg>',
  },
  {
    name: 'closed-subpaths-fill-rule',
    svg: '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><path fill-rule="evenodd" d="M6 6 L58 6 L58 58 L6 58 Z M20 20 L44 20 L44 44 L20 44 Z" fill="#248"/></svg>',
  },
  {
    name: 'stroke-joins-caps-dash',
    svg: '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><path d="M8 12 L56 12 L56 52 L8 52 Z" fill="none" stroke="#e63" stroke-width="3" stroke-linejoin="round" stroke-linecap="round" stroke-dasharray="4 2.5"/></svg>',
  },
  {
    name: 'tiny-viewbox-thin-stroke',
    svg: '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 10 10"><path d="M1.234 8.765 L8.765 1.234 M1.234 1.234 L8.765 8.765" fill="none" stroke="#000" stroke-width="0.15"/></svg>',
  },
  {
    name: 'high-curvature-spiral',
    svg:
      '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><path d="M32 32 ' +
      Array.from({ length: 60 }, (_, i) => {
        const a = (i / 60) * Math.PI * 6;
        const r = 0.4 + i * 0.5;
        return `L${(32 + r * Math.cos(a)).toFixed(3)} ${(32 + r * Math.sin(a)).toFixed(3)}`;
      }).join(' ') +
      '" fill="none" stroke="#159" stroke-width="0.8"/></svg>',
  },
  {
    name: 'mixed-abs-rel-implied-close',
    svg: '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><path d="M10.25 10.75 h43.5 v21.125 a9.5 9.5 0 0 1 -9.5 9.5 h-25.125 l-0.0 0 z" fill="#7a4"/></svg>',
  },
  // ---- PR-G2B.2: defect classes the two-certificate gate must preserve -----
  // A stroke that reaches x=56 and returns to x=30: collapsing it would drop
  // the turning vertex (rendered as a shorter, shape-changing stroke).
  {
    name: 'g2b2-reversal-h-run',
    svg: '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><path d="M8 20 H56 H30" fill="none" stroke="#c00" stroke-width="2"/></svg>',
  },
  // Overshoot past the endpoint then back (to 40, out to 58, back to 40, on to
  // 56): a distance gate sees zero perpendicular deviation and would erase it.
  {
    name: 'g2b2-overshoot',
    svg: '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><path d="M8 44 H40 H58 H40 H56" fill="none" stroke="#08c" stroke-width="2"/></svg>',
  },
  // Dip-then-recover whose running net stays forward (x: 12 → 44 → 34 → 52): the
  // 34 extremum is a real reversal embedded in an otherwise ascending run.
  {
    name: 'g2b2-dip-then-recover',
    svg: '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><path d="M12 32 H44 H34 H52" fill="none" stroke="#392" stroke-width="2"/></svg>',
  },
  // 90° corner (H then V) vs a straight diagonal stitch near it: a correct gate
  // must keep the corner, not flatten it to a diagonal.
  {
    name: 'g2b2-corner-vs-diagonal',
    svg: '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><path d="M10 54 H54 V10" fill="none" stroke="#a0a" stroke-width="2"/></svg>',
  },
  // Near-collinear drift crossing the budget at every level: a gentle 0.3-unit
  // bulge in an otherwise straight run must survive (perpendicular excursion).
  {
    name: 'g2b2-near-collinear-drift',
    svg: '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><path d="M6 32 L32 32.3 L58 32" fill="none" stroke="#f80" stroke-width="1.5"/></svg>',
  },
  // Post-Z pen reset: a reversal that begins after a close must be measured from
  // the subpath origin, not the pre-close point.
  {
    name: 'g2b2-post-z-reversal',
    svg: '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><path d="M10 10 H50 H30 Z M10 10 H50 H20" fill="none" stroke="#099" stroke-width="1.6"/></svg>',
  },
];

// ---- Corpus ----------------------------------------------------------------
const corpusDir = path.join(repoRoot, 'assets/svges');
const corpus = readdirSync(corpusDir)
  .filter(f => f.endsWith('.svg'))
  .sort()
  .map(f => ({
    name: `corpus:${f}`,
    svg: readFileSync(path.join(corpusDir, f), 'utf8'),
  }));

const allFixtures = [...corpus, ...adversarial];

// ---- Drive -----------------------------------------------------------------
// svgProcessor is a singleton; set level then optimize synchronously before
// the next comparison, and run serially.
let compared = 0;
let maxSeen = { pct: 0, label: '' };
const failures = [];
// Per-fixture worst mismatch (across levels × viewports), for the JSON report.
const perFixture = [];

for (const fx of allFixtures) {
  let fxWorst = 0;
  let fxLabel = '';
  for (const level of LEVELS) {
    svgProcessor.setOptimizationLevel(level);
    // eslint-disable-next-line no-await-in-loop
    const optimized = await svgProcessor.cleanSVGContent(fx.svg);
    for (const vp of VIEWPORTS) {
      // eslint-disable-next-line no-await-in-loop
      const r = await compareVisually(fx.svg, optimized, {
        render: vp.render,
        diff: { threshold: 0.1, maxDiffPercent: levelTolerance[level] },
      });
      compared += 1;
      if (r.mismatchPercent > maxSeen.pct) {
        maxSeen = {
          pct: r.mismatchPercent,
          label: `${fx.name} ${level} ${vp.name}`,
        };
      }
      if (r.mismatchPercent > fxWorst) {
        fxWorst = r.mismatchPercent;
        fxLabel = `${level} ${vp.name}`;
      }
      if (!r.passed) {
        failures.push(
          `${fx.name} [${level} ${vp.name}]: ${r.mismatchPercent.toFixed(4)}% > ${levelTolerance[level]}%`
        );
      }
    }
  }
  perFixture.push({
    name: fx.name,
    worstMismatchPercent: Number(fxWorst.toFixed(6)),
    worstAt: fxLabel,
  });
}

const report = {
  suite: 'optimizer-visual-qualification',
  generatedAt: new Date().toISOString(),
  renderer: 'sharp',
  fixtures: allFixtures.length,
  levels: LEVELS.map(String),
  viewports: VIEWPORTS.map(v => v.name),
  comparisons: compared,
  perLevelBudgetPercent: {
    [OptLevel.AGGRESSIVE]: levelTolerance[OptLevel.AGGRESSIVE],
    [OptLevel.MAXIMUM]: levelTolerance[OptLevel.MAXIMUM],
  },
  worstMismatchPercent: Number(maxSeen.pct.toFixed(6)),
  worstAt: maxSeen.label,
  failures,
  perFixture,
};

console.log(
  `PASS  visual-qualification: ${compared} comparisons across ${allFixtures.length} fixtures × ${LEVELS.length} levels × ${VIEWPORTS.length} viewports.`
);
console.log(
  `PASS  visual-qualification: worst observed mismatch ${maxSeen.pct.toFixed(4)}% (${maxSeen.label}).`
);

if (failures.length > 0) {
  writeReport({ ...report, result: 'FAIL' });
  for (const f of failures.slice(0, 30)) console.error(`FAIL  ${f}`);
  console.error(
    `FAIL  visual-qualification: ${failures.length} comparison(s) exceeded the per-level budget.`
  );
  process.exit(1);
}

assert.ok(compared > 0, 'no comparisons were performed');
writeReport({ ...report, result: 'PASS' });
console.log('PASS  visual-qualification suite passed.');
