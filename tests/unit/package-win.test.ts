import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { assemblePackage } from '../../scripts/package-win-lib';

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
  write(path.join(root, 'docs', 'THIRD-PARTY.md'), 'third party');
  write(path.join(root, 'native', 'pw-replace', 'LICENSING.md'), 'helper licence notes');
  write(path.join(electronDist, 'electron.exe'), 'ELECTRON');
  write(path.join(electronDist, 'LICENSE'), 'electron licence');
  write(path.join(electronDist, 'LICENSES.chromium.html'), '<html/>');
  write(path.join(electronDist, 'resources', 'default_app.asar'), 'default');
  write(path.join(distDir, 'main', 'main.mjs'), 'main');
  write(path.join(distDir, 'preload', 'preload.cjs'), 'preload');
  write(path.join(distDir, 'renderer', 'index.html'), 'html');
  write(path.join(distDir, 'renderer', 'app.js'), 'js');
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
    for (const f of ['electron-LICENSE.txt', 'chromium-LICENSES.html', 'THIRD-PARTY.md', 'pw-replace-LICENSING.md']) assert.ok(fs.existsSync(path.join(out, 'LICENSES', f)), f);
    assert.match(r.helperSha256, /^[0-9a-f]{64}$/);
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
