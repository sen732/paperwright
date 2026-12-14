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

import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { canCreateFileSymlink, hostHelperStatus } from '../tests/support/host-commit';
import { ALLOW_MISSING_ENV, allowMissingTools, missingToolMessage, resolveTool, type ToolName } from '../tests/support/tools';

const nodeRequire = createRequire(import.meta.url);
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

// Optional prerequisites of the OCR, conversion and comparison tests. Without them those tests skip (or, for `sharp`, cannot load).
const probe = (command: string, args: string[]): string | null => {
  const r = spawnSync(command, args, { encoding: 'utf8', timeout: 20_000 });
  return r.error || r.status !== 0 ? null : (`${r.stdout}${r.stderr}`.split('\n')[0] ?? '').trim();
};
const optional: Array<[string, string | null, string]> = [
  ['sharp (npm)', (() => { try { return nodeRequire.resolve('sharp'); } catch { return null; } })(), 'not declared in package.json: install it with "npm install --save-dev sharp" (online) before running the OCR, conversion and comparison tests'],
  ['tesseract', probe('tesseract', ['--version']), 'OCR tests that recognize text are skipped (docs/THIRD-PARTY.md, Windows packaging)'],
  ['soffice', probe('soffice', ['--version']), 'Office-to-PDF and round-trip conversion tests are skipped (LibreOffice is optional and never bundled)'],
  ['pdftotext/pdftoppm', probe('pdftotext', ['-v']) && probe('pdftoppm', ['-v']), 'poppler checks in the OCR, conversion and comparison tests are skipped'],
  ['python3 libraries', probe('python3', ['-I', '-c', 'import reportlab, PIL, docx, openpyxl, pptx; print("reportlab PIL python-docx openpyxl python-pptx")']), 'fixtures made with reportlab and checks with python-docx/openpyxl/python-pptx are skipped'],
];
for (const [name, found, hint] of optional) {
  if (found) line(true, name, found);
  else line('warn', name, `not found: ${hint}`);
}

if (canCreateFileSymlink()) line(true, 'file symlinks', 'allowed (the file-symlink test runs)');
else line('warn', 'file symlinks', 'not permitted for this user; that one test is not defined, and the junction test (no privilege needed) still runs. Enable Windows Developer Mode to run both.');

if (failed) {
  console.error('\nFix the MISSING items above and run again.');
  process.exit(1);
}
if (incomplete) console.warn(`\nWARNING: running with ${ALLOW_MISSING_ENV}=1. This is NOT a complete verification.`);
