import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..'
);
// Invoke ESLint through its Node entrypoint rather than the node_modules/.bin
// shim. The shim is a POSIX shell script on Unix and a .cmd/.ps1 wrapper on
// Windows, so spawnSync on the bare `.bin/eslint` path fails with ENOENT there.
// The package bin target (bin/eslint.js) is portable across platforms.
const eslintCli = path.join(
  repositoryRoot,
  'node_modules',
  'eslint',
  'bin',
  'eslint.js'
);
const result = spawnSync(
  process.execPath,
  [eslintCli, 'src', '--ext', '.ts,.tsx', '--format', 'json'],
  {
    cwd: repositoryRoot,
    encoding: 'utf8',
    // The JSON report for the whole `src` tree is well over spawnSync's 1 MiB
    // default maxBuffer once warnings/messages accumulate; Node 26 on Windows
    // surfaces this as ENOBUFS instead of resizing. Give it explicit headroom.
    maxBuffer: 64 * 1024 * 1024,
  }
);

if (result.error) throw result.error;
if (!result.stdout) {
  console.error(result.stderr || 'ESLint did not produce a JSON report.');
  process.exit(1);
}

const reports = JSON.parse(result.stdout);
const messages = reports.flatMap(report =>
  report.messages.map(message => ({ filePath: report.filePath, ...message }))
);
const errors = messages.filter(message => message.severity === 2);
const warnings = messages.filter(message => message.severity === 1);
const approvedWarningRules = new Set(['@typescript-eslint/no-explicit-any']);
const unexpectedWarnings = warnings.filter(
  warning => !approvedWarningRules.has(warning.ruleId)
);

if (
  errors.length > 0 ||
  warnings.length > 14 ||
  unexpectedWarnings.length > 0
) {
  console.error(
    JSON.stringify(
      {
        approvedWarningCeiling: 14,
        approvedWarningRules: [...approvedWarningRules],
        errorCount: errors.length,
        warningCount: warnings.length,
        unexpectedWarnings,
      },
      null,
      2
    )
  );
  process.exit(1);
}

console.log(
  `Lint budget passed: ${errors.length} errors, ${warnings.length}/14 approved warnings, ` +
    `${new Set(warnings.map(warning => warning.ruleId)).size} approved warning category.`
);
