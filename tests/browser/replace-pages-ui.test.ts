/** Replacing pages, and dragging pages into another open document, through the real interface and the saved files. */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { Page } from 'playwright';
import { assertValidPdf } from '../support/edit-assertions';
import { makeFeatureDoc } from '../support/edit-fixtures';
import { button, expectDirty, expectThumbCount, isDirty, onDisk, openEditorApp, openOnDisk, pickThumb, useHarness, writeDoc } from './editor-app';
import { startHarness, waitForPageRendered, type Harness } from './harness';

let h: Harness;
before(async () => {
  h = await startHarness();
  useHarness(h);
});
after(async () => {
  await h?.close();
});

const make = (pages: number, label = '') => makeFeatureDoc({ pages, label });
const shown = async (file: string, pages: number): Promise<string[]> => (await assertValidPdf(await onDisk(file), pages)).texts.map((t) => /(New )?\D*(\d+)/.exec(t)!).map((m) => `${m[1] ?? ''}${m[2]}`);
const thumb = (page: Page, n: number) => page.locator(`.pw-thumb-host:not([hidden]) .pw-thumb[data-page="${n}"]`);
async function save(page: Page): Promise<void> {
  await button(page, 'Save').click();
  await expectDirty(page, false);
}

describe('replacing pages in the application', () => {
  it('replaces the chosen pages by pages of a file, says what will happen, and undoes it', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('target.pdf', await make(5));
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await pickThumb(page, 2);
      await pickThumb(page, 3, ['Shift']);
      await button(page, 'Replace pages…').click();
      const d = page.getByTestId('replace-pages-dialog');
      assert.equal(await d.getByLabel('Pages to replace').inputValue(), '2-3');
      const go = d.getByRole('button', { name: 'Replace', exact: true });
      assert.equal(await go.isDisabled(), true, 'nothing to do before a file is chosen');
      bridge.nextPick = writeDoc('source.pdf', await make(4, 'New '));
      await d.getByRole('button', { name: /Choose the PDF/ }).click();
      await d.getByText('source.pdf').waitFor();
      assert.equal(await d.getByLabel('Pages to take').inputValue(), '1-2', 'as many pages as are replaced');
      await d.getByText('2 pages will be replaced.').waitFor();
      await d.getByLabel('Pages to take').fill('2-4');
      await d.getByText('2 pages will be replaced by 3 pages. The document gets 1 page longer.').waitFor();
      await d.getByLabel('Pages to take').fill('9');
      await d.getByText(/outside the document/).waitFor();
      assert.equal(await go.isDisabled(), true);
      await d.getByLabel('Pages to take').fill('2-4');
      await go.click();
      await expectThumbCount(page, 6);
      await save(page);
      assert.deepEqual(await shown(file, 6), ['1', 'New 2', 'New 3', 'New 4', '4', '5']);
      await button(page, 'Undo').click();
      await expectThumbCount(page, 5);
      await save(page);
      assert.deepEqual(await shown(file, 5), ['1', '2', '3', '4', '5']);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('drags pages onto another tab and drops them among its pages; the first document stays as it is', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const a = writeDoc('a.pdf', await make(4, 'New '));
      const b = writeDoc('b.pdf', await make(3));
      await openOnDisk(page, bridge, [b, a], 2);
      await page.getByRole('tab', { name: 'a.pdf' }).click();
      await waitForPageRendered(page, 1);
      await pickThumb(page, 2);
      await pickThumb(page, 3, ['Shift']);
      const from = (await thumb(page, 2).boundingBox())!;
      const tab = (await page.getByRole('tab', { name: 'b.pdf' }).boundingBox())!;
      await page.mouse.move(from.x + 20, from.y + 20);
      await page.mouse.down();
      await page.mouse.move(from.x + 30, from.y + 10, { steps: 3 });
      await page.mouse.move(tab.x + tab.width / 2, tab.y + tab.height / 2, { steps: 5 });
      await page.mouse.move(tab.x + tab.width / 2 + 2, tab.y + tab.height / 2);
      await page.waitForFunction(() => document.querySelector('.pw-tab.is-active')?.textContent?.includes('b.pdf'));
      const at = (await thumb(page, 2).boundingBox())!;
      await page.mouse.move(at.x + 20, at.y + 8, { steps: 5 });
      await page.mouse.up();
      await expectThumbCount(page, 5);
      await save(page);
      assert.deepEqual(await shown(b, 5), ['1', 'New 2', 'New 3', '2', '3']);
      await page.getByRole('tab', { name: 'a.pdf' }).click();
      await expectThumbCount(page, 4);
      assert.equal(await isDirty(page), false);
      // dragging inside one document still moves the chosen pages (2 and 3)
      const p1 = (await thumb(page, 1).boundingBox())!;
      const p2 = (await thumb(page, 2).boundingBox())!;
      await page.mouse.move(p2.x + 20, p2.y + 20);
      await page.mouse.down();
      await page.mouse.move(p2.x + 25, p2.y + 10, { steps: 3 });
      await page.mouse.move(p1.x + 20, p1.y + 5, { steps: 5 });
      await page.mouse.up();
      await expectDirty(page, true);
      await save(page);
      assert.deepEqual(await shown(a, 4), ['New 2', 'New 3', 'New 1', 'New 4']);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});
