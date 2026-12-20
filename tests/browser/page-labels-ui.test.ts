/** The Page labels dialog in the real interface: set roman front matter and a prefixed appendix, preview, save, change, remove. */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { readPageLabelRanges } from '../../src/engine/edit/page-labels';
import { startHarness, type Harness } from './harness';
import { button, expectDirty, onDisk, openEditorApp, openOnDisk, useHarness, writeDoc } from './editor-app';
import { makeFeatureDoc } from '../support/edit-fixtures';
import { assertValidPdf } from '../support/edit-assertions';

let h: Harness;
before(async () => {
  h = await startHarness();
  useHarness(h);
});
after(async () => {
  await h?.close();
});

const saved = async (file: string) => readPageLabelRanges(await PDFDocument.load(await onDisk(file)));

describe('page labels dialog', () => {
  it('sets labels with a live preview, refuses bad ranges, saves, then edits and removes them', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('labels.pdf', await makeFeatureDoc({ pages: 8 }));
      await openOnDisk(page, bridge, [file], 1);
      await button(page, 'Page labels…').click();
      const dialog = page.getByTestId('page-labels-dialog');
      await dialog.getByTestId('labels-empty').waitFor();
      assert.equal(await dialog.getByRole('button', { name: 'Apply' }).isDisabled(), true);
      await dialog.getByRole('button', { name: 'Add labels' }).click();
      await dialog.getByLabel('Range 1 style').selectOption('r');
      await dialog.getByRole('button', { name: 'Add a range' }).click();
      await dialog.getByLabel('Range 2 first page').fill('3');
      await dialog.getByLabel('Range 2 prefix').fill('A-');
      await dialog.getByLabel('Range 2 start').fill('10');
      const previews = dialog.getByTestId('label-preview');
      assert.match((await previews.nth(0).textContent()) ?? '', /i, ii/);
      assert.match((await previews.nth(1).textContent()) ?? '', /A-10, A-11, A-12, A-13, … A-15/);
      // A range that starts before the previous one is refused, and the dialog stays open.
      await dialog.getByLabel('Range 2 first page').fill('1');
      await dialog.getByRole('button', { name: 'Apply' }).click();
      await dialog.getByText(/must start after/).first().waitFor();
      await expectDirty(page, false);
      await dialog.getByLabel('Range 2 first page').fill('3');
      await dialog.getByRole('button', { name: 'Apply' }).click();
      await dialog.waitFor({ state: 'detached' });
      await expectDirty(page, true);
      // The toolbar shows the label of the current page.
      await page.getByTestId('page-label').filter({ hasText: '(i)' }).waitFor();
      assert.equal(await page.locator('.pw-thumb[data-page="2"] .pw-thumb-label').textContent(), 'ii');
      assert.equal(await page.locator('.pw-thumb[data-page="4"] .pw-thumb-label').textContent(), 'A-11');
      await button(page, 'Save').click();
      await expectDirty(page, false);
      await assertValidPdf(await onDisk(file), 8, 'with labels');
      assert.deepEqual(await saved(file), [
        { from: 0, style: 'r', prefix: '', start: 1 },
        { from: 2, style: 'D', prefix: 'A-', start: 10 },
      ]);
      // Reopen, change the style of the second range, then remove everything.
      await button(page, 'Page labels…').click();
      const again = page.getByTestId('page-labels-dialog');
      await again.getByTestId('label-row').nth(1).waitFor();
      assert.equal(await again.getByLabel('Range 2 prefix').inputValue(), 'A-');
      await again.getByLabel('Range 2 style').selectOption('D');
      await again.getByLabel('Range 2 prefix').fill('');
      await again.getByLabel('Range 2 start').fill('1');
      await again.getByRole('button', { name: 'Apply' }).click();
      await again.waitFor({ state: 'detached' });
      await button(page, 'Save').click();
      await expectDirty(page, false);
      assert.deepEqual(await saved(file), [
        { from: 0, style: 'r', prefix: '', start: 1 },
        { from: 2, style: 'D', prefix: '', start: 1 },
      ]);
      await button(page, 'Page labels…').click();
      const last = page.getByTestId('page-labels-dialog');
      await last.getByRole('button', { name: 'Remove all labels' }).click();
      await last.getByRole('button', { name: 'Apply' }).click();
      await last.waitFor({ state: 'detached' });
      await button(page, 'Save').click();
      await expectDirty(page, false);
      assert.deepEqual(await saved(file), []);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});
