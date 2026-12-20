/** The format bar in the paragraph editor: colour and bold for the selected characters, Ctrl+B / Ctrl+I for the paragraph; save; valid file. */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import type { Page } from 'playwright';
import { pageContentStreams, readPageText } from '../../src/engine/content/text-runs';
import { listPageText } from '../../src/engine/edit/text-edit';
import { assertValidPdf } from '../support/edit-assertions';
import { buildPdf, helvetica } from '../support/text-edit-fixtures';
import { button, expectDirty, onDisk, openEditorApp, openOnDisk, useHarness, writeDoc } from './editor-app';
import { startHarness, waitForPageRendered, type Harness } from './harness';

let h: Harness;
before(async () => {
  h = await startHarness();
  useHarness(h);
});
after(async () => {
  await h?.close();
});

const TEXT = 'The committee met on Monday and the committee agreed to meet again.';
const content = 'BT /F1 12 Tf 14.4 TL 72 700 Td (The committee met on Monday and the committee) Tj T* (agreed to meet again.) Tj ET';
const box = (page: Page) => page.locator('.pw-page-host:not([hidden]) .pw-editbox:not(.is-locked)').first();

async function runs(file: string): Promise<Array<{ text: string; font: string; color: string | null }>> {
  const doc = await PDFDocument.load(await onDisk(file));
  const leaf = doc.getPages()[0]!.node;
  return readPageText(doc.context, leaf, pageContentStreams(doc.context, leaf)).runs.filter((r) => r.text.trim() !== '').map((r) => ({ text: r.text, font: r.font.baseFont, color: r.color }));
}

describe('format bar', () => {
  it('colours the selected word blue, and Ctrl+B makes the whole paragraph bold; both save to a valid file', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('format.pdf', await buildPdf([{ content, fonts: [helvetica()] }]));
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await button(page, 'Edit text').click();
      await box(page).waitFor();
      await box(page).click();
      const area = page.getByLabel('Edit text');
      await area.waitFor();
      const start = TEXT.indexOf('committee');
      await area.evaluate((el, [a, b]) => (el as HTMLTextAreaElement).setSelectionRange(a as number, b as number), [start, start + 9]);
      await page.getByRole('button', { name: 'Colour: Blue' }).click();
      await expectDirty(page, true);
      await page.locator('.pw-editbox:not(.is-locked)').first().waitFor();
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const saved = await onDisk(file);
      await assertValidPdf(saved, 1, 'coloured');
      let rows = await runs(file);
      const blue = rows.filter((r) => r.color === 'rgb(0,51,204)');
      assert.equal(blue.map((r) => r.text).join(''), 'committee', JSON.stringify(rows));
      assert.equal(listPageText(await PDFDocument.load(saved), 0, 0).blocks[0]!.text, TEXT);

      await box(page).click();
      await page.getByLabel('Edit text').waitFor();
      await page.keyboard.press('Control+b');
      await page.waitForFunction(() => document.querySelectorAll('.pw-edittext').length === 0);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      rows = await runs(file);
      assert.ok(rows.every((r) => /Bold/.test(r.font)), JSON.stringify(rows));
      await assertValidPdf(await onDisk(file), 1, 'bold');
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('the size box changes the whole paragraph and the typeface list changes its family; undo, redo and save agree', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('format-size.pdf', await buildPdf([{ content, fonts: [helvetica()] }]));
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await button(page, 'Edit text').click();
      await box(page).waitFor();
      await box(page).click();
      await page.getByLabel('Edit text').waitFor();
      // Moving to the size box does not end the edit.
      const size = page.getByLabel('Font size');
      assert.equal(await size.inputValue(), '12');
      await size.fill('16');
      await size.press('Enter');
      await expectDirty(page, true);
      await page.waitForFunction(() => document.querySelectorAll('.pw-edittext').length === 0);
      await box(page).waitFor();
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const saved = await onDisk(file);
      await assertValidPdf(saved, 1, 'resized');
      const doc = await PDFDocument.load(saved);
      const leaf = doc.getPages()[0]!.node;
      const sizes = readPageText(doc.context, leaf, pageContentStreams(doc.context, leaf)).runs.filter((r) => r.text !== '').map((r) => r.fontSize);
      assert.ok(sizes.length > 0 && sizes.every((v) => Math.abs(v - 16) < 1e-6), JSON.stringify(sizes));
      assert.equal(listPageText(doc, 0, 0).blocks.length, 1);
      assert.equal(listPageText(doc, 0, 0).blocks[0]!.text, TEXT);

      await box(page).click();
      await page.getByLabel('Edit text').waitFor();
      assert.equal(await page.getByLabel('Font size').inputValue(), '16');
      await page.getByLabel('Typeface').selectOption('times');
      await page.waitForFunction(() => document.querySelectorAll('.pw-edittext').length === 0);
      await button(page, 'Undo').click();
      await button(page, 'Redo').click();
      await button(page, 'Save').click();
      await expectDirty(page, false);
      assert.ok((await runs(file)).every((r) => r.font === 'Times-Roman'), JSON.stringify(await runs(file)));
      await assertValidPdf(await onDisk(file), 1, 'times');
      // Line spacing and character spacing.
      await box(page).click();
      await page.getByLabel('Edit text').waitFor();
      await page.getByLabel('Line spacing').selectOption('1.5');
      await page.waitForFunction(() => document.querySelectorAll('.pw-edittext').length === 0);
      await box(page).click();
      await page.getByLabel('Edit text').waitFor();
      await page.getByLabel('Character spacing').fill('0.5');
      await page.getByLabel('Character spacing').press('Tab');
      await page.waitForFunction(() => document.querySelectorAll('.pw-edittext').length === 0);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const spaced = await PDFDocument.load(await onDisk(file));
      const sleaf = spaced.getPages()[0]!.node;
      const rows2 = readPageText(spaced.context, sleaf, pageContentStreams(spaced.context, sleaf)).runs.filter((r) => r.text.trim() !== '');
      assert.ok(rows2.every((r) => Math.abs(r.spacing.tc - 0.5) < 1e-6));
      const bases = [...new Set(rows2.map((r) => Math.round(r.matrix[5] * 10) / 10))].sort((x, y) => y - x);
      assert.ok(bases.length >= 2 && Math.abs(bases[0]! - bases[1]! - 14.4 * (16 / 12) * 1.5) < 0.2, JSON.stringify(bases));
      assert.equal(listPageText(spaced, 0, 0).blocks.length, 1);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('a typed change must be applied before formatting; nothing is changed meanwhile', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('format-pending.pdf', await buildPdf([{ content, fonts: [helvetica()] }]));
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await button(page, 'Edit text').click();
      await box(page).click();
      const area = page.getByLabel('Edit text');
      await area.waitFor();
      await area.press('End');
      await page.keyboard.type(' Extra');
      await page.getByRole('button', { name: 'Bold (Ctrl+B)' }).click();
      await page.locator('.pw-notice', { hasText: 'Press Enter to apply your text change first' }).waitFor();
      await expectDirty(page, false);
      assert.ok(await area.isVisible(), 'the editor is still open');
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});
