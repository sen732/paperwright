/** Comments as XFDF in the application: export from the Comments panel, delete the comments, import the file, and they come back. */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { Page } from 'playwright';
import { buildPdf, helvetica } from '../support/text-edit-fixtures';
import { button, expectDirty, openEditorApp, openOnDisk, useHarness, writeDoc } from './editor-app';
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
async function drag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }): Promise<void> {
  const rect = (await pageBox(page).boundingBox())!;
  const s = rect.width / 612;
  await page.mouse.move(rect.x + from.x * s, rect.y + from.y * s);
  await page.mouse.down();
  await page.mouse.move(rect.x + to.x * s, rect.y + to.y * s, { steps: 6 });
  await page.mouse.up();
}

describe('comments as XFDF in the application', () => {
  it('exports the comments to a file, and importing that file restores them after they were deleted', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('xfdf-ui.pdf', await buildPdf([{ content: 'BT /F1 14 Tf 72 700 Td (Some words) Tj ET', fonts: [helvetica()] }]));
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await button(page, 'Comment').click();
      await button(page, 'Rectangle').click();
      await page.waitForSelector('.pw-page-host:not([hidden]) .pw-annotlayer');
      await drag(page, { x: 100, y: 130 }, { x: 200, y: 180 });
      await expectDirty(page, true);
      await button(page, 'Ellipse').click();
      await page.waitForSelector('.pw-page-host:not([hidden]) .pw-annotlayer');
      await drag(page, { x: 260, y: 130 }, { x: 360, y: 180 });

      await button(page, 'Comments').first().click();
      const panel = page.getByTestId('comments-panel');
      await panel.locator('.pw-comment').nth(1).waitFor();

      // Downloads are not accepted in the test browser: capture what the page would save instead.
      await page.evaluate(() => {
        const w = window as unknown as { __blobs: Blob[]; __names: string[] };
        w.__blobs = [];
        w.__names = [];
        const create = URL.createObjectURL.bind(URL);
        URL.createObjectURL = (b: Blob | MediaSource) => (w.__blobs.push(b as Blob), create(b));
        HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
          w.__names.push(this.download);
        };
      });
      await panel.getByRole('button', { name: 'Export comments…' }).click();
      await page.waitForFunction(() => (window as unknown as { __names: string[] }).__names.length === 1);
      assert.equal(await page.evaluate(() => (window as unknown as { __names: string[] }).__names[0]), 'comments.xfdf');
      const xml = await page.evaluate(() => (window as unknown as { __blobs: Blob[] }).__blobs[0]!.text());
      assert.match(xml, /<xfdf xmlns="http:\/\/ns\.adobe\.com\/xfdf\/"/);
      assert.match(xml, /<square /);
      assert.match(xml, /<circle /);
      await panel.getByText('2 comments saved').waitFor();

      for (let i = 0; i < 2; i++) {
        await panel.locator('.pw-comment').first().getByRole('button', { name: 'Delete' }).click();
        await page.waitForFunction((n) => document.querySelectorAll('[data-testid="comments-panel"] .pw-comment').length === n, 1 - i);
      }

      await panel.getByLabel('Comments file').setInputFiles({ name: 'comments.xfdf', mimeType: 'application/xml', buffer: Buffer.from(xml) });
      await panel.locator('.pw-comment').nth(1).waitFor();
      assert.equal(await panel.locator('.pw-comment').count(), 2);
      assert.match(await panel.innerText(), /Rectangle/);
    } finally {
      await app.close();
    }
  });
});
