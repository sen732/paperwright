/** Splitting a paragraph with Shift+Enter and joining two with Backspace / Delete, in the real interface: undo, redo, save, reopen. */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { Page } from 'playwright';
import { createNodePdfEngine } from '../../src/engine/node/node-engine';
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

const PARA = 'BT /F1 12 Tf 14.4 TL 72 700 Td (Paperwright edits the words of a paragraph) Tj T* (and wraps them to the width of the) Tj T* (original lines.) Tj ET';
const TEXT = 'Paperwright edits the words of a paragraph and wraps them to the width of the original lines.';
const boxes = (page: Page) => page.locator('.pw-page-host:not([hidden]) .pw-editbox:not(.is-locked)');
async function waitBoxes(page: Page, n: number): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if ((await boxes(page).count()) === n) return;
    await page.waitForTimeout(50);
  }
  assert.equal(await boxes(page).count(), n, `waiting for ${n} editable paragraph(s)`);
}
async function textOf(bytes: Uint8Array): Promise<string> {
  const s = await createNodePdfEngine().open(bytes);
  try {
    return (await s.getText(1)).replace(/\s+/g, ' ').trim();
  } finally {
    await s.destroy();
  }
}
async function openBox(page: Page, index: number): Promise<string> {
  await boxes(page).nth(index).click();
  const area = page.getByLabel('Edit text');
  await area.waitFor();
  return area.inputValue();
}

describe('split and join paragraphs in Edit text', () => {
  it('Shift+Enter splits, Backspace at the start of the second paragraph joins, undo and redo, save and reopen', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('split-join.pdf', await buildPdf([{ content: PARA, fonts: [helvetica()] }]));
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await button(page, 'Edit text').click();
      await waitBoxes(page, 1);
      assert.equal(await openBox(page, 0), TEXT);
      // Caret after "paragraph", then Shift+Enter, then Enter to apply.
      const area = page.getByLabel('Edit text');
      await area.press('Control+Home');
      for (let i = 0; i < 'Paperwright edits the words of a paragraph'.length; i++) await page.keyboard.press('ArrowRight');
      await page.keyboard.press('Shift+Enter');
      assert.match(await area.inputValue(), /^Paperwright edits the words of a paragraph\n ?and wraps/);
      await page.keyboard.press('Enter');
      await expectDirty(page, true);
      await waitBoxes(page, 2);
      assert.equal(await openBox(page, 0), 'Paperwright edits the words of a paragraph');
      await page.keyboard.press('Escape');
      assert.equal(await openBox(page, 1), 'and wraps them to the width of the original lines.');
      // Backspace at the very start of the second paragraph joins it to the first.
      await page.getByLabel('Edit text').press('Control+Home');
      await page.keyboard.press('Backspace');
      await waitBoxes(page, 1);
      assert.equal(await openBox(page, 0), TEXT, 'the paragraphs are joined');
      await page.keyboard.press('Escape');
      await button(page, 'Undo').click();
      await waitBoxes(page, 2);
      await button(page, 'Redo').click();
      await waitBoxes(page, 1);
      await button(page, 'Undo').click();
      await waitBoxes(page, 2);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const saved = await onDisk(file);
      await assertValidPdf(saved, 1, 'split paragraph saved');
      assert.equal(await textOf(saved), TEXT);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('Delete at the end of a paragraph joins the next one; a paragraph of another size is never joined', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const content = 'BT /F1 12 Tf 14.4 TL 72 700 Td (First paragraph of two lines, set) Tj T* (in the same face.) Tj ET BT /F1 12 Tf 14.4 TL 72 640 Td (Second paragraph here.) Tj ET BT /F1 20 Tf 72 560 Td (A Larger Heading) Tj ET';
      const file = writeDoc('join-delete.pdf', await buildPdf([{ content, fonts: [helvetica()] }]));
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await button(page, 'Edit text').click();
      await waitBoxes(page, 3);
      assert.equal(await openBox(page, 0), 'First paragraph of two lines, set in the same face.');
      await page.getByLabel('Edit text').press('Control+End');
      await page.keyboard.press('Delete');
      await waitBoxes(page, 2);
      assert.equal(await openBox(page, 0), 'First paragraph of two lines, set in the same face. Second paragraph here.');
      await page.keyboard.press('Escape');
      await expectDirty(page, true);
      // The heading is a different size: Delete at the end of the joined paragraph does nothing (no neighbour of the same style).
      await openBox(page, 0);
      await page.getByLabel('Edit text').press('Control+End');
      await page.keyboard.press('Delete');
      await page.waitForTimeout(300);
      await waitBoxes(page, 2);
      assert.match(await textOf(await (async () => { await button(page, 'Save').click(); await expectDirty(page, false); return onDisk(file); })()), /First paragraph of two lines, set in the same face\. Second paragraph here\. A Larger Heading/);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});
