/** Drawing shapes into the page, and linking selected text, in the running interface. */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import type { Page } from 'playwright';
import { listAnnotations } from '../../src/engine/edit/annotations';
import { readLinks } from '../../src/engine/edit/links';
import { listPageObjects } from '../../src/engine/edit/object-edit';
import { assertValidPdf } from '../support/edit-assertions';
import { makeFeatureDoc } from '../support/edit-fixtures';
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
const PAGE = '.pw-page-host:not([hidden]) .pw-page[data-page="1"]';
const near = (a: number, b: number, by: number, what: string): void => assert.ok(Math.abs(a - b) <= by, `${what}: ${a}, wanted ${b}`);

async function frame(page: Page): Promise<{ at(x: number, y: number): [number, number] }> {
  const box = (await page.locator(PAGE).boundingBox())!;
  const s = box.width / 612;
  return { at: (x, y) => [box.x + x * s, box.y + y * s] };
}
async function drag(page: Page, a: [number, number], b: [number, number]): Promise<void> {
  await page.mouse.move(...a);
  await page.mouse.down();
  await page.mouse.move((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, { steps: 3 });
  await page.mouse.move(...b, { steps: 3 });
  await page.mouse.up();
}
const layerReady = (page: Page, tool: string) => page.locator(`${PAGE} .pw-annotlayer[data-tool="${tool}"]:not(.is-busy)`).waitFor();

describe('shapes and links on the page', () => {
  it('draws a filled rectangle and an arrow into the page; Edit objects then deletes one; undo brings it back', async () => {
    const file = writeDoc('shapes.pdf', await makeFeatureDoc({ pages: 1, size: [612, 792] } as never));
    const { app, page, bridge } = await openEditorApp();
    try {
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      const start = listPageObjects(await PDFDocument.load(await onDisk(file)), 0, 0).objects.length;
      await button(page, 'Shapes').click();
      const panel = page.getByTestId('shapes-panel');
      await panel.getByLabel('Fill').check();
      await panel.getByLabel('Fill colour').fill('#00ff00');
      await panel.getByLabel('Line width').selectOption('3');
      await layerReady(page, 'shape-square');
      const f = await frame(page);
      await drag(page, f.at(200, 200), f.at(300, 260));
      await expectDirty(page, true);
      await panel.getByRole('button', { name: 'Arrow' }).click();
      await layerReady(page, 'shape-arrow');
      const g = await frame(page);
      await drag(page, g.at(320, 230), g.at(420, 230));
      await page.locator('.pw-pagebar').getByRole('button', { name: 'Save', exact: true }).click();
      await expectDirty(page, false);
      const doc = await PDFDocument.load(await onDisk(file));
      assert.equal(listAnnotations(doc, [0]).length, 0, 'not comments');
      const objects = listPageObjects(doc, 0, 0).objects;
      assert.equal(objects.length, start + 2);
      const box = objects.find((o) => Math.abs(o.rect.width - 103) < 3)!;
      near(box.rect.x, 198.5, 2, 'left');
      near(box.rect.y, 198.5, 2, 'top');
      near(box.rect.height, 63, 3, 'height');

      await button(page, 'Edit objects').click();
      await panel.waitFor({ state: 'detached' });
      const boxes = page.locator('.pw-page-host:not([hidden]) .pw-objbox');
      await page.waitForFunction((n) => document.querySelectorAll('.pw-page-host:not([hidden]) .pw-objbox').length === n, start + 2);
      const k = await frame(page);
      await page.mouse.click(...k.at(250, 230));
      await page.keyboard.press('Delete');
      await page.waitForFunction((n) => document.querySelectorAll('.pw-page-host:not([hidden]) .pw-objbox').length === n, start + 1);
      await button(page, 'Undo').click();
      await page.waitForFunction((n) => document.querySelectorAll('.pw-page-host:not([hidden]) .pw-objbox').length === n, start + 2);
      assert.equal(await boxes.count(), start + 2);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('links the selected text, and text marked by dragging; bare addresses are completed and bad ones explained', async () => {
    const file = writeDoc('links.pdf', await makeFeatureDoc({ pages: 3 }));
    const { app, page, bridge } = await openEditorApp();
    try {
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      const span = page.locator(`${PAGE} .textLayer span`).filter({ hasText: /\S/ }).first();
      const text = (await span.boundingBox())!;
      await page.mouse.dblclick(text.x + 6, text.y + text.height / 2);
      const chosen = await page.evaluate(() => document.getSelection()!.toString().trim());
      assert.ok(chosen.length > 0);
      const where = await page.evaluate((sel) => {
        const p = document.querySelector(sel)!.getBoundingClientRect();
        const r = document.getSelection()!.getRangeAt(0).getBoundingClientRect();
        return { x: (r.left - p.left) / p.width, y: (r.top - p.top) / p.height, w: r.width / p.width };
      }, PAGE);
      await button(page, 'Add link').click();
      const dialog = page.getByTestId('add-link-dialog');
      await dialog.getByLabel('Address', { exact: true }).fill('java script');
      await dialog.getByRole('button', { name: 'Add link' }).click();
      await dialog.getByRole('alert').waitFor();
      await dialog.getByLabel('Address', { exact: true }).fill('example.com/help');
      await page.keyboard.press('Enter');
      await dialog.waitFor({ state: 'detached' });
      await expectDirty(page, true);

      await button(page, 'Add link').click();
      await layerReady(page, 'link');
      await waitForPageRendered(page, 1);
      // the text of the page is laid out again after the change: take its place once it has stopped being replaced
      let t2 = { x: 0, y: 0, width: 0, height: 0 };
      for (let same = 0, tries = 0; same < 3; tries++) {
        assert.ok(tries < 200, 'the text of the page keeps changing');
        const now = await span.boundingBox();
        same = now && now.x === t2.x && now.y === t2.y && now.width === t2.width ? same + 1 : 0;
        if (now) t2 = now;
        await page.waitForTimeout(50);
      }
      await drag(page, [t2.x + 1, t2.y + t2.height / 2], [t2.x + t2.width - 1, t2.y + t2.height / 2]);
      await dialog.getByLabel('Page', { exact: true }).fill('9');
      await dialog.getByRole('button', { name: 'Add link' }).click();
      await dialog.getByText('from 1 to 3').waitFor();
      await dialog.getByLabel('Page', { exact: true }).fill('3');
      await dialog.getByRole('button', { name: 'Add link' }).click();
      await dialog.waitFor({ state: 'detached' });
      await page.waitForTimeout(100);
      await page.locator('.pw-pagebar').getByRole('button', { name: 'Save', exact: true }).click();
      await expectDirty(page, false);
      await button(page, 'Links…').click();
      await page.getByTestId('links-dialog').getByText('this page is 612 × 792').waitFor();
      assert.equal(await page.getByTestId('link-row').count(), 2);
      await page.keyboard.press('Escape');
      const bytes = await onDisk(file);
      await assertValidPdf(bytes, 3);
      const doc = await PDFDocument.load(bytes);
      const size = doc.getPage(0).getSize();
      const links = readLinks(doc, 0);
      assert.equal(links.length, 2);
      assert.equal(links[0]!.uri, 'https://example.com/help');
      near(links[0]!.rect.x0, where.x * size.width, 2, 'left of the link');
      near(links[0]!.rect.x1 - links[0]!.rect.x0, where.w * size.width, 3, 'width of the link');
      near(size.height - links[0]!.rect.y1, where.y * size.height, 3, 'top of the link');
      assert.equal(links[1]!.page, 2);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});
