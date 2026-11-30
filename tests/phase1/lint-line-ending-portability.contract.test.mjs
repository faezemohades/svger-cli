import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..'
);

// Line-ending portability contract.
//
// Platform-independent formatting/lint (the Windows "Current-smoke" failure):
// the Windows runner checks out with core.autocrlf=true (CRLF), but Prettier is
// configured with endOfLine: "lf" and eslint-plugin-prettier is an error, so a
// CRLF checkout produced tens of thousands of false lint errors. Source
// extensions must therefore normalize to LF on checkout.
//
// Byte-preservation correctness (the sealed-baseline contract): the immutable
// baseline verifier hashes the raw on-disk bytes with SHA-256, so baseline files
// must NEVER be normalized. Because Git applies the LAST matching .gitattributes
// rule, the `baselines/** -text -eol` override must come after the
// extension-level `text eol=lf` rules or the sealed *.svg/*.json/*.tsx files
// would silently inherit normalisation.

function git(args, cwd) {
  // Capture stderr so Git's advisory "LF will be replaced by CRLF" warnings
  // under core.autocrlf=true do not clutter CI logs; real failures still throw
  // (execFileSync raises on non-zero exit) and include stderr in the error.
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    if (error && typeof error.stderr === 'string') {
      error.message = `${error.message}\n${error.stderr}`;
    }
    throw error;
  }
}

// Parse `git check-attr -z` output ([path, attr, value] triplets, NUL-separated)
// into a Map<path, { [attr]: value }>.
function parseCheckAttr(buffer) {
  const tokens = buffer.split('\0');
  const result = new Map();
  for (let index = 0; index + 2 < tokens.length; index += 3) {
    const [filePath, attr, value] = [
      tokens[index],
      tokens[index + 1],
      tokens[index + 2],
    ];
    const entry = result.get(filePath) ?? {};
    entry[attr] = value;
    result.set(filePath, entry);
  }
  return result;
}

function checkAttr(rootDir, filePaths, attrs) {
  const buffer = execFileSync(
    'git',
    ['check-attr', '-z', ...attrs, '--', ...filePaths],
    { cwd: rootDir, encoding: 'utf8' }
  );
  return parseCheckAttr(buffer);
}

// --- 1. Prettier still enforces LF (formatting contract) -------------------
const prettierrc = JSON.parse(
  await fs.readFile(path.join(repositoryRoot, '.prettierrc'), 'utf8')
);
assert.equal(
  prettierrc.endOfLine,
  'lf',
  'Prettier must enforce endOfLine "lf"; the lint budget depends on it'
);

// --- 2. Source extensions normalize to LF on checkout ----------------------
// Assert against EFFECTIVE attributes (git check-attr), not the raw file, so a
// later override (e.g. a misplaced baselines rule) cannot silently disable it.
const representativeSource = ['src/index.ts', 'docs/README.md', 'package.json'];
const sourceAttrs = checkAttr(repositoryRoot, representativeSource, [
  'text',
  'eol',
]);
for (const filePath of representativeSource) {
  const entry = sourceAttrs.get(filePath);
  assert.ok(entry, `git check-attr returned nothing for ${filePath}`);
  assert.equal(
    entry.text,
    'set',
    `${filePath} must resolve to text:set (source normalisation)`
  );
  assert.equal(
    entry.eol,
    'lf',
    `${filePath} must resolve to eol:lf (source normalisation)`
  );
}

// Also assert every linted extension has an explicit `gitattributes` rule, so
// this contract fails loudly if an extension is dropped from the file entirely.
const gitattributesRules = (
  await fs.readFile(path.join(repositoryRoot, '.gitattributes'), 'utf8')
)
  .split(/\r?\n/u)
  .map(line => line.trim())
  .filter(line => line.length > 0 && !line.startsWith('#'))
  .map(line => {
    const [glob, ...attrs] = line.split(/\s+/u);
    return { glob, attrs: new Set(attrs) };
  });
const rulesByGlob = new Map(
  gitattributesRules.map(rule => [rule.glob, rule.attrs])
);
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

// --- 3. Sealed baselines keep raw bytes (no normalisation) -----------------
// The extension rules (`*.svg`, `*.json`, `*.tsx`, ...) all match baseline
// files, so the `baselines/**` override must win. Verify the EFFECTIVE outcome
// for representative sealed files of each normalised extension.
const representativeBaselines = [
  'baselines/v4.0.x/fixtures/basic.svg',
  'baselines/v4.0.x/baseline.lock.json',
  'baselines/v4.0.x/outputs/legacy-builder/Basic.tsx',
  'baselines/v4.0.x/outputs/svg-service/index.ts',
];
for (const filePath of representativeBaselines) {
  // Skip gracefully only if the archive layout differs; the default repository
  // must contain these sealed files.
  await fs.access(path.join(repositoryRoot, filePath));
}
const baselineAttrs = checkAttr(repositoryRoot, representativeBaselines, [
  'text',
  'eol',
]);
for (const filePath of representativeBaselines) {
  const entry = baselineAttrs.get(filePath);
  assert.ok(entry, `git check-attr returned nothing for ${filePath}`);
  assert.equal(
    entry.text,
    'unset',
    `${filePath} must resolve to text:unset so sealed bytes are never normalised`
  );
  assert.equal(
    entry.eol,
    'unset',
    `${filePath} must resolve to eol:unset so sealed bytes are never normalised`
  );
}

// The override must be the LAST matching rule for baselines/**, otherwise the
// preceding `*.svg`/`*.json`/`*.tsx` text rules win. Assert ordering explicitly.
const baselineRuleIndex = gitattributesRules.findIndex(
  rule => rule.glob === 'baselines/**'
);
assert.ok(
  baselineRuleIndex >= 0,
  '.gitattributes must keep a baselines/** rule'
);
assert.equal(
  baselineRuleIndex,
  gitattributesRules.length - 1,
  '.gitattributes baselines/** override must be the LAST rule (Git uses last-match-wins)'
);
const baselineAttrsSet = gitattributesRules[baselineRuleIndex].attrs;
assert.ok(
  baselineAttrsSet.has('-text'),
  'baselines/** must set -text (disable EOL conversion)'
);
assert.ok(
  baselineAttrsSet.has('-eol'),
  'baselines/** must set -eol (clear inherited eol)'
);

// --- 4. Behavioral proof: renormalize preserves baseline bytes + blob SHA --
// Build a throwaway repo with an identical .gitattributes and a CRLF "sealed"
// baseline file. Then run `git add --renormalize` (what a checkout/commit round
// trip performs) and confirm the working-tree bytes and blob SHA are unchanged.
// This is the actual byte-preservation guarantee, proven end to end.
const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'svger-baseline-eol-'));
try {
  git(['init', '--quiet'], tmpRoot);
  git(['config', 'user.email', 'contract@example.test'], tmpRoot);
  git(['config', 'user.name', 'contract'], tmpRoot);
  // Simulate the worst case: autocrlf would normalise any text file.
  git(['config', 'core.autocrlf', 'true'], tmpRoot);

  const sealedRelative = 'baselines/v1/fixtures/sample.svg';
  const sealedAbsolute = path.join(tmpRoot, sealedRelative);
  await fs.mkdir(path.dirname(sealedAbsolute), { recursive: true });
  // Deliberate CRLF bytes that MUST survive untouched.
  const sealedBytes = Buffer.from(
    '<svg>\r\n  <path d="M0 0h1v1z"/>\r\n</svg>\r\n',
    'utf8'
  );
  await fs.writeFile(sealedAbsolute, sealedBytes);

  // Copy the repository's real .gitattributes so the test exercises the same
  // ordering contract under test.
  await fs.copyFile(
    path.join(repositoryRoot, '.gitattributes'),
    path.join(tmpRoot, '.gitattributes')
  );

  const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');

  git(['add', '--force', '.gitattributes'], tmpRoot);
  git(['add', '--force', sealedRelative], tmpRoot);
  const initialBlob = git(['rev-parse', `:${sealedRelative}`], tmpRoot).trim();
  const committedBlobBytes = execFileSync(
    'git',
    ['cat-file', 'blob', initialBlob],
    { cwd: tmpRoot }
  );

  // What a fresh checkout with autocrlf/renormalize would do.
  git(['add', '--renormalize', '.'], tmpRoot);
  const renormalizedBlob = git(
    ['rev-parse', `:${sealedRelative}`],
    tmpRoot
  ).trim();
  const workingTreeBytes = await fs.readFile(sealedAbsolute);

  assert.equal(
    renormalizedBlob,
    initialBlob,
    'git add --renormalize must not change the sealed baseline blob SHA'
  );
  assert.equal(
    sha256(workingTreeBytes),
    sha256(sealedBytes),
    'sealed baseline working-tree bytes must be preserved exactly (no CRLF->LF)'
  );
  assert.equal(
    sha256(committedBlobBytes),
    sha256(sealedBytes),
    'the committed blob must hold the exact sealed bytes'
  );
  // Belt-and-suspenders: the raw bytes really are CRLF (positive control), so
  // a broken override (that normalised to LF) would fail the checks above.
  assert.ok(
    workingTreeBytes.includes(Buffer.from('\r\n', 'utf8')),
    'fixture must still contain CRLF to prove normalisation did NOT occur'
  );
} finally {
  await fs.rm(tmpRoot, { recursive: true, force: true });
}

console.log('Lint line-ending portability contract passed.');
