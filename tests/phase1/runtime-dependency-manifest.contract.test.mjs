import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Guards the packaged-runtime dependency contract.
//
// `dist/validation/svg-component-extraction.js` statically imports
// `@babel/parser`, so it is on the ordinary module-load path of every shipped
// entry point (index.js -> application service -> semantic validation ->
// extraction). If it is only a devDependency, a consumer installing the packed
// tarball gets `ERR_MODULE_NOT_FOUND: Cannot find package '@babel/parser'` on
// the very first `svger-cli --version`. It MUST be a runtime dependency.
//
// The framework parsers (@vue/compiler-sfc, svelte, @angular/compiler) are
// dynamic, per-framework imports used only by `--validate`. They are kept as
// devDependencies so the repo build/type-check can resolve their type
// declarations on every supported Node version (@angular/compiler@21 requires
// Node >=20, so as a runtime/optional dependency it would be skipped on the
// Node 18 job and break `tsc`). At runtime they are not hard dependencies: the
// guarded dynamic import fails closed for `--validate` when one is missing, and
// consumers install the parser they need per docs/OPTIONAL-DEPENDENCIES.md.

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..'
);
const pkg = JSON.parse(
  await fs.readFile(path.join(repositoryRoot, 'package.json'), 'utf8')
);
const dependencies = pkg.dependencies ?? {};
const devDependencies = pkg.devDependencies ?? {};
const optionalDependencies = pkg.optionalDependencies ?? {};

// 1. @babel/parser is a static runtime import -> must be a runtime dependency.
assert.ok(
  '@babel/parser' in dependencies,
  '@babel/parser must be a runtime dependency (it is statically imported by dist/validation/svg-component-extraction.js)'
);
assert.ok(
  !('@babel/parser' in devDependencies),
  '@babel/parser must not also be a devDependency'
);

// 2. Framework parsers are dynamic; declared for build/type-check but never as
//    hard or optional runtime dependencies of the published package.
for (const name of ['@vue/compiler-sfc', 'svelte', '@angular/compiler']) {
  assert.ok(
    name in devDependencies,
    `${name} must be a devDependency (needed for build/type-check of the dynamic import)`
  );
  assert.ok(
    !(name in dependencies),
    `${name} must not be a hard runtime dependency (it is only needed for --validate)`
  );
  assert.ok(
    !(name in optionalDependencies),
    `${name} must not be an optionalDependency (its engine range can exclude supported Node versions)`
  );
}

// 3. No package may be declared in more than one dependency bucket (npm would
//    reject or silently pick one, and the manifest would be ambiguous).
const allNames = [
  ...Object.keys(dependencies),
  ...Object.keys(devDependencies),
  ...Object.keys(optionalDependencies),
];
const seen = new Set();
for (const name of allNames) {
  assert.ok(!seen.has(name), `${name} is declared in more than one bucket`);
  seen.add(name);
}

// 4. The rasterizer stays optional (not a hard runtime dependency).
for (const name of ['pixelmatch', 'pngjs']) {
  assert.ok(
    name in optionalDependencies,
    `${name} must remain an optionalDependency`
  );
  assert.ok(
    !(name in dependencies),
    `${name} must not be a hard runtime dependency`
  );
}

console.log('Runtime dependency manifest contract passed.');
