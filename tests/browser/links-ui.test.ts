/** The Links dialog in the real interface: reading, adding, changing, removing, undo, save, refusal of bad input. */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { readLinks } from '../../src/engine/edit/links';
import { pageInputValue, startHarness, waitForPageRendered, type Harness } from './harness';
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

const saved = async (file: string, page: number) => readLinks(await PDFDocument.load(await onDisk(file)), page);

describe('links dialog', () => {
  it('adds a web link and a page link, saves them, then changes and removes them with undo available', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('links.pdf', await makeFeatureDoc({ pages: 3 }));
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await button(page, 'Links…').click();
      const dialog = page.getByTestId('links-dialog');
      await dialog.getByTestId('links-empty').waitFor();
      // A web link: the address is checked when Apply is pressed, so a bad one keeps the dialog open.
      await dialog.getByRole('button', { name: 'Add a link' }).click();
      await dialog.getByLabel('Link 1 address').fill('javascript:alert(1)');
      await dialog.getByRole('button', { name: 'Apply' }).click();
      await dialog.getByText(/“javascript:” addresses are not allowed/).waitFor();
      await expectDirty(page, false);
      await dialog.getByLabel('Link 1 address').fill('https://example.org/docs');
      await dialog.getByRole('button', { name: 'Add a link' }).click();
      await dialog.getByLabel('Link 2 opens').selectOption('page');
      await dialog.getByLabel('Link 2 page').fill('9');
      await dialog.getByLabel('Link 2 left').fill('300');
      await dialog.getByRole('button', { name: 'Apply' }).click();
      await dialog.getByText(/page must be a number from 1 to 3/).waitFor();
      await dialog.getByLabel('Link 2 page').fill('3');
      await dialog.getByRole('button', { name: 'Apply' }).click();
      await dialog.waitFor({ state: 'detached' });
      await expectDirty(page, true);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      await assertValidPdf(await onDisk(file), 3, 'with links');
      const first = await saved(file, 0);
      assert.deepEqual(first.map((l) => [l.kind, l.uri ?? l.page]), [['uri', 'https://example.org/docs'], ['page', 2]]);
      assert.equal(first[1]!.rect.x0, 300);

      // Reopen: both are listed. Change the first address, remove the second.
      await button(page, 'Links…').click();
      const again = page.getByTestId('links-dialog');
      await again.getByTestId('link-row').nth(1).waitFor();
      assert.equal(await again.getByLabel('Link 1 address').inputValue(), 'https://example.org/docs');
      await again.getByLabel('Link 1 address').fill('mailto:team@example.org');
      await again.getByLabel('Remove link 2').click();
      await again.getByRole('button', { name: 'Apply' }).click();
      await again.waitFor({ state: 'detached' });
      await button(page, 'Save').click();
      await expectDirty(page, false);
      assert.deepEqual((await saved(file, 0)).map((l) => l.uri), ['mailto:team@example.org']);
      // Undo brings the old state back.
      await page.getByRole('button', { name: /^Undo/ }).first().click();
      await expectDirty(page, true);
      await button(page, 'Links…').click();
      await page.getByTestId('links-dialog').getByTestId('link-row').nth(1).waitFor();
      await page.keyboard.press('Escape');
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('lists links it cannot edit and leaves them alone; Apply stays off until something changes', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const doc = await PDFDocument.load(await makeFeatureDoc({ pages: 2 }));
      const ctx = doc.context;
      const odd = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [10, 10, 80, 30], A: { S: 'GoToR', F: ctx.obj('other.pdf') } }));
      doc.getPage(0).node.set(ctx.obj('Annots') as never, ctx.obj([odd]));
      const file = writeDoc('odd.pdf', await doc.save());
      await openOnDisk(page, bridge, [file], 1);
      await button(page, 'Links…').click();
      const dialog = page.getByTestId('links-dialog');
      await dialog.getByTestId('links-other').waitFor();
      assert.match((await dialog.getByTestId('links-other').textContent()) ?? '', /1 other link/);
      assert.equal(await dialog.getByRole('button', { name: 'Apply' }).isDisabled(), true);
      await page.keyboard.press('Escape');
      await expectDirty(page, false);
      assert.equal(await pageInputValue(page), '1');
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});
