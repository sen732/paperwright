/**
 * Assembles a portable Windows application folder from the build output, the
 * Electron runtime in node_modules and the verified native helper. It copies
 * files only (offline, no downloads, no signing); the installer is made from this folder by installer-win.ts. Pure Node so
 * the assembly logic is testable on any OS with a stand-in Electron folder.
 *
 * Layout produced:
 *   <out>/Paperwright.exe                (renamed electron.exe)
 *   <out>/resources/app/package.json     (main -> dist/main/main.mjs)
 *   <out>/resources/app/dist/{main,preload,renderer}   (without source maps)
 *   <out>/resources/ocr/                 (Tesseract, only the libraries it loads, and the language data; when `ocr` is given)
 *   <out>/resources/native/pw-replace.exe + .sha256   (+ README)
 *   <out>/LICENSE.txt                    (Paperwright's own licence)
 *   <out>/LICENSES/                      (Electron/Chromium notices, the bundled npm packages, OCR components, helper licence)
 */

import fs from 'node:fs';
import path from 'node:path';
import { locateReplaceHelper } from '../src/main/save/helper-locator';
import { brandExecutable } from './exe-resources';
import { importedDlls } from './pe-imports';

/** The recognition languages Paperwright ships with; `osd` finds the page orientation. */
export const OCR_LANGUAGES = ['eng', 'deu', 'fra', 'osd'] as const;

export interface PackageInput {
  root: string;
  electronDist: string;
  distDir: string;
  helperDir: string;
  outDir: string;
  /** Icon for the program file. Without it the program keeps Electron's icon and version details (tests with stand-in files). */
  icon?: string;
  /** A Windows Tesseract folder, and the folders to look for language data in, first match wins. */
  ocr?: { tesseractDir: string; tessdataDirs: string[] };
  /** Folder of the C toolchain the helper was built with; its licence files are copied. */
  toolchainDir?: string;
}

export interface PackageResult {
  outDir: string;
  executable: string;
  helperSha256: string;
}

function mustExist(file: string, what: string): void {
  if (!fs.existsSync(file)) throw new Error(`${what} not found: ${file}`);
}

/** Copies tesseract.exe, exactly the libraries it needs (followed through each library) and the language data. */
export function copyOcr(tesseractDir: string, tessdataDirs: string[], outDir: string): string[] {
  const available = new Map(fs.readdirSync(tesseractDir).map((name) => [name.toLowerCase(), name]));
  if (!available.has('tesseract.exe')) throw new Error(`tesseract.exe not found in ${tesseractDir}`);
  const wanted = ['tesseract.exe'];
  const copied: string[] = [];
  fs.mkdirSync(path.join(outDir, 'tessdata'), { recursive: true });
  for (let name = wanted.pop(); name !== undefined; name = wanted.pop()) {
    if (copied.includes(name)) continue;
    copied.push(name);
    const from = path.join(tesseractDir, available.get(name)!);
    // Libraries that are not in the folder are Windows' own.
    for (const dll of importedDlls(fs.readFileSync(from))) if (available.has(dll.toLowerCase())) wanted.push(dll.toLowerCase());
    fs.copyFileSync(from, path.join(outDir, available.get(name)!));
  }
  for (const language of OCR_LANGUAGES) {
    const file = `${language}.traineddata`;
    const from = tessdataDirs.map((d) => path.join(d, file)).find((p) => fs.existsSync(p));
    if (!from) throw new Error(`Language data ${file} not found in: ${tessdataDirs.join(', ')}`);
    fs.copyFileSync(from, path.join(outDir, 'tessdata', file));
  }
  return copied.map((n) => available.get(n)!).sort();
}

/** The licence texts of every npm package that is part of the built application (the lockfile's packages that are not development-only). */
export function npmLicenceTexts(root: string): string {
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8')) as {
    packages: Record<string, { version?: string; license?: string; dev?: boolean; optional?: boolean; devOptional?: boolean }>;
  };
  const parts: string[] = [];
  for (const [where, p] of Object.entries(lock.packages)) {
    if (where === '' || p.dev || p.optional || p.devOptional) continue;
    const name = where.slice(where.lastIndexOf('node_modules/') + 'node_modules/'.length);
    const dir = path.join(root, where);
    const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^(licen[cs]e|copying|notice)(\.|$)/i.test(f)).sort() : [];
    if (files.length === 0) throw new Error(`No licence text found for ${name}, which is part of the application.`);
    const texts = files.map((f) => fs.readFileSync(path.join(dir, f), 'utf8').trim());
    parts.push(`${'='.repeat(78)}\n${name} ${p.version ?? ''} (${p.license ?? 'licence not declared'})\n${'='.repeat(78)}\n\n${texts.join('\n\n')}\n`);
  }
  if (parts.length === 0) throw new Error('The lockfile lists no packages that are part of the application.');
  return `Software packages that are part of Paperwright, with their licences.\nFonts, character maps and decoders that come with pdf.js keep their licence files in resources\\app\\dist\\renderer\\pdfjs.\n\n${parts.join('\n')}`;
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

  mustExist(path.join(root, 'LICENSE'), "Paperwright's licence");
  const packageLicences = npmLicenceTexts(root);

  if (fs.existsSync(outDir)) throw new Error(`Output folder already exists, refusing to overwrite it: ${outDir}`);
  fs.mkdirSync(outDir, { recursive: true });
  fs.cpSync(electronDist, outDir, { recursive: true });
  fs.rmSync(path.join(outDir, 'resources', 'default_app.asar'), { force: true });
  const executable = path.join(outDir, 'Paperwright.exe');
  fs.renameSync(path.join(outDir, 'electron.exe'), executable);
  // Windows loads Electron's crash-report helper only when its name matches the program's (Electron 45 release notes).
  const crashHelper = path.join(outDir, 'electron_wer.dll');
  if (fs.existsSync(crashHelper)) fs.renameSync(crashHelper, path.join(outDir, 'Paperwright_wer.dll'));

  const appDir = path.join(outDir, 'resources', 'app');
  fs.mkdirSync(path.join(appDir, 'dist'), { recursive: true });
  const rootPackage = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { name: string; version: string; description?: string };
  fs.writeFileSync(
    path.join(appDir, 'package.json'),
    `${JSON.stringify({ name: rootPackage.name, version: rootPackage.version, description: rootPackage.description, type: 'module', main: 'dist/main/main.mjs' }, null, 2)}\n`,
  );
  for (const part of ['main', 'preload', 'renderer']) {
    fs.cpSync(path.join(distDir, part), path.join(appDir, 'dist', part), { recursive: true, filter: (from) => !from.endsWith('.map') });
  }
  if (input.icon) brandExecutable(executable, { icon: input.icon, version: rootPackage.version });

  const nativeOut = path.join(outDir, 'resources', 'native');
  fs.mkdirSync(nativeOut, { recursive: true });
  fs.copyFileSync(path.join(helperDir, 'pw-replace.exe'), path.join(nativeOut, 'pw-replace.exe'));
  fs.copyFileSync(path.join(helperDir, 'pw-replace.exe.sha256'), path.join(nativeOut, 'pw-replace.exe.sha256'));
  fs.writeFileSync(
    path.join(nativeOut, 'README.txt'),
    'pw-replace.exe is Paperwright\'s own small file-replacement helper (source: native/pw-replace). It reads one request on standard input, has no network access, and is only started by Paperwright.\r\nIt must stay next to pw-replace.exe.sha256; Paperwright refuses to use it if the checksum does not match.\r\n',
  );

  // Licence notices that must travel with a redistribution.
  fs.copyFileSync(path.join(root, 'LICENSE'), path.join(outDir, 'LICENSE.txt'));
  const licenses = path.join(outDir, 'LICENSES');
  fs.mkdirSync(licenses, { recursive: true });
  fs.writeFileSync(path.join(licenses, 'npm-packages.txt'), packageLicences);
  if (input.ocr) {
    copyOcr(input.ocr.tesseractDir, input.ocr.tessdataDirs, path.join(outDir, 'resources', 'ocr'));
    fs.cpSync(path.join(root, 'packaging', 'windows', 'ocr-licences'), path.join(licenses, 'ocr'), { recursive: true });
  }
  if (input.toolchainDir) {
    for (const f of fs.readdirSync(input.toolchainDir).filter((n) => /^(copying|licen[cs]e)/i.test(n))) {
      fs.copyFileSync(path.join(input.toolchainDir, f), path.join(licenses, `helper-toolchain-${f}`));
    }
  }
  for (const [from, to] of [
    [path.join(electronDist, 'LICENSE'), 'electron-LICENSE.txt'],
    [path.join(electronDist, 'LICENSES.chromium.html'), 'chromium-LICENSES.html'],
    [path.join(root, 'docs', 'THIRD-PARTY.md'), 'THIRD-PARTY.md'],
    [path.join(root, 'THIRD-PARTY-LICENSES.txt'), 'THIRD-PARTY-LICENSES.txt'],
    [path.join(root, 'native', 'pw-replace', 'LICENSING.md'), 'pw-replace-LICENSING.md'],
  ] as const) {
    if (fs.existsSync(from)) fs.copyFileSync(from, path.join(licenses, to));
  }
  // Electron's notices are in LICENSES now; a second copy next to Paperwright's own licence would read as if it were ours.
  for (const f of ['LICENSE', 'LICENSES.chromium.html']) fs.rmSync(path.join(outDir, f), { force: true });
  return { outDir, executable, helperSha256: status.sha256 };
}
