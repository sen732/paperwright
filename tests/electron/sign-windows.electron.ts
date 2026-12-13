/**
 * Signing in the real application on Windows. The certificate (a PKCS#12 made by OpenSSL) is chosen in the Sign dialog, a wrong
 * password is refused, the right one signs, and the copy is saved through the REAL Windows "Save new PDF" file dialog, answered
 * through Windows UI Automation (win-dialog.ps1). The signed file is then checked by software that shares no code with
 * Paperwright: OpenSSL verifies the CMS signature over the file's signed byte ranges against the test root certificate, and qpdf
 * checks the structure. pdfsig (poppler) is not available on Windows (the Windows poppler build has no NSS), so it is not used
 * here. A restarted application lists the signature, intact.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { makePki, type Pki } from '../support/signing-fixtures';
import { buildPdf, helvetica } from '../support/text-edit-fixtures';
import { answerDialog, button, capture, closeApp, findTool, launch, openFile, qpdfCheck, sha, suite, textOf, type Running } from './windows-support';

const openssl = findTool('openssl', ['C:\\Program Files\\Git\\usr\\bin', 'C:\\Program Files\\Git\\ucrt64\\bin', 'C:\\Program Files\\Git\\mingw64\\bin']);
const windowsOnly = process.platform !== 'win32' ? { skip: 'SKIPPED: drives the native Windows save dialog (Windows only)' } : !openssl ? { skip: 'SKIPPED: openssl not found (Git for Windows ships one)' } : suite;

/** OpenSSL's verdict on the file's signature: the signed bytes are the two ranges /ByteRange names, the CMS is in /Contents. */
function opensslVerify(file: string, caPem: string): { status: number; detail: string; byteRange: number[]; length: number } {
  const bytes = fs.readFileSync(file);
  const text = bytes.toString('latin1');
  const m = /\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/.exec(text);
  assert.ok(m, 'the file has a /ByteRange');
  const [a, b, c, d] = m.slice(1).map(Number) as [number, number, number, number];
  const hex = /<([0-9a-fA-F]+)>/.exec(text.slice(a + b, c));
  assert.ok(hex, 'the gap between the ranges holds the hex /Contents');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-win-sigcheck-'));
  try {
    fs.writeFileSync(path.join(dir, 'sig.der'), Buffer.from((hex[1] as string).replace(/(00)+$/, ''), 'hex'));
    fs.writeFileSync(path.join(dir, 'signed.bin'), Buffer.concat([bytes.subarray(a, a + b), bytes.subarray(c, c + d)]));
    fs.writeFileSync(path.join(dir, 'ca.pem'), caPem);
    const r = spawnSync(openssl as string, ['cms', '-verify', '-inform', 'DER', '-in', 'sig.der', '-content', 'signed.bin', '-binary', '-CAfile', 'ca.pem', '-purpose', 'any', '-out', 'verified.bin'], { cwd: dir, encoding: 'utf8' });
    return { status: r.status ?? -1, detail: `${r.stdout}${r.stderr}`, byteRange: [a, b, c, d], length: bytes.length };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('real Electron on Windows: sign a document, save through the Windows file dialog', windowsOnly, () => {
  let dir: string;
  let pki: Pki;
  let run: Running | undefined;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-win-sign-'));
    pki = makePki();
  });
  after(async () => {
    await closeApp(run);
    pki?.cleanup();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('Sign invisibly: wrong password refused, right one signs; OpenSSL verifies the whole-file signature; the original is untouched', async () => {
    const file = path.join(dir, 'pw-acceptance-to-sign.pdf');
    const started = Date.now();
    fs.writeFileSync(file, await buildPdf([{ content: 'BT /F1 14 Tf 72 700 Td (Agreement text) Tj ET', fonts: [helvetica()] }, { content: 'BT /F1 14 Tf 72 700 Td (Page two) Tj ET', fonts: [helvetica()] }]));
    const originalHash = sha(file);
    const out = path.join(dir, 'signed copy.pdf');
    run = await launch();
    const pid = run.app.process().pid as number;
    try {
      await capture(run, 'sign-invisibly', async () => {
        const r = run as Running;
        await openFile(r, file, 1);
        await button(r.window, 'Sign invisibly…').click();
        const dialog = r.window.getByTestId('sign-dialog');
        await dialog.getByLabel('Certificate file').setInputFiles({ name: 'alice.p12', mimeType: 'application/x-pkcs12', buffer: Buffer.from(pki.alice.p12) });
        await dialog.getByLabel('Certificate password').click();
        await r.window.keyboard.type('wrong-password-xyz');
        await dialog.getByLabel('Reason').click();
        await r.window.keyboard.type('I agree');
        await dialog.getByRole('button', { name: 'Sign and save a copy…' }).click();
        await dialog.getByRole('alert').getByText('was not accepted').waitFor({ timeout: 20_000 });
        await dialog.getByLabel('Certificate password').fill('');
        await dialog.getByLabel('Certificate password').click();
        await r.window.keyboard.type(pki.alice.p12Password);
        // The click opens the real Windows save dialog; it is answered through UI Automation.
        const saving = answerDialog(pid, 'Save new PDF', { fileName: out, timeoutMs: 30_000 });
        await dialog.getByRole('button', { name: 'Sign and save a copy…' }).click();
        const report = await saving;
        assert.equal(report.code, 0, `the Windows save dialog was answered: ${JSON.stringify(report)}`);
        await r.window.waitForFunction(() => document.querySelectorAll('.pw-tab').length === 2, undefined, { timeout: 30_000 });
        await button(r.window, 'Signatures (1)…').waitFor({ timeout: 30_000 });
        assert.deepEqual(r.problems, []);
      });
    } finally {
      await closeApp(run);
      run = undefined;
    }
    assert.equal(sha(file), originalHash, 'the original file was not touched');
    if (!fs.existsSync(out)) {
      // Had the dialog ignored the typed name, the copy went to its default place under its default name: remove that copy of
      // this test's own file (and only if it was written during this test), then fail.
      const stray = path.join(os.homedir(), 'Downloads', 'pw-acceptance-to-sign (signed).pdf');
      if (fs.existsSync(stray) && fs.statSync(stray).mtimeMs >= started) fs.rmSync(stray);
      assert.fail('the signed copy was not written where the file dialog was told');
    }
    const v = opensslVerify(out, pki.caCertPem);
    assert.equal(v.status, 0, `OpenSSL verifies the signature: ${v.detail}`);
    const [a, b, c, d] = v.byteRange as [number, number, number, number];
    assert.equal(a, 0, 'the signed range starts at the first byte');
    assert.equal(c + d, v.length, 'the signed range runs to the last byte (nothing was added after signing)');
    assert.ok(b < c, 'the ranges leave out only the signature itself');
    qpdfCheck(out);
    assert.match(textOf(out, 1), /Agreement text/);
    assert.match(textOf(out, 2), /Page two/);

    // A restarted application lists the signature and says it is intact.
    run = await launch();
    try {
      await capture(run, 'sign-reopen', async () => {
        const r = run as Running;
        await openFile(r, out, 1);
        await button(r.window, 'Signatures (1)…').click();
        const list = r.window.getByTestId('signatures-dialog');
        await list.getByText('Intact, but the signer is not trusted').waitFor({ timeout: 30_000 });
        await list.getByText('Alice Example').first().waitFor();
        assert.deepEqual(r.problems, []);
      });
    } finally {
      await closeApp(run);
      run = undefined;
    }
  });
});
