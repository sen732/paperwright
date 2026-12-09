/** Password protection in the application: asking for the password on opening, saving protected again, protecting a plain document. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { encryptDocument } from '../../src/engine/security/document';
import { buildPdf, helvetica } from '../support/text-edit-fixtures';
import { button, expectDirty, onDisk, openEditorApp, openOnDisk, pickThumb, useHarness, waitForThumbs, writeDoc } from './editor-app';
import { startHarness, waitForPageRendered, type Harness } from './harness';

let h: Harness;
before(async () => {
  h = await startHarness();
  useHarness(h);
});
after(async () => {
  await h?.close();
});

const plain = () => buildPdf([{ content: 'BT /F1 14 Tf 72 700 Td (Quarterly secrets) Tj ET', fonts: [helvetica()] }, { content: 'BT /F1 14 Tf 72 700 Td (Page two) Tj ET', fonts: [helvetica()] }]);
const tool = (cmd: string, args: string[], bytes: Uint8Array) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-prot-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.pdf'), bytes);
    return spawnSync(cmd, [...args.map((a) => (a === '@' ? path.join(dir, 'a.pdf') : a))], { encoding: 'utf8' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

describe('password protection in the application', () => {
  it('asks for the password (a wrong one is refused), opens the file, and saving keeps it protected', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const doc = await PDFDocument.load(await plain());
      await encryptDocument(doc, { userPassword: 'letmein', ownerPassword: 'boss', permissions: { print: false } });
      const file = writeDoc('locked.pdf', await doc.save({ useObjectStreams: false, updateFieldAppearances: false }));
      bridge.nextOpen = [file];
      await page.getByRole('button', { name: 'Open', exact: true }).click();
      const dialog = page.getByTestId('password-dialog');
      await dialog.waitFor();
      await dialog.getByLabel('Password').fill('wrong');
      await dialog.getByRole('button', { name: 'Open', exact: true }).click();
      await dialog.getByText('was not accepted').waitFor();
      await dialog.getByLabel('Password').fill('letmein');
      await dialog.getByRole('button', { name: 'Open', exact: true }).click();
      await waitForThumbs(page, 2);
      await waitForPageRendered(page, 1);
      assert.match(await page.locator('.pw-notice').first().innerText(), /password protected/);
      // Make an edit (rotate page 1) and save.
      await pickThumb(page, 1);
      await button(page, 'Rotate ⟳').click();
      await expectDirty(page, true);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const saved = await onDisk(file);
      assert.notEqual(tool('pdftotext', ['@', '-'], saved).status, 0, 'cannot be read without the password');
      const ok = tool('pdftotext', ['-upw', 'letmein', '@', '-'], saved);
      assert.equal(ok.status, 0, ok.stderr);
      assert.match(ok.stdout, /Quarterly secrets/);
      assert.match(tool('qpdf', ['--show-encryption', '--password=letmein', '@'], saved).stdout, /R = 6/);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('Protect… on a plain document: saved with the password and the permissions chosen; Remove password saves it plain', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('plain.pdf', await plain());
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      if ((await page.getByTestId('comment-bar').count()) === 0) await button(page, 'Comment').click();
      await button(page, 'Protect…').click();
      const dialog = page.getByTestId('protect-dialog');
      await dialog.getByLabel('Opening password', { exact: true }).fill('abc123');
      await dialog.getByLabel('Opening password again').fill('abc123');
      await dialog.getByLabel('Permissions password').fill('abc123');
      await dialog.getByLabel('Copying text and pictures').uncheck();
      await dialog.getByText('Use a different permissions password').waitFor();
      await dialog.getByLabel('Permissions password').fill('owner-secret');
      await button(page, 'Protect').click();
      await expectDirty(page, true);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      let saved = await onDisk(file);
      const info = tool('qpdf', ['--show-encryption', '--password=abc123', '@'], saved).stdout;
      assert.match(info, /extract for any purpose: not allowed/, info);
      assert.match(tool('pdftotext', ['-upw', 'abc123', '@', '-'], saved).stdout, /Quarterly secrets/);
      assert.equal(tool('qpdf', ['--check', '--password=owner-secret', '@'], saved).status, 0);

      await button(page, 'Remove password').click();
      await expectDirty(page, true);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      saved = await onDisk(file);
      assert.match(tool('pdftotext', ['@', '-'], saved).stdout, /Quarterly secrets/, 'readable without a password again');
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});
