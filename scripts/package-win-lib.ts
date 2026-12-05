/**
 * Assembles a portable Windows application folder from the build output, the
 * Electron runtime in node_modules and the verified native helper. It copies
 * files only (offline, no downloads, no installer, no signing). Pure Node so
 * the assembly logic is testable on any OS with a stand-in Electron folder.
 *
 * Layout produced:
 *   <out>/Paperwright.exe                (renamed electron.exe)
 *   <out>/resources/app/package.json     (main -> dist/main/main.mjs)
 *   <out>/resources/app/dist/{main,preload,renderer}
 *   <out>/resources/native/pw-replace.exe + .sha256   (+ README)
 *   <out>/LICENSES/                      (Electron/Chromium notices, project third-party list, helper licence)
 */

import fs from 'node:fs';
import path from 'node:path';
import { locateReplaceHelper } from '../src/main/save/helper-locator';

export interface PackageInput {
  root: string;
  electronDist: string;
  distDir: string;
  helperDir: string;
  outDir: string;
}

export interface PackageResult {
  outDir: string;
  executable: string;
  helperSha256: string;
}

function mustExist(file: string, what: string): void {
  if (!fs.existsSync(file)) throw new Error(`${what} not found: ${file}`);
}

export function assemblePackage(input: PackageInput): PackageResult {
  const { root, electronDist, distDir, helperDir, outDir } = input;
  mustExist(path.join(electronDist, 'electron.exe'), 'The Windows Electron runtime (electron.exe). Run "npm ci" on Windows first;');
  for (const part of ['main/main.mjs', 'preload/preload.cjs', 'renderer/index.html', 'renderer/app.js']) {
    mustExist(path.join(distDir, part), 'Build output. Run "npm run build" first;');
  }

  // The helper must verify exactly as the running app will verify it: refuse to package anything else.
  const status = locateReplaceHelper({
    platform: 'win32',
    env: {},
    pathApi: path,
    searchDirs: [helperDir],
    fs: {
      isFile: (p) => fs.existsSync(p) && fs.statSync(p).isFile(),
      readFile: (p) => (fs.existsSync(p) ? fs.readFileSync(p) : undefined),
    },
  });
  if (status.state !== 'ready') {
    throw new Error(
      `Cannot package: the native helper is not usable (${status.state === 'missing' || status.state === 'invalid' ? status.message : status.state}). Build it first with native\\pw-replace\\build.ps1.`,
    );
  }

  if (fs.existsSync(outDir)) throw new Error(`Output folder already exists, refusing to overwrite it: ${outDir}`);
  fs.mkdirSync(outDir, { recursive: true });
  fs.cpSync(electronDist, outDir, { recursive: true });
  fs.rmSync(path.join(outDir, 'resources', 'default_app.asar'), { force: true });
  const executable = path.join(outDir, 'Paperwright.exe');
  fs.renameSync(path.join(outDir, 'electron.exe'), executable);

  const appDir = path.join(outDir, 'resources', 'app');
  fs.mkdirSync(path.join(appDir, 'dist'), { recursive: true });
  const rootPackage = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { name: string; version: string; description?: string };
  fs.writeFileSync(
    path.join(appDir, 'package.json'),
    `${JSON.stringify({ name: rootPackage.name, version: rootPackage.version, description: rootPackage.description, type: 'module', main: 'dist/main/main.mjs' }, null, 2)}\n`,
  );
  for (const part of ['main', 'preload', 'renderer']) fs.cpSync(path.join(distDir, part), path.join(appDir, 'dist', part), { recursive: true });

  const nativeOut = path.join(outDir, 'resources', 'native');
  fs.mkdirSync(nativeOut, { recursive: true });
  fs.copyFileSync(path.join(helperDir, 'pw-replace.exe'), path.join(nativeOut, 'pw-replace.exe'));
  fs.copyFileSync(path.join(helperDir, 'pw-replace.exe.sha256'), path.join(nativeOut, 'pw-replace.exe.sha256'));
  fs.writeFileSync(
    path.join(nativeOut, 'README.txt'),
    'pw-replace.exe is Paperwright\'s own small file-replacement helper (source: native/pw-replace). It reads one request on standard input, has no network access, and is only started by Paperwright.\r\nIt must stay next to pw-replace.exe.sha256; Paperwright refuses to use it if the checksum does not match.\r\n',
  );

  // Licence notices that must travel with a redistribution.
  const licenses = path.join(outDir, 'LICENSES');
  fs.mkdirSync(licenses, { recursive: true });
  for (const [from, to] of [
    [path.join(electronDist, 'LICENSE'), 'electron-LICENSE.txt'],
    [path.join(electronDist, 'LICENSES.chromium.html'), 'chromium-LICENSES.html'],
    [path.join(root, 'docs', 'THIRD-PARTY.md'), 'THIRD-PARTY.md'],
    [path.join(root, 'native', 'pw-replace', 'LICENSING.md'), 'pw-replace-LICENSING.md'],
  ] as const) {
    if (fs.existsSync(from)) fs.copyFileSync(from, path.join(licenses, to));
  }
  return { outDir, executable, helperSha256: status.sha256 };
}
