/** Page numbers, header and footer, and watermark in the real interface; the saved file is read back from disk. */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createNodePdfEngine } from '../../src/engine/node/node-engine';
import { startHarness, waitForPageRendered, type Harness } from './harness';
import { button, expectDirty, onDisk, openEditorApp, openOnDisk, useHarness, writeDoc } from './editor-app';
import { installProbe, resetProbe, stopProbe } from './stability-probe';
import { assertValidPdf } from '../support/edit-assertions';
import { makeTextBlockPdf } from '../support/text-fixtures';

let h: Harness;
before(async () => {
  h = await startHarness();
  useHarness(h);
});
after(async () => {
  await h?.close();
});

async function textOf(bytes: Uint8Array, page: number): Promise<string> {
  const session = await createNodePdfEngine().open(bytes);
  try {
    return await session.getText(page);
  } finally {
    await session.destroy();
  }
}

describe('adding text to pages', () => {
  it('Page numbers adds "Page n of N" to every page, in place, and undo/redo/save work', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('numbers.pdf', await makeTextBlockPdf([{ tag: 'A' }, { tag: 'B' }, { tag: 'C' }]));
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await installProbe(page);
      await resetProbe(page);
      await button(page, 'Page numbers…').click();
      const dialog = page.getByTestId('header-footer-dialog');
      // The dialog never grows past the window: its buttons stay reachable on a small display, and the body scrolls.
      await page.setViewportSize({ width: 900, height: 520 });
      const box = await dialog.getByRole('button', { name: 'Add', exact: true }).boundingBox();
      assert.ok(box && box.y + box.height <= 520, `the Add button is inside a 520 px tall window (${JSON.stringify(box)})`);
      await page.setViewportSize({ width: 1280, height: 800 });
      assert.equal(await dialog.getByLabel('Footer, centre').inputValue(), 'Page {page} of {pages}');
      await dialog.getByText('All 3 pages').click();
      await dialog.getByRole('button', { name: 'Add', exact: true }).click();
      await expectDirty(page, true);
      await page.waitForTimeout(800);
      const report = await stopProbe(page);
      assert.equal(report.viewerHostsCreated + report.thumbHostsCreated, 0, 'the viewer was not rebuilt');
      assert.equal(report.blankPageFrames, 0, 'no page flashed blank');

      await button(page, 'Undo').click();
      await expectDirty(page, false);
      await button(page, 'Redo').click();
      await expectDirty(page, true);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const saved = await onDisk(file);
      await assertValidPdf(saved, 3, 'numbered');
      for (let i = 1; i <= 3; i++) assert.match(await textOf(saved, i), new RegExp(`Page ${i} of 3`));
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('Header & footer with a date and Bates numbers on the selected page only', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('hf.pdf', await makeTextBlockPdf([{ tag: 'A' }, { tag: 'B' }]));
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await page.locator('.pw-thumb-host:not([hidden]) .pw-thumb[data-page="2"]').click();
      await button(page, 'Header & footer…').click();
      const dialog = page.getByTestId('header-footer-dialog');
      await dialog.getByLabel('Header, left').fill('Case 42');
      await dialog.getByLabel('Footer, right').fill('{bates}');
      await dialog.getByLabel('Bates prefix').fill('ACME-');
      await dialog.getByLabel('Bates start').fill('100');
      await dialog.getByLabel('Bates digits').fill('5');
      await dialog.getByRole('button', { name: 'Add', exact: true }).click();
      await expectDirty(page, true);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const saved = await onDisk(file);
      await assertValidPdf(saved, 2, 'header-footer');
      const two = await textOf(saved, 2);
      assert.match(two, /Case 42/);
      assert.match(two, /ACME-00101/, 'Bates counts from the document position of the page');
      assert.doesNotMatch(await textOf(saved, 1), /Case 42|ACME-/);
    } finally {
      await app.close();
    }
  });

  it('Watermark adds centred text to all pages', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('wm.pdf', await makeTextBlockPdf([{ tag: 'A' }, { tag: 'B' }]));
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await button(page, 'Watermark…').click();
      const dialog = page.getByTestId('watermark-dialog');
      await dialog.getByLabel('Watermark text').fill('DRAFT COPY');
      await dialog.getByText('All 2 pages').click();
      await dialog.getByRole('button', { name: 'Add watermark', exact: true }).click();
      await expectDirty(page, true);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const saved = await onDisk(file);
      await assertValidPdf(saved, 2, 'watermark');
      assert.match(await textOf(saved, 1), /DRAFT COPY/);
      assert.match(await textOf(saved, 2), /DRAFT COPY/);
    } finally {
      await app.close();
    }
  });

  it('refuses empty or invalid input without closing, and Escape cancels', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('bad.pdf', await makeTextBlockPdf([{ tag: 'A' }]));
      await openOnDisk(page, bridge, [file], 1);
      await button(page, 'Header & footer…').click();
      const hf = page.getByTestId('header-footer-dialog');
      const add = hf.getByRole('button', { name: 'Add', exact: true });
      assert.equal(await add.isDisabled(), true, 'no text yet');
      await hf.getByLabel('Footer, centre').fill('x');
      assert.equal(await add.isDisabled(), false);
      await hf.getByLabel('Size').fill('0');
      assert.equal(await add.isDisabled(), true, 'size 0 refused');
      await hf.getByLabel('Size').fill('10');
      await hf.getByLabel('Side margin').fill('-1');
      assert.equal(await add.isDisabled(), true, 'negative margin refused');
      await page.keyboard.press('Escape');
      assert.equal(await page.getByTestId('header-footer-dialog').count(), 0);

      await button(page, 'Watermark…').click();
      const wm = page.getByTestId('watermark-dialog');
      await wm.getByLabel('Opacity').fill('0');
      assert.equal(await wm.getByRole('button', { name: 'Add watermark', exact: true }).isDisabled(), true);
      await wm.getByLabel('Opacity').fill('150');
      assert.equal(await wm.getByRole('button', { name: 'Add watermark', exact: true }).isDisabled(), true);
      await wm.getByLabel('Opacity').fill('40');
      await wm.getByLabel('Angle').fill('abc');
      assert.equal(await wm.getByRole('button', { name: 'Add watermark', exact: true }).isDisabled(), true);
      await page.keyboard.press('Escape');
      await expectDirty(page, false);
    } finally {
      await app.close();
    }
  });
});
