import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { recoverOutputTransactions } from '../../dist/index.js';

// Regression coverage for the Windows "Platform" job failure:
//   ".svger-transaction-....json: journal is writable by another user."
//
// Root cause: `assertPrivateOwned` rejected any stat whose POSIX mode had a
// group/other-write bit set (mode & 0o022). On Windows `fs.chmod` only toggles
// the read-only attribute and Node synthesizes stat.mode (0o666 files /
// 0o40777 directories), so those bits are always set and the journal was
// rejected even though it was created with mode 0o600.
//
// Intended contract:
//   - POSIX hosts MUST still reject a journal writable by group/other.
//   - Windows MUST accept it (mode bits carry no access meaning there; access
//     is enforced via ACLs and the structural recovery checks).
const isWindows = process.platform === 'win32';

const lexicalFixture = await fs.mkdtemp(
  path.join(os.tmpdir(), 'svger-recovery-perm-')
);
const fixture = await fs.realpath(lexicalFixture);

async function makeJournal(id, journalMode) {
  const root = path.join(fixture, id);
  await fs.mkdir(root, { recursive: true });
  const stageDir = path.join(root, `.svger-stage-${id}`);
  const outputDir = path.join(root, `output-${id}`);
  const backupDir = path.join(stageDir, 'backup');
  const filesDir = path.join(stageDir, 'files');
  await fs.mkdir(outputDir);
  await fs.mkdir(backupDir, { recursive: true });
  await fs.mkdir(filesDir);

  const createdOutput = path.join(outputDir, 'Created.tsx');
  await fs.writeFile(createdOutput, 'new-created');

  const journal = {
    schemaVersion: '1.0.0',
    id,
    state: 'committing',
    outputDir,
    stageDir,
    entries: [
      {
        outputPath: createdOutput,
        stagedPath: path.join(filesDir, 'Created.tsx'),
        backupPath: path.join(backupDir, 'Created.tsx'),
        hadOriginal: false,
        committed: true,
      },
    ],
  };
  const journalPath = path.join(root, `.svger-transaction-${id}.json`);
  await fs.writeFile(journalPath, JSON.stringify(journal), { mode: journalMode });
  // Force the exact mode regardless of umask (POSIX only has effect on POSIX).
  await fs.chmod(journalPath, journalMode);
  return { root, journalPath, createdOutput, stageDir };
}

// Case 1: a world/group-writable journal. POSIX rejects; Windows accepts.
{
  const { root, createdOutput, stageDir } = await makeJournal(
    'group-writable',
    0o666
  );
  const report = await recoverOutputTransactions(root);
  if (isWindows) {
    assert.deepEqual(
      report,
      { inspected: 1, recovered: 1, diagnostics: [] },
      'Windows must recover despite synthesized 0o666 journal mode'
    );
    await assert.rejects(fs.access(createdOutput));
    await assert.rejects(fs.access(stageDir));
    console.log('Windows: group-writable journal accepted (mode bits ignored).');
  } else {
    assert.equal(report.inspected, 1);
    assert.equal(report.recovered, 0);
    assert.equal(report.diagnostics.length, 1);
    assert.match(report.diagnostics[0], /writable by another user/u);
    // The journal must remain for an operator to inspect; recovery refused it.
    await fs.access(createdOutput);
    await fs.access(stageDir);
    console.log('POSIX: group-writable journal rejected (check preserved).');
  }
}

// Case 2: a private journal (0o600). Both platforms must recover it. This is
// the exact shape the POSIX mode check is designed to accept and proves the
// Windows fix did not simply disable recovery.
{
  const { root, createdOutput, stageDir } = await makeJournal('private', 0o600);
  const report = await recoverOutputTransactions(root);
  assert.deepEqual(report, { inspected: 1, recovered: 1, diagnostics: [] });
  await assert.rejects(fs.access(createdOutput));
  await assert.rejects(fs.access(stageDir));
  console.log('Private journal recovered on this platform.');
}

console.log('Recovery permission portability contract passed.');
