import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..'
);

// Regression guard for the Windows "Current-smoke" failure where the lint
// budget reported tens of thousands of false errors. The Windows runner checks
// out with core.autocrlf=true (CRLF), but Prettier is configured with
// endOfLine: "lf" and eslint-plugin-prettier is an error, so every CRLF line
// produced a prettier/prettier error. Two invariants keep lint identical across
// platforms:
//   1. .prettierrc forces endOfLine "lf" (the formatting contract), and
//   2. .gitattributes normalizes the linted source extensions to LF on checkout
//      so a Windows checkout can never introduce CRLF.
const prettierrcRaw = await fs.readFile(
  path.join(repositoryRoot, '.prettierrc'),
  'utf8'
);
const prettierrc = JSON.parse(prettierrcRaw);
assert.equal(
  prettierrc.endOfLine,
  'lf',
  'Prettier must enforce endOfLine "lf"; the lint budget depends on it'
);

const gitattributes = (
  await fs.readFile(path.join(repositoryRoot, '.gitattributes'), 'utf8')
)
  .split(/\r?\n/u)
  .map(line => line.trim())
  .filter(line => line.length > 0 && !line.startsWith('#'));

// Build an extension -> attribute map so we can assert each linted extension
// resolves to `text eol=lf`.
const rulesByGlob = new Map();
for (const line of gitattributes) {
  const [glob, ...attrs] = line.split(/\s+/u);
  rulesByGlob.set(glob, new Set(attrs));
}

for (const extension of ['ts', 'tsx', 'js', 'cjs', 'mjs', 'vue', 'svelte']) {
  const attrs = rulesByGlob.get(`*.${extension}`);
  assert.ok(
    attrs,
    `.gitattributes must declare an LF rule for *.${extension} (checked out by ESLint/Prettier)`
  );
  assert.ok(attrs.has('text'), `*.${extension} rule must set 'text'`);
  assert.ok(
    attrs.has('eol=lf'),
    `*.${extension} rule must set 'eol=lf' so Windows checkout stays LF`
  );
}

console.log('Lint line-ending portability contract passed.');
