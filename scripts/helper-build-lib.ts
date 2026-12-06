/**
 * Makes sure the Windows native helper (pw-replace.exe) is present, verified and built from the current sources.
 *
 * Why this exists: `npm run build` used to delete the whole dist folder, helper included, and the helper then had to be
 * rebuilt by hand with a separate command. Now the build keeps dist/native, and on Windows it (re)builds the helper when
 * it is missing, invalid or older than its sources, provided the portable toolchain is installed. If the toolchain is
 * missing the application bundle is still built and the problem is reported with the exact fix; Paperwright itself then
 * refuses to overwrite files (it never falls back to an unsafe replacement) until the helper exists.
 *
 * Everything the logic needs from the machine is injected, so it is tested on any host with fakes.
 */

import crypto from 'node:crypto';
import path from 'node:path';
import { locateReplaceHelper, type HelperFs } from '../src/main/save/helper-locator';

export const DEFAULT_TOOL_DIR = 'C:\\pw-experiment\\tools\\w64devkit';
export const STAMP_FILE = 'pw-replace.source.sha256';

export interface HelperBuildDeps {
  platform: NodeJS.Platform;
  env: Readonly<Record<string, string | undefined>>;
  root: string;
  fs: HelperFs & {
    exists(file: string): boolean;
    list(dir: string): string[];
    write(file: string, text: string): void;
  };
  /** Runs a program with inherited output; returns its exit code. */
  run(command: string, args: string[]): number;
  log(message: string): void;
}

export type EnsureResult =
  | { state: 'not-needed' }
  | { state: 'ready'; rebuilt: boolean; stale: boolean }
  | { state: 'unavailable'; message: string };

const win = path.win32;

/** SHA-256 over the helper's sources and build script (names and bytes, in a fixed order). */
export function helperSourceHash(deps: Pick<HelperBuildDeps, 'fs' | 'root'>): string {
  const dir = path.join(deps.root, 'native', 'pw-replace');
  const files = [
    ...deps.fs.list(path.join(dir, 'src')).filter((f) => /\.(c|h)$/i.test(f)).sort().map((f) => path.join(dir, 'src', f)),
    path.join(dir, 'build.ps1'),
  ];
  const hash = crypto.createHash('sha256');
  for (const file of files) {
    const bytes = deps.fs.readFile(file);
    if (!bytes) continue;
    hash.update(path.basename(file));
    hash.update('\0');
    // Line endings differ between checkouts (autocrlf); they must not make the helper look out of date.
    hash.update(Buffer.from(bytes).toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
    hash.update('\0');
  }
  return hash.digest('hex');
}

function toolDirFor(deps: HelperBuildDeps): string | undefined {
  const wanted = [deps.env.PW_TOOLDIR, DEFAULT_TOOL_DIR].filter((d): d is string => typeof d === 'string' && d !== '');
  return wanted.find((dir) => deps.fs.exists(win.join(dir, 'bin', 'gcc.exe')));
}

export const buildHint = (root: string): string =>
  `Install the portable w64devkit toolchain (see docs/WINDOWS-BUILD.md) and run "npm run build:helper", or set PW_TOOLDIR to its folder and run "npm run build" again. Sources: ${path.join(root, 'native', 'pw-replace')}.`;

export function ensureNativeHelper(deps: HelperBuildDeps): EnsureResult {
  if (deps.platform !== 'win32') return { state: 'not-needed' };
  const outDir = path.join(deps.root, 'dist', 'native');
  const check = () => locateReplaceHelper({ platform: 'win32', env: {}, searchDirs: [outDir], fs: deps.fs, pathApi: path });
  const stampFile = path.join(outDir, STAMP_FILE);
  const readStamp = (): string | undefined => {
    const bytes = deps.fs.readFile(stampFile);
    return bytes ? Buffer.from(bytes).toString('utf8').trim() : undefined;
  };
  const sources = helperSourceHash(deps);

  const before = check();
  // A helper that is usable and either matches its sources or was built before stamps existed is kept as it is.
  const stamp = readStamp();
  const stale = before.state === 'ready' && stamp !== undefined && stamp !== sources;
  if (before.state === 'ready' && !stale) {
    deps.log(`Native helper: present and verified (${before.sha256.slice(0, 12)}…).`);
    return { state: 'ready', rebuilt: false, stale: false };
  }

  const why = before.state === 'ready' ? 'is older than its sources' : before.state === 'invalid' ? `is not usable (${before.message})` : 'is missing';
  const tools = toolDirFor(deps);
  if (!tools) {
    if (before.state === 'ready') {
      deps.log(`Native helper ${why}, and the toolchain to rebuild it was not found. Keeping the existing verified helper. ${buildHint(deps.root)}`);
      return { state: 'ready', rebuilt: false, stale: true };
    }
    return { state: 'unavailable', message: `The native helper ${why} and the toolchain to build it was not found. ${buildHint(deps.root)}` };
  }

  deps.log(`Native helper ${why}: building it with ${tools} …`);
  const script = path.join(deps.root, 'native', 'pw-replace', 'build.ps1');
  const code = deps.run('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-ToolDir', tools]);
  if (code !== 0) {
    return { state: 'unavailable', message: `Building the native helper failed (exit code ${code}). Run "npm run build:helper" to see the details.` };
  }
  const after = check();
  if (after.state !== 'ready') {
    return { state: 'unavailable', message: `The native helper was built but does not verify: ${after.state === 'invalid' || after.state === 'missing' ? after.message : after.state}` };
  }
  deps.fs.write(stampFile, `${sources}\n`);
  deps.log(`Native helper: built and verified (${after.sha256.slice(0, 12)}…).`);
  return { state: 'ready', rebuilt: true, stale: false };
}
