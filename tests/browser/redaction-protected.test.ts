/** Redaction of a password protected document: the saved file stays protected, and decrypted it no longer holds the removed words. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import type { Page } from 'playwright';
import { encryptDocument } from '../../src/engine/security/document';
import { assertUnrecoverable } from '../support/recovery';
import { buildPdf, helvetica } from '../support/text-edit-fixtures';
import { button, expectDirty, onDisk, openEditorApp, useHarness, waitForThumbs, writeDoc } from './editor-app';
import { startHarness, waitForPageRendered, type Harness } from './harness';

let h: Harness;
before(async () => {
  h = await startHarness();
  useHarness(h);
});
after(async () => {
  await h?.close();
});
const pageBox = (page: Page) => page.locator('.pw-page-host:not([hidden]) .pw-page[data-page="1"]');
const qpdf = (args: string[], bytes: Uint8Array): { status: number | null; out: Buffer } => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-rp-'));
  try {
    const file = path.join(dir, 'in.pdf');
    const out = path.join(dir, 'out.pdf');
    fs.writeFileSync(file, bytes);
    const check = args.some((a) => a === '--is-encrypted' || a === '--requires-password');
    const r = spawnSync('qpdf', [...args.map((a) => (a === '@' ? file : a)), ...(check ? [] : [out])], { encoding: 'utf8' });
    return { status: r.status, out: fs.existsSync(out) ? fs.readFileSync(out) : Buffer.alloc(0) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

describe('redaction of a protected document', () => {
  it('apply and save: still protected with the same passwords, and the words are not in the decrypted file', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const doc = await PDFDocument.load(await buildPdf([{ content: 'BT /F1 14 Tf 72 700 Td (Account QUOKKAHAT73 here.) Tj ET\nBT /F1 14 Tf 72 650 Td (Second line stays.) Tj ET', fonts: [helvetica()] }]));
      await encryptDocument(doc, { userPassword: 'letmein', ownerPassword: 'boss', permissions: {} });
      const file = writeDoc('locked-redact.pdf', await doc.save({ useObjectStreams: false, updateFieldAppearances: false }));
      bridge.nextOpen = [file];
      await page.getByRole('button', { name: 'Open', exact: true }).click();
      const dialog = page.getByTestId('password-dialog');
      await dialog.waitFor();
      await dialog.getByLabel('Password').fill('letmein');
      await dialog.getByRole('button', { name: 'Open', exact: true }).click();
      await waitForThumbs(page, 1);
      await waitForPageRendered(page, 1);
      if ((await page.getByTestId('comment-bar').count()) === 0) await button(page, 'Comment').click();
      await button(page, 'Redact area').click();
      await page.waitForSelector('.pw-page-host:not([hidden]) .pw-annotlayer');
      const rect = (await pageBox(page).boundingBox())!;
      const s = rect.width / 612;
      await page.mouse.move(rect.x + 70 * s, rect.y + 78 * s);
      await page.mouse.down();
      await page.mouse.move(rect.x + 120 * s, rect.y + 90 * s, { steps: 4 });
      await page.mouse.move(rect.x + 200 * s, rect.y + 98 * s, { steps: 4 });
      await page.mouse.up();
      await page.waitForSelector('.pw-redact-mark');
      await button(page, 'Apply redactions (1)').click();
      await expectDirty(page, true);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const saved = await onDisk(file);
      assert.equal(qpdf(['--is-encrypted', '@'], saved).status, 0, 'the saved file is still encrypted');
      assert.equal(qpdf(['--requires-password', '@'], saved).status, 0 /* 0 = a password is required */, 'a password is needed to read it');
      // With the user password it opens; the decrypted file holds no trace of the removed words.
      const decrypted = qpdf(['--password=letmein', '--decrypt', '@'], saved);
      assert.equal(decrypted.status === 0 || decrypted.status === 3, true);
      await assertUnrecoverable(new Uint8Array(decrypted.out), 'QUOKKAHAT73', 'protected document after redaction');
      assert.ok(Buffer.from(decrypted.out).length > 100);
      // The owner password still decrypts it too (the original passwords were preserved).
      const owner = qpdf(['--password=boss', '--decrypt', '@'], saved);
      assert.equal(owner.status === 0 || owner.status === 3, true);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});
