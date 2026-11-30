import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractComponentSvg } from '../../dist/validation/svg-component-extraction.js';

// Guards against reintroducing a vulnerable @angular/compiler. Versions
// <=19.2.25 are flagged (high) by multiple XSS advisories. The tool only uses
// @angular/compiler at runtime via a dynamic `parseTemplate` import in
// src/validation/svg-component-extraction.ts, so pinning a patched major and
// exercising the real extraction path is sufficient coverage.
const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..'
);
const pkg = JSON.parse(
  await fs.readFile(path.join(repositoryRoot, 'package.json'), 'utf8')
);
const compilerSpec =
  pkg.optionalDependencies?.['@angular/compiler'] ??
  pkg.devDependencies?.['@angular/compiler'];
assert.equal(
  typeof compilerSpec,
  'string',
  '@angular/compiler must be declared (optionalDependencies)'
);

// Must be an exact pin (the repo pins these deliberately) at a patched major.
assert.match(compilerSpec, /^\d+\.\d+\.\d+$/u, '@angular/compiler should be exactly pinned');
const [major, minor, patch] = compilerSpec.split('.').map(Number);
const vulnerable = major < 19 || (major === 19 && (minor < 2 || (minor === 2 && patch <= 25)));
assert.equal(
  vulnerable,
  false,
  `@angular/compiler ${compilerSpec} is within the vulnerable range (<=19.2.25)`
);
// @angular/core must stay in lockstep with the compiler (paired runtime).
assert.equal(
  pkg.devDependencies['@angular/core'],
  compilerSpec,
  '@angular/core must match @angular/compiler version'
);

// The installed compiler must resolve to the pinned major and its
// `parseTemplate` must still expose the API the extraction relies on.
const installed = JSON.parse(
  await fs.readFile(
    path.join(repositoryRoot, 'node_modules/@angular/compiler/package.json'),
    'utf8'
  )
);
assert.equal(installed.version, compilerSpec);

const compiler = await import('@angular/compiler');
assert.equal(typeof compiler.parseTemplate, 'function', 'parseTemplate must be a function');
const parsed = compiler.parseTemplate(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><path d="M0 0L10 10"/></svg>',
  'template.html',
  { preserveWhitespaces: true }
);
assert.equal(parsed.errors, null);
assert.ok(Array.isArray(parsed.nodes), 'parseTemplate must return a nodes array');
for (const node of parsed.nodes) {
  assert.equal(typeof node?.name, 'string');
  assert.ok(node?.sourceSpan?.start && node?.sourceSpan?.end, 'sourceSpan offsets required');
}

// End-to-end: the real extraction path must pull the SVG out of a component
// whose template is parsed by whatever compiler version is installed.
const component = `import { Component } from '@angular/core';
@Component({
  selector: 'app-icon',
  standalone: true,
  template: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><path d="M0 0L10 10"/></svg>'
})
export class IconComponent {}
`;
const result = await extractComponentSvg(component, 'angular', true, {
  pipeline: 'legacy',
});
assert.equal(result.kind, 'svg', `expected svg extraction, got ${JSON.stringify(result)}`);
assert.match(result.svg, /<svg[^>]*viewBox="0 0 10 10"/u);
assert.match(result.svg, /<path d="M0 0L10 10"\/>/u);

console.log('Angular compiler security contract passed.');
