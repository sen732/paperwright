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
