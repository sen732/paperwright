/** Password protection in the application: asking for the password on opening, saving protected again, protecting a plain document. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { encryptDocument, readEncryption } from '../../src/engine/security/document';
import { equalBytes } from '../../src/engine/security/primitives';
import { buildPdf, helvetica } from '../support/text-edit-fixtures';
import { button, expectDirty, onDisk, openEditorApp, openOnDisk, pickThumb, useHarness, waitForThumbs, writeDoc } from './editor-app';
import { startHarness, waitForPageRendered, waitForTabCount, type Harness } from './harness';

let h: Harness;
before(async () => {
  h = await startHarness();
  useHarness(h);
});
after(async () => {
  await h?.close();
});

const plain = () => buildPdf([{ content: 'BT /F1 14 Tf 72 700 Td (Quarterly secrets) Tj ET', fonts: [helvetica()] }, { content: 'BT /F1 14 Tf 72 700 Td (Page two) Tj ET', fonts: [helvetica()] }]);
const dismissNotice = async (page: import('playwright').Page): Promise<void> => {
  const close = page.locator('.pw-notice button');
  if ((await close.count()) > 0) await close.first().click();
};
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
      const original = await doc.save({ useObjectStreams: false, updateFieldAppearances: false });
      const file = writeDoc('locked.pdf', original);
      const logs: string[] = [];
      page.on('console', (m) => logs.push(m.text()));
      page.on('pageerror', (e) => logs.push(String(e)));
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
      // The file's own protection is kept: the owner password still works, the owner and user entries are the original ones.
      assert.equal(tool('qpdf', ['--check', '--password=boss', '@'], saved).status, 0, 'the owner password was kept');
      assert.match(tool('qpdf', ['--show-encryption', '--password=letmein', '@'], saved).stdout, /print low resolution: not allowed/);
      const before = readEncryption((await PDFDocument.load(original, { ignoreEncryption: true })).context);
      const after = readEncryption((await PDFDocument.load(saved, { ignoreEncryption: true })).context);
      assert.ok(before && after && equalBytes(before.o, after.o) && equalBytes(before.u, after.u), 'owner and user entries unchanged');
      assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((n) => /\.pw-[0-9a-f]{16}\.tmp$/.test(n)), [], 'no temporary files left behind');
      assert.ok(!logs.join('\n').match(/letmein|boss|wrong/), 'no password in the console');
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
      await page.getByTestId('confirm-dialog').getByRole('button', { name: 'Cancel' }).click();
      await expectDirty(page, false);
      await button(page, 'Remove password').click();
      await page.getByTestId('confirm-dialog').getByText('without any password').waitFor();
      await page.getByTestId('confirm-dialog').getByRole('button', { name: 'Remove password' }).click();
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

  it('a file that only restricts permissions opens without asking; the restrictions are enforced and the protection cannot be changed', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const doc = await PDFDocument.load(await plain());
      await encryptDocument(doc, { userPassword: '', ownerPassword: 'owner-only', permissions: { modify: false, assemble: false, copy: false, annotate: false, fillForms: false } });
      const original = await doc.save({ useObjectStreams: false, updateFieldAppearances: false });
      const file = writeDoc('restricted.pdf', original);
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      assert.equal(await page.getByTestId('password-dialog').count(), 0, 'no password was asked for');
      assert.equal(await page.locator('main.pw-main').getAttribute('data-copy-restricted'), 'true', 'copying text is switched off');
      await pickThumb(page, 1);
      await button(page, 'Rotate ⟳').click();
      await page.getByText('do not allow inserting, deleting and rotating pages').first().waitFor();
      await expectDirty(page, false);
      await button(page, 'Extract…').click();
      await page.getByRole('button', { name: 'Extract', exact: true }).click();
      await page.getByText('do not allow copying text and pictures').first().waitFor();
      assert.equal(await page.locator('.pw-tab').count(), 1, 'no new file was made');
      if ((await page.getByTestId('comment-bar').count()) === 0) await button(page, 'Comment').click();
      assert.equal(await button(page, 'Protect…').isDisabled(), true, 'only the owner changes the protection');
      assert.deepEqual(await onDisk(file), original, 'nothing was written');
    } finally {
      await app.close();
    }
  });

  it('cancelling the password dialog opens nothing and leaves no files behind', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const doc = await PDFDocument.load(await plain());
      await encryptDocument(doc, { userPassword: 'needed', ownerPassword: 'boss' });
      const original = await doc.save({ useObjectStreams: false, updateFieldAppearances: false });
      const file = writeDoc('cancel.pdf', original);
      const before = fs.readdirSync(path.dirname(file)).sort();
      bridge.nextOpen = [file];
      await page.getByRole('button', { name: 'Open', exact: true }).click();
      const dialog = page.getByTestId('password-dialog');
      await dialog.waitFor();
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      await page.getByText('password was not entered').first().waitFor();
      assert.equal(await page.locator('.pw-tab').count(), 0);
      assert.deepEqual(fs.readdirSync(path.dirname(file)).sort(), before);
      assert.deepEqual(await onDisk(file), original);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('extract, split and merge from protected documents never produce an unprotected file unasked', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const doc = await PDFDocument.load(await plain());
      await encryptDocument(doc, { userPassword: 'reader', ownerPassword: 'boss', permissions: { print: false } });
      const file = writeDoc('source.pdf', await doc.save({ useObjectStreams: false, updateFieldAppearances: false }));
      const open = async (pw: string): Promise<void> => {
        bridge.nextOpen = [file];
        await page.getByRole('button', { name: 'Open', exact: true }).click();
        const dialog = page.getByTestId('password-dialog');
        await dialog.waitFor();
        await dialog.getByLabel('Password').fill(pw);
        await dialog.getByRole('button', { name: 'Open', exact: true }).click();
      };
      await open('boss');
      await waitForThumbs(page, 2);
      // Extract: same passwords and permissions as the source.
      await dismissNotice(page);
      await pickThumb(page, 1);
      await button(page, 'Extract…').click();
      const extracted = path.join(h.tmpDir, 'extracted-protected.pdf');
      bridge.nextSave = extracted;
      await page.getByRole('button', { name: 'Extract', exact: true }).click();
      await waitForTabCount(page, 2);
      let out = await onDisk(extracted);
      for (const pw of ['reader', 'boss']) assert.equal(tool('qpdf', ['--check', `--password=${pw}`, '@'], out).status, 0, `extract: ${pw}`);
      assert.match(tool('qpdf', ['--show-encryption', '--password=reader', '@'], out).stdout, /print low resolution: not allowed/);
      assert.notEqual(tool('pdftotext', ['@', '-'], out).status, 0, 'extract: unreadable without a password');
      // Split: every piece is protected the same way.
      await page.locator('.pw-tab').first().click();
      await waitForThumbs(page, 2);
      await button(page, 'Split…').click();
      await page.getByLabel('Pages per file').fill('1');
      const folder = fs.mkdtempSync(path.join(h.tmpDir, 'split-prot-'));
      bridge.nextFolder = folder;
      await page.getByRole('button', { name: 'Split', exact: true }).last().click();
      await page.waitForFunction(() => document.querySelector('.pw-notice pre')?.textContent?.includes('Saved 2 files') === true, undefined, { timeout: 20_000 });
      for (const name of fs.readdirSync(folder)) {
        out = await onDisk(path.join(folder, name));
        assert.equal(tool('qpdf', ['--check', '--password=boss', '@'], out).status, 0, `split ${name}`);
        assert.notEqual(tool('pdftotext', ['@', '-'], out).status, 0, `split ${name}: unreadable without a password`);
      }
      await dismissNotice(page);
      // Merge a protected document with a plain one: the reader must decide how the new file is protected.
      const plainFile = writeDoc('plain-two.pdf', await plain());
      await openOnDisk(page, bridge, [plainFile], 3);
      await button(page, 'Merge…').click();
      const merged = path.join(h.tmpDir, 'merged-plain.pdf');
      bridge.nextSave = merged;
      await page.getByRole('button', { name: 'Merge', exact: true }).click();
      const choice = page.getByTestId('output-protection-dialog');
      await choice.waitFor();
      await choice.getByRole('button', { name: 'Cancel' }).click();
      assert.equal(fs.existsSync(merged), false, 'cancelling writes nothing');
      await button(page, 'Merge…').click();
      bridge.nextSave = merged;
      await page.getByRole('button', { name: 'Merge', exact: true }).click();
      await choice.waitFor();
      await choice.getByRole('button', { name: 'Protect with new passwords…' }).click();
      const dialog = page.getByTestId('protect-dialog');
      await dialog.getByLabel('Opening password', { exact: true }).fill('merged-user');
      await dialog.getByLabel('Opening password again').fill('merged-user');
      await dialog.getByLabel('Permissions password').fill('merged-owner');
      await dialog.getByRole('button', { name: 'Protect' }).click();
      await waitForTabCount(page, 4);
      out = await onDisk(merged);
      assert.equal(tool('qpdf', ['--check', '--password=merged-owner', '@'], out).status, 0);
      assert.notEqual(tool('pdftotext', ['@', '-'], out).status, 0, 'merged: unreadable without a password');
      assert.equal(tool('pdfinfo', ['-upw', 'merged-user', '@'], out).stdout.match(/Pages:\s+(\d+)/)?.[1], '5', 'all five pages of the three open documents');
      // Explicitly choosing no protection is honoured.
      const unprotected = path.join(h.tmpDir, 'merged-unprotected.pdf');
      await button(page, 'Merge…').click();
      bridge.nextSave = unprotected;
      await page.getByRole('button', { name: 'Merge', exact: true }).click();
      await choice.waitFor();
      await choice.getByRole('button', { name: 'Save without protection' }).click();
      await waitForTabCount(page, 5);
      assert.match(tool('pdftotext', ['@', '-'], await onDisk(unprotected)).stdout, /Quarterly secrets/);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('opened with the user password and without permission to copy pages: extract is refused and nothing is written', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const doc = await PDFDocument.load(await plain());
      await encryptDocument(doc, { userPassword: 'reader', ownerPassword: 'boss', permissions: { copy: false } });
      const file = writeDoc('nocopy.pdf', await doc.save({ useObjectStreams: false, updateFieldAppearances: false }));
      bridge.nextOpen = [file];
      await page.getByRole('button', { name: 'Open', exact: true }).click();
      const dialog = page.getByTestId('password-dialog');
      await dialog.waitFor();
      await dialog.getByLabel('Password').fill('reader');
      await dialog.getByRole('button', { name: 'Open', exact: true }).click();
      await waitForThumbs(page, 2);
      await button(page, 'Extract…').click();
      const out = path.join(h.tmpDir, 'should-not-exist.pdf');
      bridge.nextSave = out;
      await page.getByRole('button', { name: 'Extract', exact: true }).click();
      await page.getByText('do not allow copying text and pictures').first().waitFor();
      assert.equal(fs.existsSync(out), false);
      assert.equal(await page.locator('.pw-tab').count(), 1);
    } finally {
      await app.close();
    }
  });

  it('inserting pages from a protected file asks for its password, checks its permissions, and confirms before putting them into an unprotected document', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const target = writeDoc('target.pdf', await plain());
      await openOnDisk(page, bridge, [target], 1);
      const make = async (name: string, permissions: Parameters<typeof encryptDocument>[1]['permissions']): Promise<string> => {
        const doc = await PDFDocument.load(await plain());
        await encryptDocument(doc, { userPassword: 'src-pass', ownerPassword: 'src-owner', permissions });
        return writeDoc(name, await doc.save({ useObjectStreams: false, updateFieldAppearances: false }));
      };
      const insert = async (file: string): Promise<void> => {
        bridge.nextPick = file;
        await button(page, 'Insert from file…').click();
        const dialog = page.getByTestId('password-dialog');
        await dialog.waitFor();
        await dialog.getByLabel('Password').fill('src-pass');
        await dialog.getByRole('button', { name: 'Open', exact: true }).click();
      };
      // A source that does not allow copying pages is refused.
      await insert(await make('nocopy-source.pdf', { copy: false }));
      await page.getByText('do not allow copying text and pictures').first().waitFor();
      await expectDirty(page, false);
      await dismissNotice(page);
      // An allowed one asks first, because the target is not protected.
      await insert(await make('ok-source.pdf', {}));
      const confirm = page.getByTestId('confirm-dialog');
      await confirm.getByText('would be unprotected').waitFor();
      await confirm.getByRole('button', { name: 'Cancel' }).click();
      await expectDirty(page, false);
      await insert(await make('ok-source2.pdf', {}));
      await confirm.getByRole('button', { name: 'Insert unprotected' }).click();
      await expectDirty(page, true);
      await waitForThumbs(page, 4);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});
