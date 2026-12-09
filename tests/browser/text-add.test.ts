/** "Add text" in Edit text mode: click an empty place, type, Enter: a real line of text at that place; undo; save; editable afterwards. */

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

const boxes = (page: Page) => page.locator('.pw-page-host:not([hidden]) .pw-editbox:not(.is-locked)');
async function waitBoxes(page: Page, n: number): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && (await boxes(page).count()) !== n) await page.waitForTimeout(50);
  assert.equal(await boxes(page).count(), n);
}

describe('add text', () => {
  for (const dpr of [1, 1.75]) {
    it(`display scale ${dpr}: a click on empty page and typing puts a new editable line of text exactly there`, async () => {
      const { app, page, bridge } = await openEditorApp({ deviceScaleFactor: dpr });
      try {
        const file = writeDoc(`add-${dpr}.pdf`, await buildPdf([{ content: 'BT /F1 14 Tf 72 700 Td (Existing line of text.) Tj ET', fonts: [helvetica()] }]));
        await openOnDisk(page, bridge, [file], 1);
        await waitForPageRendered(page, 1);
        await button(page, 'Edit text').click();
        await waitBoxes(page, 1);
        await button(page, 'Add text').click();
        const rect = (await page.locator('.pw-page-host:not([hidden]) .pw-page[data-page="1"]').boundingBox())!;
        // A place well below the existing text and inside the window: 200 pt from the left, 250 pt from the top of the 792 pt page.
        const scale = rect.width / 612;
        const at = { x: rect.x + 200 * scale, y: rect.y + 250 * scale };
        await page.mouse.click(at.x, at.y);
        const input = page.getByLabel('New text');
        await input.waitFor();
        await page.keyboard.type('A brand new line.');
        await page.keyboard.press('Enter');
        await expectDirty(page, true);
        await waitBoxes(page, 2);
        await button(page, 'Save').click();
        await expectDirty(page, false);
        const saved = await onDisk(file);
        await assertValidPdf(saved, 1, 'text added');
        const l = listPageText(await PDFDocument.load(saved), 0, 0);
        const added = l.runs.find((r) => r.text === 'A brand new line.');
        assert.ok(added, l.runs.map((r) => r.text).join(' | '));
        assert.ok(Math.abs(added.rect.x - 200) <= 1.5, `starts ${added.rect.x.toFixed(1)} pt from the left, clicked at 200`);
        assert.ok(added.rect.y < 250 && added.rect.y + added.rect.height > 240, `the line sits at the click (${added.rect.y.toFixed(1)}..${(added.rect.y + added.rect.height).toFixed(1)} from the top, clicked at 250)`);
        assert.ok(l.runs.some((r) => r.text === 'Existing line of text.'), 'the existing text is kept');
        assert.ok(added.editable, 'the new text is ordinary page text and can be edited afterwards');
        assert.deepEqual(app.problems, []);
      } finally {
        await app.close();
      }
    });
  }

  it('undo removes the new text; Escape adds nothing; text that looks like a header token is refused', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('add-undo.pdf', await buildPdf([{ content: 'BT /F1 14 Tf 72 700 Td (Existing line of text.) Tj ET', fonts: [helvetica()] }]));
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await button(page, 'Edit text').click();
      await waitBoxes(page, 1);
      await button(page, 'Add text').click();
      const rect = (await page.locator('.pw-page-host:not([hidden]) .pw-page[data-page="1"]').boundingBox())!;
      await page.mouse.click(rect.x + rect.width / 2, rect.y + 300);
      await page.getByLabel('New text').waitFor();
      await page.keyboard.type('Never added');
      await page.keyboard.press('Escape');
      await expectDirty(page, false);
      await page.mouse.click(rect.x + rect.width / 2, rect.y + 300);
      await page.getByLabel('New text').waitFor();
      await page.keyboard.type('Page {page}');
      await page.keyboard.press('Enter');
      await expectDirty(page, false);
      await page.mouse.click(rect.x + rect.width / 2, rect.y + 300);
      await page.getByLabel('New text').waitFor();
      await page.keyboard.type('Added then undone');
      await page.keyboard.press('Enter');
      await expectDirty(page, true);
      await waitBoxes(page, 2);
      await button(page, 'Undo').click();
      await waitBoxes(page, 1);
      await expectDirty(page, false);
    } finally {
      await app.close();
    }
  });
});
