/** Underline, alignment, moving, width and deleting of existing text through the real editor: mouse, keyboard, undo and saved file. */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import type { Page } from 'playwright';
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
const content = 'BT /F1 12 Tf 14.4 TL 72 700 Td (The committee met on Monday and the committee) Tj T* (agreed to meet again.) Tj ET BT /F1 12 Tf 72 400 Td (Other text) Tj ET';
const box = (page: Page) => page.locator('.pw-page-host:not([hidden]) .pw-editbox:not(.is-locked)').first();
const closed = (page: Page) => page.waitForFunction(() => document.querySelectorAll('.pw-edittext, .pw-placing').length === 0);

async function start(name: string) {
  const s = await openEditorApp();
  const file = writeDoc(name, await buildPdf([{ content, fonts: [helvetica()] }]));
  await openOnDisk(s.page, s.bridge, [file], 1);
  await waitForPageRendered(s.page, 1);
  await button(s.page, 'Edit text').click();
  await box(s.page).waitFor();
  return { ...s, file };
}
async function openEditor(page: Page) {
  await box(page).click();
  const area = page.getByLabel('Edit text');
  await area.waitFor();
  return area;
}
async function saved(page: Page, file: string) {
  await button(page, 'Save').click();
  await expectDirty(page, false);
  const bytes = await onDisk(file);
  await assertValidPdf(bytes, 1, 'saved');
  return listPageText(await PDFDocument.load(bytes), 0, 0);
}
/** CSS pixels per point of the page on screen. */
const scaleOf = (page: Page) => page.locator('.pw-page[data-page="1"]').first().evaluate((el) => el.getBoundingClientRect().width / 612);

describe('placing existing text', () => {
  it('drags a paragraph to another place; only it moves; undo puts it back', async () => {
    const { app, page, file } = await start('move.pdf');
    try {
      const was = await saved0(file);
      await openEditor(page);
      const s = await scaleOf(page);
      const grip = (await page.locator('.pw-movegrip').boundingBox())!;
      await page.mouse.move(grip.x + 10, grip.y + 10);
      await page.mouse.down();
      await page.mouse.move(grip.x + 40, grip.y + 60, { steps: 4 });
      assert.equal(await page.locator('.pw-placeghost').count(), 1, 'the new place is shown while dragging');
      await page.mouse.move(grip.x + 10 + 50 * s, grip.y + 10 + 80 * s, { steps: 4 });
      await page.mouse.up();
      await expectDirty(page, true);
      await closed(page);
      const now = await saved(page, file);
      assert.ok(Math.abs(now.blocks[0]!.rect.x - was.blocks[0]!.rect.x - 50) < 1 && Math.abs(now.blocks[0]!.rect.y - was.blocks[0]!.rect.y - 80) < 1, JSON.stringify([was.blocks[0]!.rect, now.blocks[0]!.rect]));
      assert.deepEqual(now.blocks[1]!.rect, was.blocks[1]!.rect);
      assert.equal(now.blocks[0]!.text, TEXT);
      await button(page, 'Undo').click();
      await expectDirty(page, true);
      assert.deepEqual((await saved(page, file)).blocks[0]!.rect, was.blocks[0]!.rect);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('moves with the arrow keys and Enter, and Escape calls it off', async () => {
    const { app, page, file } = await start('nudge.pdf');
    try {
      const was = await saved0(file);
      await openEditor(page);
      await page.locator('.pw-movegrip').focus();
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('Escape');
      await closed(page);
      await expectDirty(page, false);
      await openEditor(page);
      await page.locator('.pw-movegrip').focus();
      await page.keyboard.press('Shift+ArrowDown');
      await page.keyboard.press('ArrowLeft');
      await page.keyboard.press('Enter');
      await expectDirty(page, true);
      const now = await saved(page, file);
      assert.ok(Math.abs(now.blocks[0]!.rect.x - was.blocks[0]!.rect.x + 1) < 0.01 && Math.abs(now.blocks[0]!.rect.y - was.blocks[0]!.rect.y - 10) < 0.01);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('underlines the selected word with the button and takes it away again; Ctrl+U underlines the paragraph', async () => {
    const { app, page, file } = await start('underline.pdf');
    try {
      const at = TEXT.indexOf('Monday');
      const pick = async () => (await openEditor(page)).evaluate((el, n) => (el as HTMLTextAreaElement).setSelectionRange(n, n + 6), at);
      await pick();
      await page.getByRole('button', { name: 'Underline (Ctrl+U)' }).click();
      await closed(page);
      let l = await saved(page, file);
      assert.deepEqual(l.runs.filter((r) => r.underlined).map((r) => r.text), ['Monday']);
      assert.equal(l.blocks[0]!.text, TEXT);
      await pick();
      await page.getByRole('button', { name: 'Underline (Ctrl+U)' }).click();
      await closed(page);
      l = await saved(page, file);
      assert.equal(l.blocks[0]!.underline, 'none');
      await openEditor(page);
      await page.keyboard.press('Control+u');
      await closed(page);
      l = await saved(page, file);
      assert.equal(l.blocks[0]!.underline, 'all');
      assert.equal(l.blocks[1]!.underline, 'none');
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('aligns, wraps to a dragged width, and deletes a paragraph', async () => {
    const { app, page, file } = await start('align.pdf');
    try {
      await openEditor(page);
      assert.equal(await page.getByLabel('Alignment').inputValue(), 'left');
      await page.getByLabel('Alignment').selectOption('right');
      await closed(page);
      let l = await saved(page, file);
      assert.equal(l.blocks[0]!.align, 'right');
      await openEditor(page);
      const s = await scaleOf(page);
      const edge = (await page.locator('.pw-widthgrip').boundingBox())!;
      await page.mouse.move(edge.x + 3, edge.y + 8);
      await page.mouse.down();
      await page.mouse.move(edge.x + 3 - 90 * s, edge.y + 8, { steps: 4 });
      await page.mouse.up();
      await closed(page);
      await expectDirty(page, true);
      l = await saved(page, file);
      assert.ok(l.blocks[0]!.lines.length >= 3, `${l.blocks[0]!.lines.length} lines`);
      assert.equal(l.blocks[0]!.text, TEXT);
      await openEditor(page);
      await page.getByRole('button', { name: 'Delete this text from the page' }).click();
      await closed(page);
      l = await saved(page, file);
      assert.deepEqual(l.blocks.map((b) => b.text), ['Other text']);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});

async function saved0(file: string) {
  return listPageText(await PDFDocument.load(await onDisk(file)), 0, 0);
}
