/**
 * G1-REVIEW-04 Evidence 4: existing framework generation and the default
 * (no `--validate`) build path must remain compatible.
 *
 * Two guarantees:
 *  1. A no-flag build over all frameworks produces component artifacts and does
 *     NOT emit any validation diagnostics.
 *  2. The default generation output for every framework/language is identical
 *     to the pre-G1-REVIEW-04 baseline. The golden fixture in
 *     `__fixtures__/g1-generation` was captured from the accepted revision
 *     `d7ff221` and matches the corrective build byte-for-byte.
 *     (Stored under `tests/__fixtures__` so Jest's `__tests__` glob does not
 *     treat generated artifacts as test files.)
 *
 * These assertions fail if the structural-extraction change starts affecting
 * the default generation path.
 */
import { describe, it, expect, afterEach } from '@jest/globals';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';

import { createSVGCompiler } from '../compiler/create-svg-compiler.js';

const SVGS: Record<string, string> = {
  Circle:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" fill="#3b82f6"/></svg>',
  Fallback:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor"><path d="M0 0h24v24H0z"/></svg>',
};

const FRAMEWORKS = [
  'react',
  'react-native',
  'vue',
  'svelte',
  'angular',
  'solid',
  'preact',
  'lit',
  'vanilla',
] as const;

const dirs: string[] = [];

async function buildFixture(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'svger-compat-'));
  dirs.push(dir);
  const src = path.join(dir, 'src');
  await fs.mkdir(src);
  for (const [name, svg] of Object.entries(SVGS)) {
    await fs.writeFile(path.join(src, `${name}.svg`), svg, 'utf8');
  }
  return dir;
}

afterEach(async () => {
  while (dirs.length > 0) {
    await fs.rm(dirs.pop() as string, { recursive: true, force: true });
  }
});

describe('G1-REVIEW-04 Evidence 4: no-flag generation stays compatible', () => {
  it('builds every framework without emitting validation diagnostics', async () => {
    const dir = await buildFixture();
    for (const framework of FRAMEWORKS) {
      for (const typescript of [false, true]) {
        if (framework === 'angular' && !typescript) continue;
        const compiler = await createSVGCompiler({ cwd: dir });
        const report = await compiler.build({
          src: 'src',
          out: path.join('out', `${framework}-${typescript}`),
          framework,
          typescript,
        });
        const label = `${framework}/${typescript}`;
        expect(report.exitCode).toBe(0);
        const codes = report.diagnostics
          .map(item => item.code)
          .filter(code => code.startsWith('E_VALIDATION'));
        expect({ label, codes }).toEqual({ label, codes: [] });
      }
    }
  });

  it('matches the pre-change golden output for representative artifacts', async () => {
    const dir = await buildFixture();
    const goldenDir = path.join(
      __dirname,
      '..',
      '..',
      'tests',
      '__fixtures__',
      'g1-generation'
    );
    // Fail loudly if the baseline is missing rather than silently skipping: this
    // evidence must run in CI.
    await fs.access(goldenDir);
    let compared = 0;
    for (const framework of FRAMEWORKS) {
      for (const typescript of [false, true]) {
        if (framework === 'angular' && !typescript) continue;
        const out = path.join(dir, 'out', `${framework}-${typescript}`);
        const compiler = await createSVGCompiler({ cwd: dir });
        await compiler.build({ src: 'src', out, framework, typescript });
        const goldenOut = path.join(goldenDir, `${framework}-${typescript}`);
        for (const name of await fs.readdir(goldenOut)) {
          const expected = await fs.readFile(
            path.join(goldenOut, name),
            'utf8'
          );
          const actual = await fs.readFile(path.join(out, name), 'utf8');
          // Compare modulo line endings. The golden fixture is stored as LF,
          // but a Windows checkout (core.autocrlf) can materialize checked-in
          // fixtures as CRLF, and git may not cover every generated extension
          // (e.g. .vue/.svelte). Normalizing to LF keeps the golden comparison
          // identical across platforms while still catching any real content
          // change in the default generation path.
          const normalizeEol = (text: string): string =>
            text.replace(/\r\n?/gu, '\n');
          expect({
            file: `${framework}-${typescript}/${name}`,
            actual: normalizeEol(actual),
          }).toEqual({
            file: `${framework}-${typescript}/${name}`,
            actual: normalizeEol(expected),
          });
          compared += 1;
        }
      }
    }
    // Guard against a wrong path silently comparing zero files.
    expect(compared).toBeGreaterThan(0);
  });
});
