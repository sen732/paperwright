/**
 * External programs the automated tests use to validate Paperwright's output independently of its own
 * code (and of pdf-lib): qpdf (structure check, test-file generation) and poppler's pdfinfo (a second page
 * count). They are TEST-ONLY tools: never bundled, never required to run the app.
 *
 * Policy: a missing tool is a FAILURE with setup instructions, never a silent skip, because skipping would
 * hide exactly the validation that proves saved files are valid. The only way to proceed without a tool is
 * the explicit opt-out PAPERWRIGHT_ALLOW_MISSING_TEST_TOOLS=1, which turns the affected tests into visible
 * skips and is reported by `npm run check:test-tools` and by the test runner as an INCOMPLETE run.
 *
 * Resolution order per tool: PAPERWRIGHT_QPDF / PAPERWRIGHT_PDFINFO (full path to the program), then
 * PAPERWRIGHT_TEST_TOOLS_DIR (a folder containing it, or a `bin` folder inside), then PATH.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export type ToolName = 'qpdf' | 'pdfinfo';

const SPEC: Record<ToolName, { env: string; probe: string[]; file: string; help: string }> = {
  qpdf: { env: 'PAPERWRIGHT_QPDF', probe: ['--version'], file: 'qpdf', help: 'qpdf (https://github.com/qpdf/qpdf/releases)' },
  pdfinfo: { env: 'PAPERWRIGHT_PDFINFO', probe: ['-v'], file: 'pdfinfo', help: 'poppler utilities, which provide pdfinfo (see docs/WINDOWS-BUILD.md)' },
};

export const TOOLS_DIR_ENV = 'PAPERWRIGHT_TEST_TOOLS_DIR';
export const ALLOW_MISSING_ENV = 'PAPERWRIGHT_ALLOW_MISSING_TEST_TOOLS';

export interface ToolInfo {
  name: ToolName;
  command: string;
  version: string;
}

const cache = new Map<ToolName, ToolInfo | null>();

function candidates(name: ToolName, env: NodeJS.ProcessEnv): string[] {
  const spec = SPEC[name];
  const out: string[] = [];
  const explicit = env[spec.env];
  if (explicit) out.push(explicit);
  const dir = env[TOOLS_DIR_ENV];
  if (dir) {
    const exe = process.platform === 'win32' ? `${spec.file}.exe` : spec.file;
    out.push(path.join(dir, exe), path.join(dir, 'bin', exe));
  }
  out.push(spec.file);
  return out;
}

/** Finds and runs the tool once; null when it is not installed or does not run. */
export function resolveTool(name: ToolName, env: NodeJS.ProcessEnv = process.env): ToolInfo | null {
  const useCache = env === process.env;
  if (useCache && cache.has(name)) return cache.get(name) ?? null;
  let found: ToolInfo | null = null;
  for (const command of candidates(name, env)) {
    if (path.isAbsolute(command) && !fs.existsSync(command)) continue;
    const r = spawnSync(command, SPEC[name].probe, { encoding: 'utf8', windowsHide: true, timeout: 20_000 });
    if (r.error || r.status !== 0) continue;
    const text = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim().split(/\r?\n/)[0] ?? '';
    found = { name, command, version: text };
    break;
  }
  if (useCache) cache.set(name, found);
  return found;
}

export const allowMissingTools = (env: NodeJS.ProcessEnv = process.env): boolean => env[ALLOW_MISSING_ENV] === '1';

export function missingToolMessage(name: ToolName): string {
  const spec = SPEC[name];
  return (
    `The test tool "${name}" was not found. Paperwright's tests use ${spec.help} to validate saved PDFs independently of the app's own code.\n` +
    `Install it (no administrator rights needed; see docs/WINDOWS-BUILD.md, "Test tools"), then either put it on PATH, set ${spec.env} to its full path, ` +
    `or set ${TOOLS_DIR_ENV} to the folder that contains it. Run "npm run check:test-tools" to check.\n` +
    `To knowingly run WITHOUT it, set ${ALLOW_MISSING_ENV}=1; the affected tests are then skipped and the run is NOT a complete verification.`
  );
}

/** The program to run, or a thrown error that explains how to install it. */
export function requireTool(name: ToolName): string {
  const tool = resolveTool(name);
  if (!tool) throw new Error(missingToolMessage(name));
  return tool.command;
}

/**
 * For `{ skip: ... }` on tests that need a tool. Returns a skip reason ONLY when the tool is missing and
 * the user explicitly allowed that; otherwise false, so a missing tool makes the test fail loudly.
 */
export function skipIfToolMissingAndAllowed(name: ToolName): string | false {
  if (resolveTool(name)) return false;
  return allowMissingTools() ? `SKIPPED by ${ALLOW_MISSING_ENV}=1: ${name} is not installed` : false;
}
