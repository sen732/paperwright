/** Protecting for recipient certificates and opening such a file, in the application. Experimental feature: nothing outside Paperwright and OpenSSL reads these files. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { decryptBytesWithCertificate, encryptionKind } from '../../src/engine/security/document';
import { readPkcs12 } from '../../src/engine/signature/pkcs12';
import { makePki, type Pki } from '../support/signing-fixtures';
import { cleanup, makeRecipient, type Recipient } from '../support/recipients';
import { buildPdf, helvetica } from '../support/text-edit-fixtures';
import { button, expectDirty, onDisk, openEditorApp, openOnDisk, pickThumb, useHarness, waitForThumbs, writeDoc } from './editor-app';
import { startHarness, waitForPageRendered, type Harness } from './harness';

let h: Harness;
let pki: Pki;
const alice = makeRecipient('Alice Recipient');
const bob = makeRecipient('Bob Recipient');
const mallory = makeRecipient('Mallory Outsider');
before(async () => {
  h = await startHarness();
  useHarness(h);
  pki = makePki();
});
after(async () => {
  await h?.close();
  pki?.cleanup();
  cleanup(alice, bob, mallory);
});

const plain = () => buildPdf([{ content: 'BT /F1 14 Tf 72 700 Td (Recipients only) Tj ET', fonts: [helvetica()] }, { content: 'BT /F1 14 Tf 72 700 Td (Page two) Tj ET', fonts: [helvetica()] }]);
const pdftotext = (bytes: Uint8Array): { status: number | null; stdout: string } => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-cert-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.pdf'), bytes);
    const r = spawnSync('pdftotext', [path.join(dir, 'a.pdf'), '-'], { encoding: 'utf8' });
    return { status: r.status, stdout: r.stdout };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};
const creds = (r: Recipient) => readPkcs12(r.p12, r.p12Password);
const p12File = (name: string, r: Recipient): string => {
  const f = path.join(h.tmpDir, name);
  fs.writeFileSync(f, r.p12);
  return f;
};

describe('protecting for certificates in the application', () => {
  it('protects for two recipients (refusing a certificate that cannot be used), saves, and each recipient opens the saved file', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('plain.pdf', await plain());
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      if ((await page.getByTestId('comment-bar').count()) === 0) await button(page, 'Comment').click();
      await button(page, 'Protect…').click();
      const dialog = page.getByTestId('protect-dialog');
      await dialog.getByLabel('Protect with').selectOption('certificates');
      const ecc = path.join(h.tmpDir, 'ecc.pem');
      fs.writeFileSync(ecc, pki.bobEc.certPem);
      await dialog.getByLabel('Recipient certificates').setInputFiles([ecc]);
      await dialog.getByText('does not hold an RSA key').waitFor();
      assert.equal(await button(page, 'Protect').isDisabled(), true, 'an unusable certificate blocks protecting');
      await dialog.getByRole('button', { name: 'Remove Bob Elliptic' }).click();
      assert.equal(await button(page, 'Protect').isDisabled(), true, 'no recipients yet');
      await dialog.getByLabel('Recipient certificates').setInputFiles([alice.certPem, bob.certPem]);
      await dialog.getByTestId('recipient-list').getByText('Alice Recipient').waitFor();
      await dialog.getByTestId('recipient-list').getByText('Bob Recipient').waitFor();
      await dialog.getByLabel('Printing', { exact: true }).uncheck();
      await button(page, 'Protect').click();
      await expectDirty(page, true);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const saved = await onDisk(file);
      assert.equal(await encryptionKind(saved), 'certificate');
      assert.notEqual(pdftotext(saved).stdout.includes('Recipients only'), true, 'the text is not readable');
      for (const r of [alice, bob]) {
        const open = await decryptBytesWithCertificate(saved, await creds(r));
        assert.match(pdftotext(open.bytes).stdout, /Recipients only/);
        assert.equal(open.permissions.print, false);
      }
      await assert.rejects(decryptBytesWithCertificate(saved, await creds(mallory)), /not one of the recipients/);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('opening asks for the certificate file: a wrong password and an outsider are refused with a reason; a recipient opens it, and saving keeps the same recipients', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      // Make a certificate-protected file with the engine.
      const { encryptDocumentForCertificates } = await import('../../src/engine/security/document');
      const { PDFDocument } = await import('pdf-lib');
      const doc = await PDFDocument.load(await plain(), { updateMetadata: false });
      await encryptDocumentForCertificates(doc, { recipients: [alice.certificate, bob.certificate] });
      const original = await doc.save({ useObjectStreams: false, addDefaultPage: false, updateFieldAppearances: false });
      const file = writeDoc('for-recipients.pdf', original);
      bridge.nextOpen = [file];
      await page.getByRole('button', { name: 'Open', exact: true }).click();
      const dialog = page.getByTestId('certificate-dialog');
      await dialog.waitFor();
      assert.equal(await page.getByTestId('password-dialog').count(), 0, 'it is not asked as a password');
      await dialog.getByLabel('Certificate file').setInputFiles(p12File('alice.p12', alice));
      await dialog.getByLabel('Certificate password').fill('wrong');
      await dialog.getByRole('button', { name: 'Open', exact: true }).click();
      const again = page.getByTestId('certificate-dialog');
      await again.getByRole('alert').waitFor();
      await again.getByLabel('Certificate file').setInputFiles(p12File('mallory.p12', mallory));
      await again.getByLabel('Certificate password').fill('pw');
      await again.getByRole('button', { name: 'Open', exact: true }).click();
      await page.getByTestId('certificate-dialog').getByText('not one of the recipients').waitFor();
      await page.getByTestId('certificate-dialog').getByLabel('Certificate file').setInputFiles(p12File('bob.p12', bob));
      await page.getByTestId('certificate-dialog').getByLabel('Certificate password').fill('pw');
      await page.getByTestId('certificate-dialog').getByRole('button', { name: 'Open', exact: true }).click();
      await waitForThumbs(page, 2);
      await waitForPageRendered(page, 1);
      assert.match(await page.locator('.pw-notice').first().innerText(), /protected for specific certificates/);
      await pickThumb(page, 1);
      await button(page, 'Rotate ⟳').click();
      await expectDirty(page, true);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const saved = await onDisk(file);
      assert.equal(await encryptionKind(saved), 'certificate');
      for (const r of [alice, bob]) assert.match(pdftotext((await decryptBytesWithCertificate(saved, await creds(r))).bytes).stdout, /Recipients only/);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});
