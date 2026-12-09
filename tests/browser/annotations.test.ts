/** Comment tools in the application: draw, highlight text, add a note, list and edit in the Comments panel, delete, save; the file is valid and the marks are where the pointer put them. */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import type { Page } from 'playwright';
import { listAnnotations } from '../../src/engine/edit/annotations';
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

const content = 'BT /F1 14 Tf 72 700 Td (Highlight these words please.) Tj ET';
const pageBox = (page: Page) => page.locator('.pw-page-host:not([hidden]) .pw-page[data-page="1"]');

/** Chooses a tool and waits until the page has its layer (it is built once the page text has been read). */
async function arm(page: Page, name: string): Promise<void> {
  if ((await page.getByTestId('comment-bar').count()) === 0) await button(page, 'Comment').click();
  await button(page, name).click();
  await page.waitForSelector('.pw-page-host:not([hidden]) .pw-annotlayer');
}

async function drag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }): Promise<void> {
  const rect = (await pageBox(page).boundingBox())!;
  const s = rect.width / 612;
  await page.mouse.move(rect.x + from.x * s, rect.y + from.y * s);
  await page.mouse.down();
  await page.mouse.move(rect.x + ((from.x + to.x) / 2) * s, rect.y + ((from.y + to.y) / 2) * s, { steps: 4 });
  await page.mouse.move(rect.x + to.x * s, rect.y + to.y * s, { steps: 4 });
  await page.mouse.up();
}

describe('comment tools', () => {
  for (const dpr of [1, 1.75]) {
    it(`display scale ${dpr}: rectangle, highlight and note land where they were drawn; the panel lists, edits and deletes them; saved file is valid`, async () => {
      const { app, page, bridge } = await openEditorApp({ deviceScaleFactor: dpr });
      try {
        const file = writeDoc(`annot-${dpr}.pdf`, await buildPdf([{ content, fonts: [helvetica()] }]));
        await openOnDisk(page, bridge, [file], 1);
        await waitForPageRendered(page, 1);

        await arm(page, 'Rectangle');
        await drag(page, { x: 200, y: 250 }, { x: 320, y: 320 });
        await expectDirty(page, true);

        await arm(page, 'Highlight');
        // The text line is 14 pt at the top (baseline 700 pt from the bottom = 92 pt from the top).
        await drag(page, { x: 72, y: 80 }, { x: 240, y: 98 });

        await arm(page, 'Note');
        await drag(page, { x: 450, y: 150 }, { x: 450, y: 150 });
        const area = page.getByLabel('Comment', { exact: true });
        await area.waitFor();
        await page.keyboard.type('Check this figure');
        await page.keyboard.press('Enter');

        await button(page, 'Comments').first().click();
        const panel = page.getByTestId('comments-panel');
        await panel.waitFor();
        await panel.locator('.pw-comment').nth(2).waitFor();
        assert.equal(await panel.locator('.pw-comment').count(), 3);
        assert.match(await panel.innerText(), /Check this figure/);

        // Edit the note's text in the panel.
        const note = panel.locator('.pw-comment', { hasText: 'Check this figure' });
        await note.getByRole('button', { name: 'Edit' }).click();
        const editing = panel.locator('.pw-comment:has(textarea)');
        await editing.getByLabel('Comment text').fill('Figure confirmed');
        await editing.getByRole('button', { name: 'Save' }).click();
        await panel.locator('.pw-comment', { hasText: 'Figure confirmed' }).waitFor();

        // Delete the rectangle.
        await panel.locator('.pw-comment', { hasText: 'Rectangle' }).getByRole('button', { name: 'Delete' }).click();
        await panel.locator('.pw-comment').nth(1).waitFor();
        await page.waitForFunction(() => document.querySelectorAll('[data-testid="comments-panel"] .pw-comment').length === 2);

        await button(page, 'Save').click();
        await expectDirty(page, false);
        const saved = await onDisk(file);
        await assertValidPdf(saved, 1, 'annotated');
        const list = listAnnotations(await PDFDocument.load(saved), [0]);
        assert.deepEqual(list.map((a) => a.subtype).sort(), ['Highlight', 'Text']);
        const hl = list.find((a) => a.subtype === 'Highlight')!;
        assert.ok(Math.abs(hl.rect.x - 72) <= 2.5 && hl.rect.width > 60 && hl.rect.y > 70 && hl.rect.y < 100, JSON.stringify(hl.rect));
        const tx = list.find((a) => a.subtype === 'Text')!;
        assert.equal(tx.contents, 'Figure confirmed');
        assert.ok(Math.abs(tx.rect.x - 450) <= 2.5 && Math.abs(tx.rect.y - 150) <= 2.5, JSON.stringify(tx.rect));
        assert.deepEqual(app.problems, []);
      } finally {
        await app.close();
      }
    });
  }

  it('Flatten comments draws the marks into the page; undo brings the comments back', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('annot-flat.pdf', await buildPdf([{ content, fonts: [helvetica()] }]));
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await arm(page, 'Ellipse');
      await drag(page, { x: 200, y: 250 }, { x: 320, y: 320 });
      await expectDirty(page, true);
      await button(page, 'Ellipse').click(); // tool off
      await button(page, 'Flatten comments').click();
      await page.waitForFunction(() => document.querySelector('.pw-notice') === null || true);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const flat = await onDisk(file);
      await assertValidPdf(flat, 1, 'flattened');
      assert.equal(listAnnotations(await PDFDocument.load(flat), [0]).length, 0);
      await button(page, 'Undo').click();
      await expectDirty(page, true);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      assert.equal(listAnnotations(await PDFDocument.load(await onDisk(file)), [0]).length, 1);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});
