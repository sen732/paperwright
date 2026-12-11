/** The Bookmarks panel in the real interface: reading, going to a page, adding, renaming, moving, deleting, undo, save. */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { readBookmarks } from '../../src/engine/edit/bookmarks';
import { pageInputValue, startHarness, waitForPageRendered, type Harness } from './harness';
import { button, expectDirty, onDisk, openEditorApp, openOnDisk, useHarness, waitForThumbs, writeDoc } from './editor-app';
import { makeFeatureDoc } from '../support/edit-fixtures';
import { assertValidPdf } from '../support/edit-assertions';
import type { Page } from 'playwright';

let h: Harness;
before(async () => {
  h = await startHarness();
  useHarness(h);
});
after(async () => {
  await h?.close();
});

const rows = (page: Page) => page.getByTestId('bookmark-row');
const titles = async (page: Page): Promise<string[]> => (await rows(page).locator('.pw-bookmark-title').allTextContents());
async function saved(file: string): Promise<string[]> {
  const read = readBookmarks(await PDFDocument.load(await onDisk(file)));
  const out: string[] = [];
  const walk = (nodes: typeof read.nodes, depth: number): void => nodes.forEach((n) => (out.push(`${'  '.repeat(depth)}${n.title}@${n.page}`), walk(n.children, depth + 1)));
  walk(read.nodes, 0);
  return out;
}
async function until(page: Page, check: () => Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await page.waitForTimeout(50);
  }
  const shown = await titles(page).catch(() => []);
  const dirty = await page.getByTestId('dirty-indicator').count().catch(() => -1);
  const notices = await page.locator('.pw-notice').allTextContents().catch(() => []);
  const undo = await page.getByRole('button', { name: /^Undo/ }).first().evaluate((b) => ({ title: b.getAttribute('title'), disabled: (b as HTMLButtonElement).disabled })).catch(() => null);
  const redo = await page.getByRole('button', { name: /^Redo/ }).first().evaluate((b) => ({ title: b.getAttribute('title'), disabled: (b as HTMLButtonElement).disabled })).catch(() => null);
  const renaming = await page.getByLabel('Bookmark name').count().catch(() => -1);
  assert.fail(`timed out waiting for ${what}. Rows: ${JSON.stringify(shown)}; dirty indicators: ${dirty}; notices: ${JSON.stringify(notices)}; undo: ${JSON.stringify(undo)}; redo: ${JSON.stringify(redo)}; rename inputs open: ${renaming}`);
}

describe('bookmarks panel', () => {
  it('shows the bookmarks, goes to the page when one is clicked, and keeps thumbnails working when you switch tabs', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('bm.pdf', await makeFeatureDoc({ pages: 6, outlines: true }));
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await page.getByRole('button', { name: 'Bookmarks', exact: true }).click();
      await until(page, async () => (await rows(page).count()) > 0, 'bookmark rows');
      // The fixture has three open chapters, each with one child: all six show, the children one level in.
      assert.deepEqual(await titles(page), ['Bookmark 1', 'Bookmark 2', 'Bookmark 3', 'Bookmark 4', 'Bookmark 5', 'Bookmark 6']);
      assert.equal(await rows(page).filter({ hasText: 'Bookmark 2' }).getAttribute('aria-level'), '2');
      await rows(page).filter({ hasText: 'Bookmark 1' }).locator('.pw-bookmark-twisty').click();
      await until(page, async () => !(await titles(page)).includes('Bookmark 2'), 'the child to hide after closing its parent');
      await rows(page).filter({ hasText: 'Bookmark 1' }).locator('.pw-bookmark-twisty').click();
      await until(page, async () => (await titles(page)).includes('Bookmark 2'), 'the child to show again');
      await rows(page).filter({ hasText: 'Bookmark 5' }).click();
      await until(page, async () => (await pageInputValue(page)) === '5', 'the viewer to go to page 5');
      await page.getByRole('button', { name: 'Pages', exact: true }).click();
      await waitForThumbs(page, 6);
      await page.waitForFunction(() => Array.from(document.querySelectorAll('.pw-thumb-host:not([hidden]) .pw-thumb canvas')).some((c) => (c as HTMLCanvasElement).width > 1), undefined, { timeout: 15_000 });
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('adds a bookmark for the current page and names it; undo steps back through both, redo restores them, and the saved file has it', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('add.pdf', await makeFeatureDoc({ pages: 6, outlines: true }));
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await page.getByRole('button', { name: 'Bookmarks', exact: true }).click();
      await until(page, async () => (await rows(page).count()) > 0, 'bookmark rows');
      const input = page.getByLabel('Page number');
      await input.fill('4');
      await input.press('Enter');
      await until(page, async () => (await pageInputValue(page)) === '4', 'page 4');
      await page.getByRole('toolbar', { name: 'Bookmark tools' }).getByRole('button', { name: 'Add', exact: true }).click();
      const name = page.getByLabel('Bookmark name');
      await name.waitFor();
      await name.fill('Findings');
      await name.press('Enter');
      await expectDirty(page, true);
      await until(page, async () => (await titles(page)).includes('Findings'), 'the renamed bookmark');
      // Adding and naming are two steps: the first undo puts the default name back, the second removes the bookmark.
      await button(page, 'Undo').click();
      await until(page, async () => (await titles(page)).includes('New bookmark') && !(await titles(page)).includes('Findings'), 'the name to revert');
      await expectDirty(page, true);
      await button(page, 'Undo').click();
      await expectDirty(page, false);
      await until(page, async () => !(await titles(page)).includes('New bookmark'), 'the new bookmark to go');
      await button(page, 'Redo').click();
      await button(page, 'Redo').click();
      await expectDirty(page, true);
      await until(page, async () => (await titles(page)).includes('Findings'), 'redo to bring it back');
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const after = await saved(file);
      assert.ok(after.includes('Findings@3'), `saved outline: ${after}`);
      await assertValidPdf(await onDisk(file), 6, 'saved with a new bookmark');
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('moves and deletes; each change is one undo step and the saved file matches', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('shape.pdf', await makeFeatureDoc({ pages: 6, outlines: true }));
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await page.getByRole('button', { name: 'Bookmarks', exact: true }).click();
      await until(page, async () => (await rows(page).count()) > 0, 'bookmark rows');
      const tools = page.getByRole('toolbar', { name: 'Bookmark tools' });
      const before = await titles(page);

      await rows(page).filter({ hasText: 'Bookmark 3' }).click();
      await tools.getByRole('button', { name: '↑' }).click();
      await expectDirty(page, true);
      await until(page, async () => (await titles(page)).indexOf('Bookmark 3') < (await titles(page)).indexOf('Bookmark 1'), 'Bookmark 3 above Bookmark 1');
      await button(page, 'Undo').click();
      await expectDirty(page, false);
      await until(page, async () => JSON.stringify(await titles(page)) === JSON.stringify(before), 'the original order');
      await button(page, 'Redo').click();
      await expectDirty(page, true);

      await rows(page).filter({ hasText: 'Bookmark 5' }).click();
      await tools.getByRole('button', { name: 'Delete' }).click();
      await until(page, async () => !(await titles(page)).includes('Bookmark 5'), 'Bookmark 5 gone');
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const result = await saved(file);
      assert.ok(!result.some((r) => r.includes('Bookmark 5') || r.includes('Bookmark 6')), `saved outline: ${result}`);
      assert.ok(result.findIndex((r) => r.includes('Bookmark 3')) < result.findIndex((r) => r.includes('Bookmark 1')));
      await assertValidPdf(await onDisk(file), 6, 'saved after reshaping');
    } finally {
      await app.close();
    }
  });

  it('works in a document with no bookmarks, and refuses a blank name', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('none.pdf', await makeFeatureDoc({ pages: 3 }));
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await page.getByRole('button', { name: 'Bookmarks', exact: true }).click();
      await page.getByText('This document has no bookmarks').waitFor();
      await page.getByRole('toolbar', { name: 'Bookmark tools' }).getByRole('button', { name: 'Add', exact: true }).click();
      const name = page.getByLabel('Bookmark name');
      await name.waitFor();
      await name.fill('   ');
      await name.press('Enter');
      await until(page, async () => (await titles(page)).includes('New bookmark'), 'the default name stays when the typed one is blank');
      await button(page, 'Save').click();
      await expectDirty(page, false);
      assert.deepEqual(await saved(file), ['New bookmark@0']);
    } finally {
      await app.close();
    }
  });
});
