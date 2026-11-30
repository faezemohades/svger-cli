/**
 * ED-SVGER-2026-02 Phase C: `generate --index-path`.
 *
 * Verifies that the single-file `generate` command can safely create and merge
 * a barrel index without clobbering unrelated exports, that relative module
 * specifiers are correct (including nested barrels), that it is idempotent, and
 * that it refuses paths escaping the output root. Backward compatibility (no
 * flag => no index file) is asserted explicitly.
 */
import { describe, it, expect, afterEach } from '@jest/globals';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';

import { svgService } from '../services/svg-service.js';
import { planBarrelUpdate } from '../application/index-barrel.js';

const HOME_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M2 2h20v20z"/></svg>';
const CHEVRON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M0 0h1v1z"/></svg>';

const workRoots: string[] = [];

async function setup() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'svger-index-path-'));
  workRoots.push(root);
  const src = path.join(root, 'src');
  await fs.mkdir(src, { recursive: true });
  await fs.writeFile(path.join(src, 'home.svg'), HOME_SVG);
  await fs.writeFile(path.join(src, 'chevron.svg'), CHEVRON_SVG);
  return { root, src, out: path.join(root, 'out') };
}

afterEach(async () => {
  await Promise.all(
    workRoots
      .splice(0)
      .map(root =>
        fs.rm(root, { recursive: true, force: true }).catch(() => undefined)
      )
  );
});

describe('generate --index-path', () => {
  it('writes no index file when the flag is absent (backward compatible)', async () => {
    const { src, out } = await setup();
    await svgService.generateSingle({
      svgFile: path.join(src, 'home.svg'),
      outDir: out,
      framework: 'react',
      typescript: true,
    });
    const names = await fs.readdir(out);
    expect(names).toContain('Home.tsx');
    expect(names.some(name => name.startsWith('index.'))).toBe(false);
  });

  it('creates an index with a correct relative default specifier', async () => {
    const { src, out } = await setup();
    await svgService.generateSingle({
      svgFile: path.join(src, 'home.svg'),
      outDir: out,
      indexPath: path.join(out, 'index.ts'),
      framework: 'react',
      typescript: true,
    });
    const index = await fs.readFile(path.join(out, 'index.ts'), 'utf8');
    expect(index).toMatch(/export \{ default as Home \} from '\.\/Home';/);
  });

  it('merges additional components without clobbering existing exports', async () => {
    const { src, out } = await setup();
    const indexPath = path.join(out, 'index.ts');
    await svgService.generateSingle({
      svgFile: path.join(src, 'home.svg'),
      outDir: out,
      indexPath,
      framework: 'react',
      typescript: true,
    });
    await svgService.generateSingle({
      svgFile: path.join(src, 'chevron.svg'),
      outDir: out,
      indexPath,
      framework: 'react',
      typescript: true,
    });
    const index = await fs.readFile(indexPath, 'utf8');
    expect(index).toMatch(/default as Home \} from '\.\/Home';/);
    expect(index).toMatch(/default as Chevron \} from '\.\/Chevron';/);
  });

  it('is idempotent on re-generation of the same component', async () => {
    const { src, out } = await setup();
    const indexPath = path.join(out, 'index.ts');
    const options = {
      svgFile: path.join(src, 'chevron.svg'),
      outDir: out,
      indexPath,
      framework: 'react' as const,
      typescript: true,
    };
    await svgService.generateSingle(options);
    await svgService.generateSingle(options);
    const index = await fs.readFile(indexPath, 'utf8');
    const matches = index.match(/default as Chevron \}/g) ?? [];
    expect(matches.length).toBe(1);
  });

  it('preserves unrelated export entries in an existing barrel', async () => {
    const { src, out } = await setup();
    await fs.mkdir(out, { recursive: true });
    const indexPath = path.join(out, 'index.ts');
    await fs.writeFile(indexPath, "export { Logo } from './brand/Logo';\n");
    await svgService.generateSingle({
      svgFile: path.join(src, 'home.svg'),
      outDir: out,
      indexPath,
      framework: 'react',
      typescript: true,
    });
    const index = await fs.readFile(indexPath, 'utf8');
    expect(index).toMatch(/export \{ Logo \} from '\.\/brand\/Logo';/);
    expect(index).toMatch(/default as Home \} from '\.\/Home';/);
  });

  it('drops preserved exports that escape the output boundary', async () => {
    const { src, out } = await setup();
    await fs.mkdir(out, { recursive: true });
    const indexPath = path.join(out, 'index.ts');
    await fs.writeFile(indexPath, "export { Evil } from '../../etc/passwd';\n");
    await svgService.generateSingle({
      svgFile: path.join(src, 'home.svg'),
      outDir: out,
      indexPath,
      framework: 'react',
      typescript: true,
    });
    const index = await fs.readFile(indexPath, 'utf8');
    expect(index).not.toMatch(/etc\/passwd/);
    expect(index).toMatch(/default as Home \}/);
  });

  it('uses the framework extension contract (Vue keeps .vue)', async () => {
    const { src, out } = await setup();
    const indexPath = path.join(out, 'index.ts');
    await svgService.generateSingle({
      svgFile: path.join(src, 'home.svg'),
      outDir: out,
      indexPath,
      framework: 'vue',
      typescript: true,
    });
    const index = await fs.readFile(indexPath, 'utf8');
    expect(index).toMatch(/export \{ default as Home \} from '\.\/Home\.vue';/);
  });

  it('produces correct specifiers for a nested barrel directory', async () => {
    const { src, out } = await setup();
    const nested = path.join(out, 'sub');
    await fs.mkdir(nested, { recursive: true });
    await svgService.generateSingle({
      svgFile: path.join(src, 'home.svg'),
      outDir: out,
      indexPath: path.join(nested, 'index.ts'),
      framework: 'react',
      typescript: true,
    });
    const index = await fs.readFile(path.join(nested, 'index.ts'), 'utf8');
    expect(index).toMatch(/export \{ default as Home \} from '\.\.\/Home';/);
  });

  it('rejects an index path outside the output directory', async () => {
    const { src, out, root } = await setup();
    await expect(
      svgService.generateSingle({
        svgFile: path.join(src, 'home.svg'),
        outDir: out,
        indexPath: path.join(root, 'escape.ts'),
        framework: 'react',
        typescript: true,
      })
    ).rejects.toMatchObject({ code: 'E_OUTPUT_PATH_ESCAPE' });
    // The escaping file must not be created.
    await expect(fs.stat(path.join(root, 'escape.ts'))).rejects.toBeTruthy();
  });

  it('leaves no component behind when the index path is invalid', async () => {
    const { src, out, root } = await setup();
    await expect(
      svgService.generateSingle({
        svgFile: path.join(src, 'home.svg'),
        outDir: out,
        indexPath: path.join(root, 'outside.ts'),
        framework: 'react',
        typescript: true,
      })
    ).rejects.toMatchObject({ code: 'E_OUTPUT_PATH_ESCAPE' });
    // Validation happens BEFORE publishing: the component must not exist.
    const exists = await fs
      .stat(path.join(out, 'Home.tsx'))
      .then(() => true)
      .catch(() => false);
    expect(exists).toBe(false);
  });

  it('preserves comments, imports, local declarations, and multiline exports', async () => {
    const { src, out } = await setup();
    await fs.mkdir(out, { recursive: true });
    const indexPath = path.join(out, 'index.ts');
    const handwritten = [
      '// Hand-authored barrel - do not regenerate blindly',
      "import { registry } from './registry';",
      'const DEFAULT_ICON = Home;',
      'export {',
      '  registry,',
      '  DEFAULT_ICON,',
      "} from './internal';",
      '',
      '// Manual re-export kept for backwards compatibility',
      "export { Logo } from './brand/Logo';",
      '',
    ].join('\n');
    await fs.writeFile(indexPath, handwritten);

    await svgService.generateSingle({
      svgFile: path.join(src, 'home.svg'),
      outDir: out,
      indexPath,
      framework: 'react',
      typescript: true,
    });

    const index = await fs.readFile(indexPath, 'utf8');
    // Everything hand-authored survives byte-for-byte.
    expect(index).toContain(
      '// Hand-authored barrel - do not regenerate blindly'
    );
    expect(index).toContain("import { registry } from './registry';");
    expect(index).toContain('const DEFAULT_ICON = Home;');
    expect(index).toContain(
      "export {\n  registry,\n  DEFAULT_ICON,\n} from './internal';"
    );
    expect(index).toContain(
      '// Manual re-export kept for backwards compatibility'
    );
    expect(index).toContain("export { Logo } from './brand/Logo';");
    // And the generated export is added exactly once.
    expect(index).toMatch(/export \{ default as Home \} from '\.\/Home';/);
    expect(index.match(/default as Home \}/g)?.length).toBe(1);
  });

  it('is idempotent even with hand-authored content present', async () => {
    const { src, out } = await setup();
    await fs.mkdir(out, { recursive: true });
    const indexPath = path.join(out, 'index.ts');
    await fs.writeFile(
      indexPath,
      "// keep me\nimport Foo from './Foo';\nexport { Logo } from './brand/Logo';\n"
    );
    const options = {
      svgFile: path.join(src, 'home.svg'),
      outDir: out,
      indexPath,
      framework: 'react' as const,
      typescript: true,
    };
    await svgService.generateSingle(options);
    const first = await fs.readFile(indexPath, 'utf8');
    await svgService.generateSingle(options);
    const second = await fs.readFile(indexPath, 'utf8');
    expect(second).toBe(first);
    expect(second.match(/default as Home \}/g)?.length).toBe(1);
  });

  it('fails without modifying an unparseable index and writes no component', async () => {
    const { src, out } = await setup();
    await fs.mkdir(out, { recursive: true });
    const indexPath = path.join(out, 'index.ts');
    const original = 'export { this is not valid !!!\n';
    await fs.writeFile(indexPath, original);

    await expect(
      svgService.generateSingle({
        svgFile: path.join(src, 'home.svg'),
        outDir: out,
        indexPath,
        framework: 'react',
        typescript: true,
      })
    ).rejects.toMatchObject({ code: 'E_INDEX_UNPARSEABLE' });

    // The unparseable index is left byte-for-byte unchanged.
    expect(await fs.readFile(indexPath, 'utf8')).toBe(original);
    // The component is not published because the whole transaction aborted.
    const exists = await fs
      .stat(path.join(out, 'Home.tsx'))
      .then(() => true)
      .catch(() => false);
    expect(exists).toBe(false);
  });

  it('rolls back both files when the combined commit fails', async () => {
    const { src, out } = await setup();
    await fs.mkdir(out, { recursive: true });
    const indexPath = path.join(out, 'index.ts');

    // Publish a known-good component + index first.
    await svgService.generateSingle({
      svgFile: path.join(src, 'home.svg'),
      outDir: out,
      indexPath,
      framework: 'react',
      typescript: true,
    });
    const componentBefore = await fs.readFile(
      path.join(out, 'Home.tsx'),
      'utf8'
    );
    const indexBefore = await fs.readFile(indexPath, 'utf8');

    // Exercise the SAME atomic transaction the service uses (component + index
    // together) with a failing pre-commit validator, proving that a failure
    // publishes neither file and preserves prior content.
    const { commitOutputTransaction } = await import(
      '../application/output-transaction.js'
    );
    await expect(
      commitOutputTransaction(
        out,
        [
          { outputFileName: 'Home.tsx', content: 'BROKEN' },
          { outputFileName: 'index.ts', content: '// partial' },
        ],
        {
          preCommitValidate: () => {
            throw Object.assign(new Error('boom'), {
              code: 'E_VISUAL_REGRESSION',
            });
          },
        }
      )
    ).rejects.toMatchObject({ code: 'E_VISUAL_REGRESSION' });

    // Both files remain exactly as they were before the failed transaction.
    expect(await fs.readFile(path.join(out, 'Home.tsx'), 'utf8')).toBe(
      componentBefore
    );
    expect(await fs.readFile(indexPath, 'utf8')).toBe(indexBefore);
  });

  it('emits JS specifiers when typescript is false', async () => {
    const { src, out } = await setup();
    const indexPath = path.join(out, 'index.js');
    await svgService.generateSingle({
      svgFile: path.join(src, 'home.svg'),
      outDir: out,
      indexPath,
      framework: 'react',
      typescript: false,
    });
    const index = await fs.readFile(indexPath, 'utf8');
    // React drops the extension from the module specifier (JSX component).
    expect(index).toMatch(/export \{ default as Home \} from '\.\/Home';/);
    // The generated component is JSX, not TSX.
    expect(
      await fs
        .stat(path.join(out, 'Home.jsx'))
        .then(() => true)
        .catch(() => false)
    ).toBe(true);
  });

  it('removes a wildcard `export *` that escapes the output root', async () => {
    const { src, out } = await setup();
    await fs.mkdir(out, { recursive: true });
    const indexPath = path.join(out, 'index.ts');
    await fs.writeFile(
      indexPath,
      "export * from '../../etc/evil';\nexport { Logo } from './brand/Logo';\n"
    );
    await svgService.generateSingle({
      svgFile: path.join(src, 'home.svg'),
      outDir: out,
      indexPath,
      framework: 'react',
      typescript: true,
    });
    const index = await fs.readFile(indexPath, 'utf8');
    expect(index).not.toMatch(/etc\/evil/);
    expect(index).toContain("export { Logo } from './brand/Logo';");
    expect(index).toMatch(/export \{ default as Home \} from '\.\/Home';/);
  });

  it('retains an in-root wildcard `export *` re-export', async () => {
    const { src, out } = await setup();
    await fs.mkdir(out, { recursive: true });
    const indexPath = path.join(out, 'index.ts');
    await fs.writeFile(
      indexPath,
      "export * from './icons';\nexport { Logo } from './brand/Logo';\n"
    );
    await svgService.generateSingle({
      svgFile: path.join(src, 'home.svg'),
      outDir: out,
      indexPath,
      framework: 'react',
      typescript: true,
    });
    const index = await fs.readFile(indexPath, 'utf8');
    expect(index).toContain("export * from './icons';");
    expect(index).toMatch(/export \{ default as Home \} from '\.\/Home';/);
  });

  it('refuses to rewrite an export that shares its line with a comment', async () => {
    const { src, out } = await setup();
    await fs.mkdir(out, { recursive: true });
    const indexPath = path.join(out, 'index.ts');
    const original =
      "export { default as Home } from './Home'; // do not touch\n" +
      "export { Logo } from './brand/Logo';\n";
    await fs.writeFile(indexPath, original);

    await expect(
      svgService.generateSingle({
        svgFile: path.join(src, 'home.svg'),
        outDir: out,
        indexPath,
        framework: 'react',
        typescript: true,
      })
    ).rejects.toMatchObject({ code: 'E_INDEX_UNSAFE_REWRITE' });

    // Non-destructive: nothing changed and no component was published.
    expect(await fs.readFile(indexPath, 'utf8')).toBe(original);
    const exists = await fs
      .stat(path.join(out, 'Home.tsx'))
      .then(() => true)
      .catch(() => false);
    expect(exists).toBe(false);
  });

  describe('planBarrelUpdate exact-content preservation', () => {
    const out = path.resolve('/tmp/barrel-out');
    const indexDir = out;
    const entry = {
      exportStatement: "export { default as Home } from './Home';",
      resolvedStem: path.join(out, 'Home'),
    };
    const plan = (previousContent: string) =>
      planBarrelUpdate({
        previousContent,
        outputRoot: out,
        indexDir,
        entry,
        freshContent: 'FRESH\n',
        indexFile: path.join(out, 'index.ts'),
      });
    const runTwice = (previousContent: string) => {
      const once = plan(previousContent);
      const twice = plan(once);
      return { once, twice };
    };

    it('preserves multiline template literals with trailing spaces and blank lines', () => {
      const literal = 'const doc = `line one  \n\n\nline two`;\n';
      const prev = `${literal}export { Logo } from './brand/Logo';\n`;
      const { once, twice } = runTwice(prev);
      // Template-literal body is byte-for-byte identical (trailing spaces and
      // collapsed blank runs must NOT be normalized).
      expect(once).toContain('`line one  \n\n\nline two`');
      expect(twice).toBe(once);
    });

    it('preserves trailing spaces inside single/double quoted strings', () => {
      const prev =
        "const a = 'x   ';\nconst b = \"y\t\";\nexport { Logo } from './brand/Logo';\n";
      const { once } = runTwice(prev);
      expect(once).toContain("'x   '");
      expect(once).toContain('"y\t"');
    });

    it('preserves comments (including within gaps and trailing blank lines)', () => {
      const prev =
        '// top comment\n\n/* block\n   spanning */\nexport { Logo } from "./brand/Logo";\n\n// tail\n';
      const { once } = runTwice(prev);
      expect(once).toContain('// top comment');
      expect(once).toContain('/* block\n   spanning */');
      expect(once).toContain('// tail');
    });

    it('preserves CRLF line endings and appends using CRLF', () => {
      const prev = "// keep\r\nexport { Logo } from './brand/Logo';\r\n";
      const { once } = runTwice(prev);
      // No lone LF introduced; the appended statement uses CRLF.
      expect(once.includes('\r\n')).toBe(true);
      expect(/(?<!\r)\n/.test(once)).toBe(false);
      expect(once).toContain("export { default as Home } from './Home';\r\n");
    });

    it('replaces only the target entry and keeps everything else verbatim', () => {
      const prev =
        "import Foo from './Foo';\nexport { default as Home } from './Home';\nexport { Logo } from './brand/Logo';\n";
      const { once } = runTwice(prev);
      expect(once).toBe(
        "import Foo from './Foo';\nexport { Logo } from './brand/Logo';\nexport { default as Home } from './Home';\n"
      );
    });

    it('removes `export *` and `export * as ns` forms that escape the root', () => {
      const prev =
        "export * from '../../etc/a';\nexport * as ns from '../../etc/b';\nexport { Logo } from './brand/Logo';\n";
      const { once } = runTwice(prev);
      expect(once).not.toContain('../../etc/a');
      expect(once).not.toContain('../../etc/b');
      expect(once).toContain("export { Logo } from './brand/Logo';");
    });

    it('throws E_INDEX_UNSAFE_REWRITE for a target export sharing its line', () => {
      const prev = "export { default as Home } from './Home'; /* inline */\n";
      expect(() => plan(prev)).toThrow(
        expect.objectContaining({ code: 'E_INDEX_UNSAFE_REWRITE' })
      );
    });

    it('throws E_INDEX_UNPARSEABLE for malformed content', () => {
      expect(() => plan('export { nope !!!\n')).toThrow(
        expect.objectContaining({ code: 'E_INDEX_UNPARSEABLE' })
      );
    });
  });
});
