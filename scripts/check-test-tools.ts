/**
 * Preflight for `npm test`: reports every external prerequisite of the automated tests and exits 1 if a
 * REQUIRED one is missing, instead of letting dozens of tests fail with cryptic errors.
 *
 *   qpdf, pdfinfo   required (independent validation of saved PDFs)
 *   pw-replace.exe  required on Windows only (the save tests use the real helper from dist\native)
 *   symlinks        informational (file symlinks need Developer Mode or elevation on Windows; the tests
 *                   fall back to a junction, which needs no privilege)
 *
 * PAPERWRIGHT_ALLOW_MISSING_TEST_TOOLS=1 downgrades missing qpdf/pdfinfo to a loud warning (exit 0).
 */

import { canCreateFileSymlink, hostHelperStatus } from '../tests/support/host-commit';
import { ALLOW_MISSING_ENV, allowMissingTools, missingToolMessage, resolveTool, type ToolName } from '../tests/support/tools';

let failed = false;
let incomplete = false;
const line = (ok: boolean | 'warn', label: string, detail: string): void =>
  console.log(`  ${ok === true ? 'OK     ' : ok === 'warn' ? 'WARN   ' : 'MISSING'} ${label.padEnd(16)} ${detail}`);

console.log('Test prerequisites:');
for (const name of ['qpdf', 'pdfinfo'] as ToolName[]) {
  const tool = resolveTool(name);
  if (tool) line(true, name, `${tool.command}  (${tool.version})`);
  else if (allowMissingTools()) {
    incomplete = true;
    line('warn', name, `not installed; tests that need it will be SKIPPED because ${ALLOW_MISSING_ENV}=1`);
  } else {
    failed = true;
    line(false, name, '');
    console.log(missingToolMessage(name).split('\n').map((l) => `      ${l}`).join('\n'));
  }
}

if (process.platform === 'win32') {
  const helper = hostHelperStatus();
  if (helper.state === 'ready') line(true, 'pw-replace.exe', `${helper.path}  (sha256 ${helper.sha256.slice(0, 12)}…)`);
  else {
    failed = true;
    line(false, 'pw-replace.exe', helper.state === 'not-needed' ? '' : helper.message);
    console.log('      Run "npm run build:helper" first (docs/WINDOWS-BUILD.md).');
  }
}

if (canCreateFileSymlink()) line(true, 'file symlinks', 'allowed (the file-symlink test runs)');
else line('warn', 'file symlinks', 'not permitted for this user; that one test is not defined, and the junction test (no privilege needed) still runs. Enable Windows Developer Mode to run both.');

if (failed) {
  console.error('\nFix the MISSING items above and run again.');
  process.exit(1);
}
if (incomplete) console.warn(`\nWARNING: running with ${ALLOW_MISSING_ENV}=1. This is NOT a complete verification.`);
