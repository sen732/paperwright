/** Typefaces of this computer in the application: the format bar, bold from the same family, added text with ₱, and a header. */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { after, before, describe, it } from 'node:test';
import type { Page } from 'playwright';
import { createFontLibrary, fontFolders } from '../../src/main/fonts';
import { assertValidPdf } from '../support/edit-assertions';
import { buildPdf, helvetica } from '../support/text-edit-fixtures';
import { button, expectDirty, openEditorApp, openOnDisk, onDisk, useHarness, writeDoc } from './editor-app';
import { startHarness, waitForPageRendered, type Harness } from './harness';

let h: Harness;
let family = '';
before(async () => {
  h = await startHarness();
  useHarness(h);
  // any family with a bold version will do: a well-known one where there is one
  const list = (await createFontLibrary(fontFolders(process.platform, process.env, process.env.HOME ?? '')).list()).filter((f) => f.ids.regular && f.ids.bold);
  family = ['DejaVu Sans', 'Arial', 'Liberation Sans'].find((n) => list.some((f) => f.family === n)) ?? (list[0]?.family as string);
});
after(async () => {
  await h?.close();
});

const TEXT = 'The committee met on Monday and the committee agreed to meet again.';
const content = 'BT /F1 12 Tf 14.4 TL 72 700 Td (The committee met on Monday and the committee) Tj T* (agreed to meet again.) Tj ET';
const box = (page: Page) => page.locator('.pw-page-host:not([hidden]) .pw-editbox:not(.is-locked)').first();
const textOf = (file: string): string => execFileSync('pdftotext', ['-layout', file, '-'], { encoding: 'utf8' }).trim().replace(/\s+/g, ' ');
const fontsOf = (file: string): string => execFileSync('pdffonts', [file], { encoding: 'utf8' });
async function save(page: Page, file: string): Promise<void> {
  await expectDirty(page, true);
  await page.locator('.pw-pagebar').getByRole('button', { name: 'Save', exact: true }).click();
  await expectDirty(page, false);
  await assertValidPdf(await onDisk(file), 1);
}

describe('typefaces of this computer', () => {
  it('changes a paragraph to one, makes it bold with the same family, and then takes letters it did not have', async () => {
    const file = writeDoc('typeface.pdf', await buildPdf([{ content, fonts: [helvetica()] }]));
    const { app, page, bridge } = await openEditorApp();
    try {
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await button(page, 'Edit text').click();
      await box(page).click();
      const list = page.getByLabel('Typeface', { exact: true });
      await list.locator(`option[value="installed:${family}"]`).waitFor({ state: 'attached' });
      await list.selectOption(`installed:${family}`);
      await save(page, file);
      assert.equal(textOf(file), TEXT);
      assert.match(fontsOf(file), /CID (TrueType|Type 0C)/);
      assert.doesNotMatch(fontsOf(file), /Bold/);

      await box(page).click();
      await page.getByRole('button', { name: 'Bold (Ctrl+B)' }).click();
      await save(page, file);
      assert.match(fontsOf(file), /Bold/);
      assert.equal(textOf(file), TEXT);

      await box(page).click();
      const area = page.getByLabel('Edit text');
      await area.fill('Paid ₱1,500 to Žofie.');
      await area.press('Enter');
      await save(page, file);
      assert.equal(textOf(file), 'Paid ₱1,500 to Žofie.');
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('adds text with a peso sign, and a header in a chosen typeface', async () => {
    const file = writeDoc('peso.pdf', await buildPdf([{ content, fonts: [helvetica()] }]));
    const { app, page, bridge } = await openEditorApp();
    try {
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await button(page, 'Header & footer…').click();
      const dialog = page.getByTestId('header-footer-dialog');
      await dialog.getByLabel('Header, left').fill('Invoice ₱ {page}');
      await dialog.getByLabel('Font').locator(`option[value="installed:${family}"]`).waitFor({ state: 'attached' });
      await dialog.getByLabel('Font').selectOption(`installed:${family}`);
      await dialog.getByRole('button', { name: 'Add', exact: true }).click();
      await save(page, file);
      assert.match(textOf(file), /^Invoice ₱ 1 The committee/);

      await button(page, 'Watermark…').click();
      const mark = page.getByTestId('watermark-dialog');
      await mark.getByLabel('Watermark text').fill('₱ PAID');
      await mark.getByRole('button', { name: 'Add watermark' }).click();
      await save(page, file);
      assert.match(execFileSync('pdftotext', ['-raw', file, '-'], { encoding: 'utf8' }), /₱/);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});
