/** Digital signatures in the application: checking them, trusting certificates, signing, and editing signed files. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import type { Page } from 'playwright';
import { encryptDocument } from '../../src/engine/security/document';
import { buildPdf, helvetica } from '../support/text-edit-fixtures';
import { makePki, signWithOpenSsl, unsignedPdfWithPlaceholder, type Pki } from '../support/signing-fixtures';
import { button, expectDirty, onDisk, openEditorApp, openOnDisk, pickThumb, useHarness, waitForThumbs, writeDoc } from './editor-app';
import { startHarness, waitForPageRendered, waitForTabCount, type Harness } from './harness';

let h: Harness;
let pki: Pki;
before(async () => {
  h = await startHarness();
  useHarness(h);
  pki = makePki();
});
after(async () => {
  await h?.close();
  pki?.cleanup();
});

const pageBox = (page: Page) => page.locator('.pw-page-host:not([hidden]) .pw-page[data-page="1"]');
async function dragBox(page: Page, x: number, y: number, w: number, h2: number): Promise<void> {
  const r = (await pageBox(page).boundingBox())!;
  const s = r.width / 612;
  await page.mouse.move(r.x + x * s, r.y + y * s);
  await page.mouse.down();
  await page.mouse.move(r.x + (x + w / 2) * s, r.y + (y + h2 / 2) * s, { steps: 4 });
  await page.mouse.move(r.x + (x + w) * s, r.y + (y + h2) * s, { steps: 4 });
  await page.mouse.up();
}
const plain = () => buildPdf([{ content: 'BT /F1 14 Tf 72 700 Td (Agreement text) Tj ET', fonts: [helvetica()] }, { content: 'BT /F1 14 Tf 72 700 Td (Page two) Tj ET', fonts: [helvetica()] }]);
const pdfsig = (bytes: Uint8Array): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-sigui-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.pdf'), bytes);
    const r = spawnSync('pdfsig', [path.join(dir, 'a.pdf')], { encoding: 'utf8' });
    return `${r.stdout}${r.stderr}`;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};
async function dismissNotice(page: Page): Promise<void> {
  const close = page.locator('.pw-notice button');
  if ((await close.count()) > 0) await close.first().click();
}

describe('digital signatures in the application', () => {
  it('shows the signatures of a signed file; trusting the issuing certificate turns "not trusted" into "valid"', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const signed = signWithOpenSsl(pki, pki.alice, unsignedPdfWithPlaceholder());
      const file = writeDoc('signed-by-openssl.pdf', signed);
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await button(page, 'Signatures (1)…').waitFor();
      await button(page, 'Signatures (1)…').click();
      const dialog = page.getByTestId('signatures-dialog');
      await dialog.getByText('Intact, but the signer is not trusted').waitFor();
      await dialog.getByText('Alice Example').first().waitFor();
      await dialog.getByText('Details and limits').click();
      await dialog.getByText('Whether the certificate was revoked is not checked').waitFor();
      const caFile = path.join(h.tmpDir, 'root.pem');
      fs.writeFileSync(caFile, pki.caCertPem);
      await dialog.getByLabel('Certificate to trust').setInputFiles(caFile);
      await dialog.getByText('Chains to a certificate you trust').first().waitFor();
      const checks = dialog.getByTestId('signature-checks');
      await checks.getByText('Revocation: not checked').waitFor();
      await checks.getByText('Cryptographic signature: correct').waitFor();
      await checks.getByText('Timestamp: none').waitFor();
      await checks.getByText('not a certifying signature').waitFor();
      await checks.getByText('Changes after signing: none').waitFor();
      assert.equal(await dialog.getByText('Intact and signer trusted (revocation not checked)').count(), 1, 'never plain "valid" while revocation is unknown');
      assert.equal(await dialog.locator('li[data-verdict="valid"]').count(), 1);
      // A file that is not a certificate is refused.
      const junk = path.join(h.tmpDir, 'junk.pem');
      fs.writeFileSync(junk, 'nothing');
      await dialog.getByLabel('Certificate to trust').setInputFiles(junk);
      await dialog.getByText('That file is not a certificate.').waitFor();
      // Validation data: the long-term-validation line is there, and a file that is none of the three kinds is refused.
      await checks.getByTestId('validation-data').getByText(/independently verified: no/).waitFor();
      await dialog.getByLabel('Validation data files').setInputFiles(junk);
      await dialog.getByText('None of the chosen files is a certificate, an OCSP response or a revocation list').waitFor();
      await dialog.getByRole('button', { name: 'Stop trusting Paperwright Test Root' }).click();
      await dialog.getByText('Intact, but the signer is not trusted').waitFor();
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('a signed document is read-only, so its signatures cannot be broken by an edit; the edit buttons are off', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('signed-edit.pdf', signWithOpenSsl(pki, pki.alice, unsignedPdfWithPlaceholder()));
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await button(page, 'Signatures (1)…').waitFor();
      assert.equal(await button(page, 'Rotate ⟳').isDisabled(), true);
      assert.equal(await button(page, 'Sign…').isDisabled(), true, 'a drag-box signature needs an editable page');
      assert.equal(await button(page, 'Sign invisibly…').isDisabled(), false, 'adding a signature keeps the earlier ones');
      assert.equal(await onDisk(file).then((b) => b.length > 0), true);
    } finally {
      await app.close();
    }
  });

  it('Sign invisibly: a wrong certificate password is refused in the dialog; the right one writes a signed copy that pdfsig accepts and leaves the original alone', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const logs: string[] = [];
      page.on('console', (m) => logs.push(m.text()));
      const original = await plain();
      const file = writeDoc('to-sign.pdf', original);
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await button(page, 'Sign invisibly…').click();
      const dialog = page.getByTestId('sign-dialog');
      await dialog.getByLabel('Certificate file').setInputFiles({ name: 'alice.p12', mimeType: 'application/x-pkcs12', buffer: Buffer.from(pki.alice.p12) });
      await dialog.getByLabel('Certificate password').fill('wrong-password-xyz');
      await dialog.getByLabel('Reason').fill('I agree');
      await dialog.getByRole('button', { name: 'Sign and save a copy…' }).click();
      await dialog.getByRole('alert').getByText('was not accepted').waitFor();
      await dialog.getByLabel('Certificate password').fill(pki.alice.p12Password);
      const out = path.join(h.tmpDir, 'signed-copy.pdf');
      bridge.nextSave = out;
      await dialog.getByRole('button', { name: 'Sign and save a copy…' }).click();
      await waitForTabCount(page, 2);
      const signed = await onDisk(out);
      assert.match(pdfsig(signed), /Signature is Valid/);
      assert.match(pdfsig(signed), /Signer Certificate Common Name: Alice Example/);
      assert.deepEqual(await onDisk(file), original, 'the original file was not touched');
      assert.ok(!logs.join('\n').includes(pki.alice.p12Password) && !logs.join('\n').includes('wrong-password-xyz'), 'no password in the console');
      // The new tab lists its own signature.
      await button(page, 'Signatures (1)…').waitFor();
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('Sign…: drag a box, sign with a PEM key and certificate; the signature is visible on the page and valid', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('visible-sign.pdf', await plain());
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await button(page, 'Sign…').click();
      await page.waitForSelector('.pw-page-host:not([hidden]) .pw-annotlayer');
      await dragBox(page, 100, 150, 220, 60);
      const dialog = page.getByTestId('sign-dialog');
      await dialog.getByText('The signature box is on page 1').waitFor();
      const key = path.join(h.tmpDir, 'alice-key.pem');
      const cert = path.join(h.tmpDir, 'alice-cert.pem');
      fs.writeFileSync(key, pki.alice.keyPem);
      fs.writeFileSync(cert, pki.alice.certPem + pki.alice.chainPem.join(''));
      await dialog.getByLabel('Certificate file').setInputFiles([key, cert]);
      await dialog.getByLabel('Location').fill('Manila');
      const out = path.join(h.tmpDir, 'visible-signed.pdf');
      bridge.nextSave = out;
      await dialog.getByRole('button', { name: 'Sign and save a copy…' }).click();
      await waitForTabCount(page, 2);
      const signed = await onDisk(out);
      const sig = pdfsig(signed);
      assert.match(sig, /Signature is Valid/);
      const doc = await PDFDocument.load(signed);
      assert.equal(doc.getPageCount(), 2);
      assert.match(new TextDecoder('latin1').decode(signed), /\/Rect \[100(\.00)? /);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('a password protected document cannot be signed: the buttons are off and say why', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const doc = await PDFDocument.load(await plain());
      await encryptDocument(doc, { userPassword: 'letmein', ownerPassword: 'boss', permissions: {} });
      const file = writeDoc('locked-sign.pdf', await doc.save({ useObjectStreams: false, updateFieldAppearances: false }));
      bridge.nextOpen = [file];
      await page.getByRole('button', { name: 'Open', exact: true }).click();
      const dialog = page.getByTestId('password-dialog');
      await dialog.waitFor();
      await dialog.getByLabel('Password').fill('letmein');
      await dialog.getByRole('button', { name: 'Open', exact: true }).click();
      await waitForPageRendered(page, 1);
      const invisible = button(page, 'Sign invisibly…');
      assert.equal(await invisible.isDisabled(), true);
      assert.match((await invisible.getAttribute('title')) ?? '', /password protected/);
      assert.equal(await button(page, 'Sign…').isDisabled(), true);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('a file signed twice shows both signatures, and the earlier one is not reported as changed', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const first = signWithOpenSsl(pki, pki.alice, unsignedPdfWithPlaceholder());
      const file = writeDoc('twice.pdf', first);
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await dismissNotice(page);
      await button(page, 'Signatures (1)…').waitFor();
      // Sign it a second time: the copy then lists two signatures and the certify choice is not offered.
      await button(page, 'Sign invisibly…').click();
      const dialog = page.getByTestId('sign-dialog');
      assert.equal(await dialog.getByLabel('Certify').count(), 0, 'only a first signature can certify');
      await dialog.getByLabel('Certificate file').setInputFiles({ name: 'bob.p12', mimeType: 'application/x-pkcs12', buffer: Buffer.from(pki.bobEc.p12) });
      await dialog.getByLabel('Certificate password').fill(pki.bobEc.p12Password);
      const out = path.join(h.tmpDir, 'twice-signed.pdf');
      bridge.nextSave = out;
      await dialog.getByRole('button', { name: 'Sign and save a copy…' }).click();
      await waitForTabCount(page, 2);
      await button(page, 'Signatures (2)…').waitFor();
      await button(page, 'Signatures (2)…').click();
      const list = page.getByTestId('signatures-dialog');
      await list.getByText('Alice Example').first().waitFor();
      await list.getByText('Bob Elliptic').first().waitFor();
      assert.equal(await list.locator('li[data-verdict="valid-untrusted"]').count(), 2);
      assert.equal(await list.getByText('Document changed after signing').count(), 0, 'adding a signature does not make the earlier one "changed"');
      assert.equal((pdfsig(await onDisk(out)).match(/Signature is Valid/g) ?? []).length, 2);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});
void waitForThumbs;
