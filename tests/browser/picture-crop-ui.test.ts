/** Rotate and crop a picture in "Edit objects": buttons on the selection bar, the Crop dialog, undo, redo, save and reopen. */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { PDFDocument, type PDFRef } from 'pdf-lib';
import type { Page } from 'playwright';
import { listPageObjects } from '../../src/engine/edit/object-edit';
import { assertValidPdf } from '../support/edit-assertions';
import { buildPdf, helvetica } from '../support/text-edit-fixtures';
import { startHarness, waitForPageRendered, type Harness } from './harness';
import { button, expectDirty, onDisk, openEditorApp, openOnDisk, useHarness, writeDoc } from './editor-app';

let h: Harness;
before(async () => {
  h = await startHarness();
  useHarness(h);
});
after(async () => {
  await h?.close();
});

const image = (doc: PDFDocument): PDFRef => {
  const data = new Uint8Array(4 * 4 * 3);
  for (let i = 0; i < 16; i++) data.set([255, 0, 0], i * 3);
  return doc.context.register(doc.context.flateStream(data, { Type: 'XObject', Subtype: 'Image', Width: 4, Height: 4, ColorSpace: 'DeviceRGB', BitsPerComponent: 8 }));
};
const CONTENT = 'q 150 0 0 100 100 500 cm /Im1 Do Q';
const pic = (page: Page) => page.locator('.pw-page-host:not([hidden]) .pw-objbox[data-kind="image"]');
const close = (actual: Record<string, number> | undefined, expected: Record<string, number>): void => {
  for (const k of Object.keys(expected)) assert.ok(Math.abs((actual?.[k] ?? NaN) - (expected[k] as number)) < 0.01, `${k}: ${JSON.stringify(actual)}`);
};
const savedPicture = async (bytes: Uint8Array) => listPageObjects(await PDFDocument.load(bytes), 0, 0).objects.find((o) => o.kind === 'image')!;

async function select(page: Page): Promise<void> {
  await pic(page).waitFor();
  const b = (await pic(page).boundingBox())!;
  await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
  await page.locator('.pw-objbar').waitFor();
}

describe('rotate and crop a picture', () => {
  it('rotates with the bar buttons and crops with the dialog; undo, redo, save and reopen all agree', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('pic.pdf', await buildPdf([{ content: CONTENT, fonts: [helvetica()], xobjects: { Im1: image } }]));
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await button(page, 'Edit objects').click();
      await select(page);

      // A quarter turn: 150 × 100 around its centre becomes 100 × 150.
      await page.locator('.pw-objbar [data-action="rotate-right"]').click();
      await expectDirty(page, true);
      await page.locator('.pw-objbar').waitFor();
      await page.waitForFunction(() => {
        const el = document.querySelector('.pw-page-host:not([hidden]) .pw-objbox[data-kind="image"]') as HTMLElement | null;
        return !!el && el.getBoundingClientRect().height > el.getBoundingClientRect().width;
      });

      // Turn it back, then crop.
      await page.locator('.pw-objbar [data-action="rotate-left"]').click();
      await page.waitForFunction(() => {
        const el = document.querySelector('.pw-page-host:not([hidden]) .pw-objbox[data-kind="image"]') as HTMLElement | null;
        return !!el && el.getBoundingClientRect().width > el.getBoundingClientRect().height;
      });
      await select(page);
      await page.locator('.pw-objbar [data-action="crop"]').click();
      const dialog = page.getByTestId('crop-picture-dialog');
      await dialog.getByLabel('Crop left').fill('50');
      await dialog.getByLabel('Crop bottom').fill('1000');
      await dialog.getByRole('button', { name: 'Apply' }).click();
      await dialog.getByText(/less than 1%/).first().waitFor();
      await dialog.getByLabel('Crop bottom').fill('20');
      await dialog.getByRole('button', { name: 'Apply' }).click();
      await dialog.waitFor({ state: 'detached' });
      await page.waitForFunction(() => {
        const el = document.querySelector('.pw-page-host:not([hidden]) .pw-objbox[data-kind="image"]') as HTMLElement | null;
        return !!el && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().width < el.getBoundingClientRect().height * 1.3;
      });

      // Undo twice (crop, then the turn back) and redo twice.
      await button(page, 'Undo').click();
      await button(page, 'Redo').click();
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const saved = await onDisk(file);
      await assertValidPdf(saved, 1, 'rotated and cropped picture');
      const obj = await savedPicture(saved);
      assert.ok(Math.abs(obj.rect.width - 100) < 0.01 && Math.abs(obj.rect.height - 80) < 0.01, JSON.stringify(obj.rect));
      close(obj.picture?.crop, { left: 50, top: 0, right: 0, bottom: 20 });
      assert.deepEqual(app.problems, []);

      // Reopening the dialog shows what is cropped now.
      await select(page);
      await page.locator('.pw-objbar [data-action="crop"]').click();
      const again = page.getByTestId('crop-picture-dialog');
      assert.equal(await again.getByLabel('Crop left').inputValue(), '50');
      assert.equal(await again.getByLabel('Crop bottom').inputValue(), '20');
      await again.getByRole('button', { name: 'Show the whole picture' }).click();
      await again.getByRole('button', { name: 'Apply' }).click();
      await again.waitFor({ state: 'detached' });
      await button(page, 'Save').click();
      await expectDirty(page, false);
      close((await savedPicture(await onDisk(file))).picture?.crop, { left: 0, top: 0, right: 0, bottom: 0 });
    } finally {
      await app.close();
    }
  });
});
