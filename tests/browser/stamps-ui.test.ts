/** Stamps and callouts in the application: choose a stamp (standard, custom wording, picture), place it with a click, draw a callout, list them, save. */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import type { Page } from 'playwright';
import { listAnnotations } from '../../src/engine/edit/annotations';
import { assertValidPdf } from '../support/edit-assertions';
import { quarters } from '../support/png';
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

const pageBox = (page: Page) => page.locator('.pw-page-host:not([hidden]) .pw-page[data-page="1"]');
async function click(page: Page, at: { x: number; y: number }): Promise<void> {
  const rect = (await pageBox(page).boundingBox())!;
  const s = rect.width / 612;
  await page.mouse.click(rect.x + at.x * s, rect.y + at.y * s);
}
async function drag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }): Promise<void> {
  const rect = (await pageBox(page).boundingBox())!;
  const s = rect.width / 612;
  await page.mouse.move(rect.x + from.x * s, rect.y + from.y * s);
  await page.mouse.down();
  await page.mouse.move(rect.x + to.x * s, rect.y + to.y * s, { steps: 6 });
  await page.mouse.up();
}
const waitLayer = (page: Page, tool?: string) => page.waitForSelector(`.pw-page-host:not([hidden]) .pw-annotlayer${tool ? `[data-tool="${tool}"]` : ''}`);

describe('stamps and callouts in the application', () => {
  it('places a standard stamp, a custom-wording stamp, a picture stamp and a callout; the panel lists them and the saved file has them', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('stamps.pdf', await buildPdf([{ content: 'BT /F1 14 Tf 72 700 Td (Contract text) Tj ET', fonts: [helvetica()] }]));
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await button(page, 'Comment').click();

      await page.getByLabel('Stamp', { exact: true }).selectOption('Approved');
      await waitLayer(page, 'stamp');
      await click(page, { x: 120, y: 100 });
      await expectDirty(page, true);

      await page.getByLabel('Stamp', { exact: true }).selectOption('custom');
      const dialog = page.getByTestId('custom-stamp-dialog');
      await dialog.waitFor();
      assert.ok(await dialog.getByRole('button', { name: 'Use this stamp' }).isDisabled(), 'needs wording first');
      await dialog.getByLabel('Stamp wording', { exact: true }).fill('REVIEWED');
      await dialog.getByLabel('Stamp second line', { exact: true }).fill('José');
      await dialog.getByRole('button', { name: 'Use this stamp' }).click();
      await waitLayer(page, 'stamp');
      await click(page, { x: 330, y: 100 });
      await page.waitForFunction(() => document.querySelectorAll('.pw-page-host:not([hidden]) .pw-annotlayer').length > 0);

      await page.getByLabel('Stamp', { exact: true }).selectOption('picture');
      await page.getByLabel('Stamp picture').setInputFiles({ name: 'logo.png', mimeType: 'image/png', buffer: Buffer.from(quarters()) });
      await waitLayer(page, 'stamp');
      await click(page, { x: 500, y: 170 });

      await button(page, 'Callout').click();
      await waitLayer(page, 'callout');
      // The page layer is rebuilt when the previous placement finishes committing; under heavy load the first drag can land on the old layer, so try once more if no text box opened.
      const area = page.getByLabel('Text', { exact: true });
      for (let attempt = 0; attempt < 2; attempt++) {
        await waitLayer(page, 'callout');
        await drag(page, { x: 60, y: 170 }, { x: 260, y: 170 });
        if (await area.waitFor({ timeout: attempt === 0 ? 4000 : 30000 }).then(() => true, () => false)) break;
      }
      await area.waitFor();
      await page.keyboard.type('Check the date');
      await page.keyboard.press('Enter');

      await button(page, 'Comments').first().click();
      const panel = page.getByTestId('comments-panel');
      await panel.locator('.pw-comment').nth(3).waitFor();
      const text = await panel.innerText();
      assert.equal((text.match(/Stamp/g) ?? []).length, 3, text);
      assert.match(text, /Text box/);
      assert.match(text, /Check the date/);

      await button(page, 'Save').click();
      await expectDirty(page, false);
      const saved = await onDisk(file);
      await assertValidPdf(saved, 1, 'stamped');
      const doc = await PDFDocument.load(saved);
      const list = listAnnotations(doc, [0]);
      assert.deepEqual(list.map((a) => a.subtype).sort(), ['FreeText', 'Stamp', 'Stamp', 'Stamp']);
      const callout = list.find((a) => a.subtype === 'FreeText')!;
      assert.equal(callout.contents, 'Check the date');
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});
