/** The Named destinations dialog in the real interface: add, refuse bad input, save, reopen, edit, remove. */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { readDestinations } from '../../src/engine/edit/destinations';
import { assertValidPdf } from '../support/edit-assertions';
import { makeFeatureDoc } from '../support/edit-fixtures';
import { startHarness, type Harness } from './harness';
import { button, expectDirty, onDisk, openEditorApp, openOnDisk, useHarness, writeDoc } from './editor-app';

let h: Harness;
before(async () => {
  h = await startHarness();
  useHarness(h);
});
after(async () => {
  await h?.close();
});

const saved = async (file: string) => readDestinations(await PDFDocument.load(await onDisk(file)));

describe('named destinations dialog', () => {
  it('adds destinations, refuses bad input, saves, then edits and removes them', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('dests.pdf', await makeFeatureDoc({ pages: 5 }));
      await openOnDisk(page, bridge, [file], 1);
      await button(page, 'Destinations…').click();
      const dialog = page.getByTestId('destinations-dialog');
      await dialog.getByTestId('destinations-empty').waitFor();
      await dialog.getByRole('button', { name: 'Add a destination' }).click();
      await dialog.getByLabel('Destination 1 name').fill('intro');
      await dialog.getByRole('button', { name: 'Add a destination' }).click();
      await dialog.getByLabel('Destination 2 name').fill('intro');
      await dialog.getByLabel('Destination 2 page').fill('4');
      await dialog.getByLabel('Destination 2 left').fill('72');
      await dialog.getByLabel('Destination 2 top').fill('600');
      // A repeated name is refused and the dialog stays open.
      await dialog.getByRole('button', { name: 'Apply' }).click();
      await dialog.getByText(/used twice/).first().waitFor();
      await expectDirty(page, false);
      await dialog.getByLabel('Destination 2 name').fill('summary');
      await dialog.getByLabel('Destination 2 page').fill('9');
      await dialog.getByRole('button', { name: 'Apply' }).click();
      await dialog.getByText(/page must be a number from 1 to 5/).first().waitFor();
      await dialog.getByLabel('Destination 2 page').fill('4');
      await dialog.getByRole('button', { name: 'Apply' }).click();
      await dialog.waitFor({ state: 'detached' });
      await expectDirty(page, true);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      await assertValidPdf(await onDisk(file), 5, 'with destinations');
      assert.deepEqual((await saved(file)).map((d) => [d.name, d.page, d.left, d.top]), [
        ['intro', 0, undefined, undefined],
        ['summary', 3, 72, 600],
      ]);
      // Reopen: both are listed; remove the first, move the second.
      await button(page, 'Destinations…').click();
      const again = page.getByTestId('destinations-dialog');
      await again.getByTestId('destination-row').nth(1).waitFor();
      assert.equal(await again.getByLabel('Destination 2 name').inputValue(), 'summary');
      await again.getByRole('button', { name: 'Remove destination 1' }).click();
      await again.getByLabel('Destination 1 page').fill('5');
      await again.getByRole('button', { name: 'Apply' }).click();
      await again.waitFor({ state: 'detached' });
      await button(page, 'Save').click();
      await expectDirty(page, false);
      assert.deepEqual((await saved(file)).map((d) => [d.name, d.page, d.left, d.top]), [['summary', 4, 72, 600]]);
    } finally {
      await app.close();
    }
  });
});
