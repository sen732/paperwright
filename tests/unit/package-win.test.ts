import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { NtExecutable, NtExecutableResource, Resource } from 'resedit';
import { brandExecutable, windowsVersion } from '../../scripts/exe-resources';
import { assemblePackage, copyOcr, npmLicenceTexts } from '../../scripts/package-win-lib';
import { importedDlls } from '../../scripts/pe-imports';

const repo = path.resolve(import.meta.dirname, '..', '..');

/** A minimal 64-bit Windows program whose import table names these libraries. */
function fakeProgram(dlls: string[]): Uint8Array {
  const b = Buffer.alloc(0x400);
  b.write('MZ', 0, 'latin1');
  b.writeUInt32LE(0x40, 0x3c);
  b.write('PE\0\0', 0x40, 'latin1');
  b.writeUInt16LE(1, 0x46); // one section
  b.writeUInt16LE(240, 0x54); // optional header size
  b.writeUInt16LE(0x20b, 0x58);
  b.writeUInt32LE(16, 0x58 + 108);
  if (dlls.length > 0) b.writeUInt32LE(0x1000, 0x58 + 112 + 8);
  const section = 0x58 + 240;
  b.writeUInt32LE(0x1000, section + 12);
  b.writeUInt32LE(0x200, section + 16);
  b.writeUInt32LE(0x200, section + 20);
  dlls.forEach((name, i) => {
    b.writeUInt32LE(0x1100 + i * 32, 0x200 + i * 20 + 12);
    b.write(`${name}\0`, 0x300 + i * 32, 'latin1');
  });
  return b;
}

let tmp: string;
let root: string;
let electronDist: string;
let distDir: string;
let helperDir: string;

function write(file: string, content: string | Uint8Array): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-pack-'));
  root = path.join(tmp, 'repo');
  electronDist = path.join(tmp, 'electron-dist');
  distDir = path.join(root, 'dist');
  helperDir = path.join(distDir, 'native');
  write(path.join(root, 'package.json'), JSON.stringify({ name: 'paperwright', version: '9.9.9', description: 'd' }));
  write(path.join(root, 'LICENSE'), 'our licence');
  write(path.join(root, 'package-lock.json'), JSON.stringify({ packages: { '': {}, 'node_modules/react': { version: '1.0.0', license: 'MIT' }, 'node_modules/tool': { version: '2.0.0', dev: true } } }));
  write(path.join(root, 'node_modules', 'react', 'LICENSE'), 'react licence');
  write(path.join(root, 'packaging', 'windows', 'ocr-licences', 'README.txt'), 'ocr notices');
  write(path.join(root, 'docs', 'THIRD-PARTY.md'), 'third party');
  write(path.join(root, 'THIRD-PARTY-LICENSES.txt'), 'all texts');
  write(path.join(root, 'native', 'pw-replace', 'LICENSING.md'), 'helper licence notes');
  write(path.join(electronDist, 'electron.exe'), 'ELECTRON');
  write(path.join(electronDist, 'electron_wer.dll'), 'WER');
  write(path.join(electronDist, 'LICENSE'), 'electron licence');
  write(path.join(electronDist, 'LICENSES.chromium.html'), '<html/>');
  write(path.join(electronDist, 'resources', 'default_app.asar'), 'default');
  write(path.join(distDir, 'main', 'main.mjs'), 'main');
  write(path.join(distDir, 'preload', 'preload.cjs'), 'preload');
  write(path.join(distDir, 'renderer', 'index.html'), 'html');
  write(path.join(distDir, 'renderer', 'app.js'), 'js');
  write(path.join(distDir, 'renderer', 'app.js.map'), 'map');
  const exe = new Uint8Array(6000).fill(1);
  exe[0] = 0x4d;
  exe[1] = 0x5a;
  write(path.join(helperDir, 'pw-replace.exe'), exe);
  write(path.join(helperDir, 'pw-replace.exe.sha256'), `${crypto.createHash('sha256').update(exe).digest('hex')}  pw-replace.exe\n`);
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const input = (out: string) => ({ root, electronDist, distDir, helperDir, outDir: out });

describe('Windows package assembly', () => {
  it('produces the expected layout, with the helper verifying exactly as the app will verify it', () => {
    const out = path.join(tmp, 'out1');
    const r = assemblePackage(input(out));
    assert.equal(fs.readFileSync(r.executable, 'utf8'), 'ELECTRON');
    assert.equal(fs.existsSync(path.join(out, 'electron.exe')), false);
    assert.equal(fs.existsSync(path.join(out, 'resources', 'default_app.asar')), false, 'the default Electron app must not shadow ours');
    const pkg = JSON.parse(fs.readFileSync(path.join(out, 'resources', 'app', 'package.json'), 'utf8'));
    assert.deepEqual([pkg.main, pkg.version, pkg.type], ['dist/main/main.mjs', '9.9.9', 'module']);
    for (const f of ['dist/main/main.mjs', 'dist/preload/preload.cjs', 'dist/renderer/index.html']) assert.ok(fs.existsSync(path.join(out, 'resources', 'app', f)), f);
    assert.ok(fs.existsSync(path.join(out, 'resources', 'native', 'pw-replace.exe')));
    assert.ok(fs.existsSync(path.join(out, 'resources', 'native', 'pw-replace.exe.sha256')));
    for (const f of ['electron-LICENSE.txt', 'chromium-LICENSES.html', 'THIRD-PARTY.md', 'THIRD-PARTY-LICENSES.txt', 'pw-replace-LICENSING.md']) assert.ok(fs.existsSync(path.join(out, 'LICENSES', f)), f);
    assert.match(r.helperSha256, /^[0-9a-f]{64}$/);
    assert.equal(fs.readFileSync(path.join(out, 'Paperwright_wer.dll'), 'utf8'), 'WER', 'the crash helper is named after the program, or Windows does not load it');
    assert.equal(fs.existsSync(path.join(out, 'electron_wer.dll')), false);
    assert.equal(fs.existsSync(path.join(out, 'resources', 'app', 'dist', 'renderer', 'app.js.map')), false);
    assert.equal(fs.readFileSync(path.join(out, 'LICENSE.txt'), 'utf8'), 'our licence');
    const npm = fs.readFileSync(path.join(out, 'LICENSES', 'npm-packages.txt'), 'utf8');
    assert.match(npm, /react 1\.0\.0 \(MIT\)[\s\S]*react licence/);
    assert.doesNotMatch(npm, /tool/);
  });
  it('adds text recognition: the program, only the libraries it loads (followed through each), and every shipped language', () => {
    const tess = path.join(tmp, 'tess');
    write(path.join(tess, 'tesseract.exe'), fakeProgram(['libTesseract-5.dll', 'KERNEL32.dll']));
    write(path.join(tess, 'libtesseract-5.dll'), fakeProgram(['libpng16-16.dll']));
    write(path.join(tess, 'libpng16-16.dll'), fakeProgram(['libtesseract-5.dll']));
    write(path.join(tess, 'libcairo-2.dll'), fakeProgram([]));
    write(path.join(tess, 'text2image.exe'), fakeProgram(['libcairo-2.dll']));
    for (const l of ['eng', 'osd']) write(path.join(tess, 'tessdata', `${l}.traineddata`), `installed ${l}`);
    const more = path.join(tmp, 'more-tessdata');
    assert.throws(() => copyOcr(tess, [more, path.join(tess, 'tessdata')], path.join(tmp, 'ocr-fail')), /deu\.traineddata not found/);
    for (const l of ['eng', 'deu', 'fra']) write(path.join(more, `${l}.traineddata`), `extra ${l}`);
    const out = path.join(tmp, 'out-ocr');
    assemblePackage({ ...input(out), ocr: { tesseractDir: tess, tessdataDirs: [more, path.join(tess, 'tessdata')] } });
    const ocr = path.join(out, 'resources', 'ocr');
    assert.deepEqual(fs.readdirSync(ocr).sort(), ['libpng16-16.dll', 'libtesseract-5.dll', 'tessdata', 'tesseract.exe']);
    assert.deepEqual(fs.readdirSync(path.join(ocr, 'tessdata')).sort(), ['deu.traineddata', 'eng.traineddata', 'fra.traineddata', 'osd.traineddata']);
    assert.equal(fs.readFileSync(path.join(ocr, 'tessdata', 'eng.traineddata'), 'utf8'), 'extra eng');
    assert.ok(fs.existsSync(path.join(out, 'LICENSES', 'ocr', 'README.txt')));
    assert.throws(() => importedDlls(new Uint8Array(100)), /no MZ header/);
  });
  it('puts the icon and the version into a program file', () => {
    const file = path.join(tmp, 'branded.exe');
    fs.writeFileSync(file, Buffer.from(NtExecutable.createEmpty(false, false).generate()));
    brandExecutable(file, { icon: path.join(repo, 'packaging', 'windows', 'paperwright.ico'), version: '1.2.3' });
    const res = NtExecutableResource.from(NtExecutable.from(fs.readFileSync(file)));
    assert.equal(Resource.IconGroupEntry.fromEntries(res.entries)[0]!.icons.length, 9);
    const info = Resource.VersionInfo.fromEntries(res.entries)[0]!;
    assert.equal(info.getStringValues({ lang: 1033, codepage: 1200 }).ProductName, 'Paperwright');
    assert.deepEqual([info.fixedInfo.fileVersionMS, info.fixedInfo.fileVersionLS], [0x10002, 0x30000]);
    assert.deepEqual(windowsVersion('1.2.3-beta.1'), [1, 2, 3, 0]);
    assert.throws(() => windowsVersion('next'));
  });
  it('has a licence text for every package that is really part of the application, and refuses one without', () => {
    const real = npmLicenceTexts(repo);
    for (const name of ['pdfjs-dist', 'pdf-lib', 'react-dom', 'pako', 'tslib']) assert.match(real, new RegExp(`\\n${name} \\d`), name);
    assert.doesNotMatch(real, /\nsharp /);
    const lock = path.join(tmp, 'nolicence');
    write(path.join(lock, 'package-lock.json'), JSON.stringify({ packages: { 'node_modules/x': { version: '1' } } }));
    assert.throws(() => npmLicenceTexts(lock), /No licence text found for x/);
  });
  it('refuses to package a missing, corrupted or mismatched helper', () => {
    const bad = path.join(tmp, 'badhelper');
    assert.throws(() => assemblePackage({ ...input(path.join(tmp, 'out2')), helperDir: bad }), /native helper is not usable/);
    write(path.join(bad, 'pw-replace.exe'), Uint8Array.from({ length: 6000 }, (_, i) => (i === 0 ? 0x4d : i === 1 ? 0x5a : 3)));
    write(path.join(bad, 'pw-replace.exe.sha256'), `${'a'.repeat(64)}\n`);
    assert.throws(() => assemblePackage({ ...input(path.join(tmp, 'out3')), helperDir: bad }), /checksum does not match/);
    assert.equal(fs.existsSync(path.join(tmp, 'out3')), false, 'nothing is created when the check fails');
  });
  it('refuses missing build output, a missing Electron runtime, and an existing output folder', () => {
    assert.throws(() => assemblePackage({ ...input(path.join(tmp, 'out4')), distDir: path.join(tmp, 'nodist') }), /Build output/);
    assert.throws(() => assemblePackage({ ...input(path.join(tmp, 'out5')), electronDist: path.join(tmp, 'noelectron') }), /electron\.exe/);
    assert.throws(() => assemblePackage(input(path.join(tmp, 'out1'))), /already exists/);
  });
});
