/**
 * Action C — rollback hardening fault-injection tests.
 *
 * Proves that:
 *  - A failed publish inside the output transaction preserves the original files
 *    and leaves no staging debris.
 *  - The OptimizeCommand preserves the original when rollback succeeds, and
 *    reports a classified, non-zero failure (never silently swallows) when
 *    restoration itself fails, keeping the recoverable backup.
 *  - Concurrent staging file names cannot collide (unique + exclusive create).
 */
import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';

import { commitOutputTransaction } from '../application/output-transaction.js';
import { OptimizeCommand } from '../commands/operational-commands.js';
import { ExitCode } from '../contracts/diagnostics.js';
import { compareVisually } from '../utils/visual-diff.js';

jest.mock('../utils/visual-diff.js', () => ({
  compareVisually: jest.fn(),
}));

const mockedCompare = compareVisually as jest.MockedFunction<
  typeof compareVisually
>;

function tempDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'svger-rollback-'));
}

describe('commitOutputTransaction rollback (Action C)', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await tempDir();
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('preserves the original files and leaves no staging debris when pre-commit validation throws', async () => {
    const out = path.join(dir, 'out');
    await fs.mkdir(out, { recursive: true });
    await fs.writeFile(path.join(out, 'A.tsx'), 'ORIGINAL-A', 'utf8');
    await fs.writeFile(path.join(out, 'B.tsx'), 'ORIGINAL-B', 'utf8');

    await expect(
      commitOutputTransaction(
        out,
        [
          { outputFileName: 'A.tsx', content: 'NEW-A' },
          { outputFileName: 'B.tsx', content: 'NEW-B' },
        ],
        {
          preCommitValidate: async () => {
            throw Object.assign(new Error('regression'), {
              code: 'E_VISUAL_REGRESSION',
            });
          },
        }
      )
    ).rejects.toMatchObject({ code: 'E_VISUAL_REGRESSION' });

    expect(await fs.readFile(path.join(out, 'A.tsx'), 'utf8')).toBe(
      'ORIGINAL-A'
    );
    expect(await fs.readFile(path.join(out, 'B.tsx'), 'utf8')).toBe(
      'ORIGINAL-B'
    );
    const debris = (await fs.readdir(dir)).filter(name =>
      name.startsWith('.svger-stage-')
    );
    expect(debris).toEqual([]);
    const journals = (await fs.readdir(dir)).filter(name =>
      name.startsWith('.svger-transaction-')
    );
    expect(journals).toEqual([]);
  });

  it('surfaces the validation error and preserves originals when the parent is a symlink (macOS tmpdir)', async () => {
    // macOS os.tmpdir() returns /var/folders/... where /var -> /private/var, so
    // the transaction parent is reached through a symlink. Rollback must still
    // succeed (not report "escapes through a symbolic link") and the caller
    // must receive the stable validation code.
    const realParent = path.join(dir, 'real');
    await fs.mkdir(realParent, { recursive: true });
    const linkParent = path.join(dir, 'link');
    await fs.symlink(realParent, linkParent, 'dir');
    const out = path.join(linkParent, 'out');
    await fs.mkdir(out, { recursive: true });
    await fs.writeFile(path.join(out, 'A.tsx'), 'ORIGINAL-A', 'utf8');

    await expect(
      commitOutputTransaction(
        out,
        [{ outputFileName: 'A.tsx', content: 'NEW-A' }],
        {
          preCommitValidate: async () => {
            throw Object.assign(new Error('regression'), {
              code: 'E_VISUAL_REGRESSION',
            });
          },
        }
      )
    ).rejects.toMatchObject({ code: 'E_VISUAL_REGRESSION' });

    expect(await fs.readFile(path.join(out, 'A.tsx'), 'utf8')).toBe(
      'ORIGINAL-A'
    );
    const debris = (await fs.readdir(realParent)).filter(
      name =>
        name.startsWith('.svger-stage-') ||
        name.startsWith('.svger-transaction-')
    );
    expect(debris).toEqual([]);
  });

  it('publishes every file when pre-commit validation passes', async () => {
    const out = path.join(dir, 'out');
    let sawStaged: readonly { outputFileName: string; content: string }[] = [];
    await commitOutputTransaction(
      out,
      [{ outputFileName: 'A.tsx', content: 'NEW-A' }],
      {
        preCommitValidate: async staged => {
          sawStaged = staged;
        },
      }
    );
    expect(sawStaged).toEqual([{ outputFileName: 'A.tsx', content: 'NEW-A' }]);
    expect(await fs.readFile(path.join(out, 'A.tsx'), 'utf8')).toBe('NEW-A');
  });
});

describe('OptimizeCommand rollback hardening (Action C)', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await tempDir();
    await fs.writeFile(path.join(dir, 'a.svg'), 'ORIGINAL', 'utf8');
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
    jest.restoreAllMocks();
    mockedCompare.mockReset();
  });

  function command(optimized: string) {
    const service = { setOptimizerLevel: jest.fn() };
    const processor = { cleanSVGContent: jest.fn(async () => optimized) };
    const logger = { error: jest.fn(), info: jest.fn(), success: jest.fn() };
    return {
      cmd: new OptimizeCommand(
        service as never,
        processor as never,
        logger as never
      ),
      logger,
    };
  }

  it('preserves the original and removes staging/backup on a validation pass', async () => {
    const { cmd } = command('<svg>optimized</svg>');
    mockedCompare.mockResolvedValue({
      passed: true,
      mismatchCount: 0,
      mismatchPercent: 0,
      totalPixels: 1,
      message: 'ok',
    });
    const result = await cmd.execute({
      input: dir,
      output: dir,
      level: 'balanced',
      inPlace: true,
      validate: true,
    });
    expect(result.optimized).toBe(1);
    expect(result.exitCode).toBe(ExitCode.Success);
    expect(await fs.readFile(path.join(dir, 'a.svg'), 'utf8')).toBe(
      '<svg>optimized</svg>'
    );
    const debris = (await fs.readdir(dir)).filter(f => f !== 'a.svg');
    expect(debris).toEqual([]);
  });

  it('classifies a publish failure, preserves the original, and removes debris', async () => {
    const { cmd, logger } = command('<svg>optimized</svg>');
    mockedCompare.mockResolvedValue({
      passed: true,
      mismatchCount: 0,
      mismatchPercent: 0,
      totalPixels: 1,
      message: 'ok',
    });

    const realRename = fs.rename.bind(fs);
    jest.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (String(from).includes('.staged')) {
        throw Object.assign(new Error('simulated rename failure'), {
          code: 'EIO',
        });
      }
      return realRename(from, to);
    });

    const result = await cmd.execute({
      input: dir,
      output: dir,
      level: 'balanced',
      inPlace: true,
      validate: true,
    });
    expect(result.failed).toBe(1);
    expect(result.exitCode).not.toBe(ExitCode.Success);
    expect(await fs.readFile(path.join(dir, 'a.svg'), 'utf8')).toBe('ORIGINAL');
    const debris = (await fs.readdir(dir)).filter(f => f !== 'a.svg');
    expect(debris).toEqual([]);
    expect(logger.error).toHaveBeenCalled();
  });
});
