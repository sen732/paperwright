/** Add picture and Background dialogs in the real interface: choose a file, place it, save, and look at the drawn page. */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { startHarness, type Harness } from './harness';
import { button, expectDirty, onDisk, openEditorApp, openOnDisk, useHarness, writeDoc } from './editor-app';
import { makeFeatureDoc } from '../support/edit-fixtures';
import { assertValidPdf } from '../support/edit-assertions';
import { quarters } from '../support/png';
import { near, render } from '../support/pixel-render';

let h: Harness;
before(async () => {
  h = await startHarness();
  useHarness(h);
});
after(async () => {
  await h?.close();
});

const png = (name: string) => ({ name, mimeType: 'image/png', buffer: Buffer.from(quarters(8)) });

describe('pictures and backgrounds in the interface', () => {
  it('adds a picture to the current page, refuses a file that is not a picture, and saves a file that draws it', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('pic.pdf', await makeFeatureDoc({ pages: 2 }));
      await openOnDisk(page, bridge, [file], 1);
      await button(page, 'Add picture…').click();
      const dialog = page.getByTestId('add-picture-dialog');
      assert.equal(await dialog.getByRole('button', { name: 'Add picture' }).isDisabled(), true);
      await dialog.getByLabel('Picture file').setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('not a picture') });
      await dialog.getByText('Only PNG and JPEG pictures can be used.').waitFor();
      await dialog.getByLabel('Picture file').setInputFiles(png('colours.png'));
      await dialog.getByText(/colours\.png \(8 × 8\)/).waitFor();
      await dialog.getByLabel('Picture left').fill('10');
      await dialog.getByLabel('Picture top').fill('10');
      await dialog.getByLabel('Picture width').fill('60');
      assert.equal(await dialog.getByLabel('Picture height').inputValue(), '60', 'the shape is kept');
      await dialog.getByRole('button', { name: 'Add picture' }).click();
      await dialog.waitFor({ state: 'detached' });
      await expectDirty(page, true);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const bytes = await onDisk(file);
      await assertValidPdf(bytes, 2, 'with a picture');
      const shot = render(bytes, 1);
      near(shot.at(20, 20), [255, 0, 0], 'red quarter');
      near(shot.at(60, 20), [0, 200, 0], 'green quarter');
      near(shot.at(20, 60), [0, 0, 255], 'blue quarter');
      near(shot.at(60, 60), [255, 255, 0], 'yellow quarter');
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('gives chosen pages a colour background, and undo takes it away', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const plain = await PDFDocument.create();
      for (let i = 0; i < 3; i++) plain.addPage([200, 300]);
      const file = writeDoc('bg.pdf', await plain.save());
      await openOnDisk(page, bridge, [file], 1);
      await button(page, 'Background…').click();
      const dialog = page.getByTestId('background-dialog');
      await dialog.getByLabel('Background colour').fill('#336699');
      await dialog.getByLabel('Background pages').selectOption('range');
      await dialog.getByLabel('Background page range').fill('2-3');
      await dialog.getByRole('button', { name: 'Apply background' }).click();
      await dialog.waitFor({ state: 'detached' });
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const bytes = await onDisk(file);
      await assertValidPdf(bytes, 3, 'with a background');
      near(render(bytes, 2).at(3, 3), [0x33, 0x66, 0x99], 'page 2 corner', 6);
      near(render(bytes, 3).at(3, 3), [0x33, 0x66, 0x99], 'page 3 corner', 6);
      near(render(bytes, 1).at(3, 3), [255, 255, 255], 'page 1 corner is untouched', 6);
      await page.getByRole('button', { name: /^Undo/ }).first().click();
      await expectDirty(page, true);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});
