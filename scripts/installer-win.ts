/**
 * One command for everything a Windows release folder needs (Windows, after `npm ci`):
 *   node --import tsx scripts/installer-win.ts
 *
 * Writes into release\<version>\ (which must not exist yet):
 *   Paperwright-Setup-<version>.exe       the installer
 *   Paperwright-<version>-portable.zip    the same program as a folder, for use without installing
 *   Paperwright-<version>-source.zip      the exact source code it was built from (the licence asks for it to be available)
 *   SHA256SUMS.txt
 *
 * Needs Inno Setup 7 (PAPERWRIGHT_ISCC names ISCC.exe if it is not in a standard folder). Offline. It publishes nothing.
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { version: string };

function findCompiler(): string {
  const bases = [process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs'), process.env.ProgramFiles, process.env['ProgramFiles(x86)']];
  const candidates = [process.env.PAPERWRIGHT_ISCC, ...bases.flatMap((b) => (b ? [path.join(b, 'Inno Setup 7', 'ISCC.exe'), path.join(b, 'Inno Setup 6', 'ISCC.exe')] : []))];
  const found = candidates.find((c) => c && fs.existsSync(c));
  if (!found) throw new Error('Inno Setup was not found. Install it from https://jrsoftware.org/isdl.php or set PAPERWRIGHT_ISCC to ISCC.exe.');
  return found;
}

const run = (file: string, args: string[]): void => void execFileSync(file, args, { cwd: root, stdio: 'inherit' });
const node = (...args: string[]): void => run(process.execPath, ['--import', 'tsx', ...args]);

try {
  const compiler = findCompiler();
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const changed = git('status', '--porcelain');
  if (changed) throw new Error(`There are uncommitted changes, so the source archive would not match the program:\n${changed}`);
  const commit = git('rev-parse', 'HEAD');

  const out = path.join(root, 'release', version);
  if (fs.existsSync(out)) throw new Error(`${out} already exists. Move it away or raise the version in package.json.`);
  node('scripts/build.ts', '--require-helper');
  const folder = path.join(out, 'Paperwright');
  node('scripts/package-win.ts', folder);

  run(compiler, ['/Qp', `/DAppVersion=${version}`, `/DSourceFolder=${folder}`, `/DOutputFolder=${out}`, path.join(root, 'packaging', 'windows', 'paperwright.iss')]);
  // Windows' own tar writes zip files.
  run(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe'), ['-a', '-c', '-f', path.join(out, `Paperwright-${version}-portable.zip`), '-C', out, 'Paperwright']);
  run('git', ['archive', '--format=zip', `--prefix=paperwright-${version}/`, '-o', path.join(out, `Paperwright-${version}-source.zip`), commit]);

  const files = [`Paperwright-Setup-${version}.exe`, `Paperwright-${version}-portable.zip`, `Paperwright-${version}-source.zip`];
  const sums = files.map((f) => `${crypto.createHash('sha256').update(fs.readFileSync(path.join(out, f))).digest('hex')}  ${f}`);
  fs.writeFileSync(path.join(out, 'SHA256SUMS.txt'), `${sums.join('\n')}\n`);
  console.log(`\nBuilt from commit ${commit} into ${out}\n${sums.join('\n')}`);
} catch (error) {
  console.error(`Making the installer failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
