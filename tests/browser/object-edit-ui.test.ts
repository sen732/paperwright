/** "Edit objects" in the real interface: select, drag, resize, delete, undo and save, on a picture and a shape. */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { PDFDocument, type PDFRef } from 'pdf-lib';
import type { Page } from 'playwright';
import { listPageObjects } from '../../src/engine/edit/object-edit';
import { startHarness, waitForPageRendered, type Harness } from './harness';
import { button, expectDirty, onDisk, openEditorApp, openOnDisk, useHarness, writeDoc } from './editor-app';
import { installProbe, resetProbe, stopProbe } from './stability-probe';
import { assertValidPdf } from '../support/edit-assertions';
import { buildPdf, helvetica } from '../support/text-edit-fixtures';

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
const CONTENT = 'q 150 0 0 100 100 500 cm /Im1 Do Q 0 0.5 0 rg 350 100 100 60 re f';
const boxes = (page: Page) => page.locator('.pw-page-host:not([hidden]) .pw-objbox');

async function until(page: Page, check: () => Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await page.waitForTimeout(50);
  }
  const notices = await page.locator('.pw-notice').allTextContents().catch(() => []);
  assert.fail(`timed out waiting for ${what}; notices: ${JSON.stringify(notices)}`);
}

async function savedObjects(bytes: Uint8Array) {
  return listPageObjects(await PDFDocument.load(bytes), 0, 0).objects;
}

describe('edit objects', () => {
  it('lists the picture and the shape; dragging moves the picture, a corner resizes it, undo restores it, and the file is valid', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('objects.pdf', await buildPdf([{ content: CONTENT, fonts: [helvetica()], xobjects: { Im1: image } }]));
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await button(page, 'Edit objects').click();
      await until(page, async () => (await boxes(page).count()) === 2, 'two object boxes');
      await installProbe(page);
      await resetProbe(page);

      const pic = page.locator('.pw-page-host:not([hidden]) .pw-objbox[data-kind="image"]');
      const b0 = (await pic.boundingBox())!;
      const cx = b0.x + b0.width / 2;
      const cy = b0.y + b0.height / 2;
      await page.mouse.move(cx, cy);
      await page.mouse.down();
      await page.mouse.move(cx + 40, cy + 30, { steps: 5 });
      await page.mouse.up();
      await expectDirty(page, true);
      await until(page, async () => {
        const b = await pic.boundingBox();
        return !!b && Math.abs(b.x - (b0.x + 40)) < 2 && Math.abs(b.y - (b0.y + 30)) < 2;
      }, 'the box to follow the picture');

      // Resize from the bottom-right corner.
      const b1 = (await pic.boundingBox())!;
      await until(page, async () => (await pic.locator('.pw-objhandle').count()) === 4, 'the moved picture to stay selected');
      await page.mouse.move(b1.x + b1.width - 1, b1.y + b1.height - 1);
      await page.mouse.down();
      await page.mouse.move(b1.x + b1.width + 29, b1.y + b1.height + 19, { steps: 5 });
      await page.mouse.up();
      await until(page, async () => {
        const b = await pic.boundingBox();
        return !!b && b.width > b1.width + 20;
      }, 'the box to grow');
      const report = await stopProbe(page);
      assert.equal(report.viewerHostsCreated + report.thumbHostsCreated, 0, 'the viewer was not rebuilt');
      assert.equal(report.blankPageFrames, 0, 'no page flashed blank');

      await button(page, 'Undo').click();
      await button(page, 'Undo').click();
      await expectDirty(page, false);
      await button(page, 'Redo').click();
      await button(page, 'Redo').click();
      await expectDirty(page, true);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const saved = await onDisk(file);
      await assertValidPdf(saved, 1, 'moved and resized picture saved');
      const img = (await savedObjects(saved)).find((o) => o.kind === 'image')!;
      const scale = b0.width / 150; // screen pixels per point
      assert.ok(Math.abs(img.rect.x - (100 + 40 / scale)) < 1.5 && Math.abs(img.rect.y - (192 + 30 / scale)) < 1.5, `moved by (40, 30) screen px: ${JSON.stringify(img.rect)}`);
      assert.ok(Math.abs(img.rect.width - (150 + 30 / scale)) < 2 && Math.abs(img.rect.height - (100 + 20 / scale)) < 2, `grown by (30, 20) screen px: ${JSON.stringify(img.rect)}`);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('deletes the selected picture with the Delete key, and removes its data on save', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('delete.pdf', await buildPdf([{ content: CONTENT, fonts: [helvetica()], xobjects: { Im1: image } }]));
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await button(page, 'Edit objects').click();
      await until(page, async () => (await boxes(page).count()) === 2, 'two object boxes');
      const pic = page.locator('.pw-page-host:not([hidden]) .pw-objbox[data-kind="image"]');
      await pic.click();
      await page.keyboard.press('Delete');
      await expectDirty(page, true);
      await until(page, async () => (await boxes(page).count()) === 1, 'the picture box to go');
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const saved = await onDisk(file);
      await assertValidPdf(saved, 1, 'picture deleted');
      assert.equal((await savedObjects(saved)).filter((o) => o.kind === 'image').length, 0);
      assert.equal((await savedObjects(saved)).filter((o) => o.kind === 'path').length, 1);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('the two editing modes exclude each other, and leaving the mode removes the boxes', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('modes.pdf', await buildPdf([{ content: `BT /F1 14 Tf 72 700 Td (Some text) Tj ET ${CONTENT}`, fonts: [helvetica()], xobjects: { Im1: image } }]));
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await button(page, 'Edit objects').click();
      await until(page, async () => (await boxes(page).count()) === 2, 'object boxes');
      await button(page, 'Edit text').click();
      await until(page, async () => (await page.locator('.pw-page-host:not([hidden]) .pw-editbox').count()) > 0, 'text boxes');
      assert.equal(await boxes(page).count(), 0);
      await button(page, 'Edit text').click();
      await until(page, async () => (await page.locator('.pw-editbox').count()) === 0, 'text boxes to go');
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});
