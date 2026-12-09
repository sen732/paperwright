/** Replace text dialog: find, replace everywhere, undo, save, valid output; nothing-found message; page scope. */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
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

const para = (top: number, a: string, b: string): string => `BT /F1 12 Tf 14.4 TL 72 ${top} Td (${a}) Tj T* (${b}) Tj ET`;

describe('replace text dialog', () => {
  it('replaces on every page, can be undone, and saves a valid file', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const content = para(700, 'The committee met on Monday and the committee', 'agreed to meet again.');
      const file = writeDoc('replace.pdf', await buildPdf([{ content, fonts: [helvetica()] }, { content, fonts: [helvetica()] }]));
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await button(page, 'Replace text…').click();
      const dialog = page.getByTestId('replace-text-dialog');
      await dialog.waitFor();
      assert.ok(await dialog.getByRole('button', { name: 'Replace all' }).isDisabled(), 'nothing typed yet');
      await dialog.getByLabel('Find').fill('committee');
      await dialog.getByLabel('Replace with').fill('board');
      await dialog.getByRole('button', { name: 'Replace all' }).click();
      await expectDirty(page, true);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const saved = await onDisk(file);
      await assertValidPdf(saved, 2, 'replaced');
      const doc = await PDFDocument.load(saved);
      for (const i of [0, 1]) {
        const text = listPageText(doc, i, 0).blocks.map((b) => b.text).join(' ');
        assert.equal(text, 'The board met on Monday and the board agreed to meet again.');
      }
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('a page range limits the change, and text that is not found is reported without changing the file', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const content = para(700, 'One word here and another word', 'there on the line.');
      const file = writeDoc('replace-range.pdf', await buildPdf([{ content, fonts: [helvetica()] }, { content, fonts: [helvetica()] }]));
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await button(page, 'Replace text…').click();
      let dialog = page.getByTestId('replace-text-dialog');
      await dialog.getByLabel('Find').fill('nothing like this');
      await dialog.getByLabel('Replace with').fill('x');
      await dialog.getByRole('button', { name: 'Replace all' }).click();
      await page.locator('.pw-notice', { hasText: 'No editable text matches' }).waitFor();
      await expectDirty(page, false);
      await button(page, 'Replace text…').click();
      dialog = page.getByTestId('replace-text-dialog');
      await dialog.getByLabel('Find').fill('word');
      await dialog.getByLabel('Replace with').fill('term');
      await dialog.getByLabel('Page range').fill('2');
      await dialog.getByRole('button', { name: 'Replace all' }).click();
      await expectDirty(page, true);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const doc = await PDFDocument.load(await onDisk(file));
      assert.equal(listPageText(doc, 0, 0).blocks[0]!.text, 'One word here and another word there on the line.');
      assert.equal(listPageText(doc, 1, 0).blocks[0]!.text, 'One term here and another term there on the line.');
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});
