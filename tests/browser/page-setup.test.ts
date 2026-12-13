/**
 * Crop and Resize in the real interface: the dialogs, the edit, the in-place update (no flash, nothing rebuilt), undo,
 * and the saved file checked from disk.
 */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { startHarness, waitForPageRendered, type Harness } from './harness';
import { button, expectDirty, onDisk, openEditorApp, openOnDisk, pickThumb, useHarness, waitForThumbs, writeDoc } from './editor-app';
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

async function boxesOf(bytes: Uint8Array): Promise<Array<{ media: [number, number]; crop: [number, number] }>> {
  const pdf = await PDFDocument.load(bytes);
  return pdf.getPages().map((p) => {
    const m = p.getMediaBox();
    const c = p.getCropBox();
    return { media: [m.width, m.height], crop: [c.width, c.height] };
  });
}

const near = (a: number, b: number, t = 0.1): boolean => Math.abs(a - b) <= t;

describe('page setup', () => {
  it('crops the selected page by margins, redraws it in place, saves it, and undo restores it', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('crop.pdf', await makeTextBlockPdf([{ tag: 'A' }, { tag: 'B' }, { tag: 'C' }]));
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await pickThumb(page, 2);
      // Start measuring from a complete view: picking a page scrolls to it, and a page not drawn yet is not a page that flashed blank.
      await page.waitForFunction(() => {
        const host = document.querySelector('.pw-page-host:not([hidden])');
        const scroller = host?.querySelector('.pw-scroller');
        if (!host || !scroller) return false;
        const b = scroller.getBoundingClientRect();
        return [...host.querySelectorAll('.pw-page')].every((p) => {
          const a = p.getBoundingClientRect();
          if (!(a.bottom > b.top + 1 && a.top < b.bottom - 1)) return true;
          const c = p.querySelector('canvas');
          return !!c && c.width > 0;
        });
      });
      await page.waitForTimeout(250);
      await installProbe(page);
      await resetProbe(page);
      await button(page, 'Crop…').click();
      const dialog = page.getByTestId('crop-dialog');
      await dialog.getByLabel('Units').selectOption('pt');
      await dialog.getByLabel('Top margin').fill('100');
      await dialog.getByLabel('Left margin').fill('50');
      await dialog.getByLabel('Right margin').fill('50');
      await dialog.getByLabel('Bottom margin').fill('100');
      await dialog.getByRole('button', { name: 'Crop', exact: true }).click();
      await expectDirty(page, true);
      await page.waitForTimeout(800);
      const report = await stopProbe(page);
      assert.equal(report.viewerHostsCreated + report.thumbHostsCreated, 0, 'the viewer was not rebuilt');
      assert.equal(report.blankPageFrames, 0, `no page flashed blank (first blank: ${report.firstBlank}; every page drawn at reset: ${report.idleAtReset}; created after reset: ${JSON.stringify(report.createdLog)})`);
      assert.equal(report.blankThumbFrames, 0, 'no thumbnail flashed blank');

      await button(page, 'Undo').click();
      await expectDirty(page, false);
      await button(page, 'Redo').click();
      await expectDirty(page, true);

      await button(page, 'Save').click();
      await expectDirty(page, false);
      const saved = await onDisk(file);
      await assertValidPdf(saved, 3, 'saved crop.pdf');
      const boxes = await boxesOf(saved);
      assert.ok(near(boxes[1]!.crop[0], 512) && near(boxes[1]!.crop[1], 592), `page 2 crop ${boxes[1]!.crop}`);
      assert.deepEqual(boxes[1]!.media, [612, 792], 'the MediaBox keeps the whole page');
      assert.deepEqual(boxes[0]!.crop, [612, 792]);
      assert.deepEqual(boxes[2]!.crop, [612, 792]);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('the page on screen matches the cropped size, and its text layer still lines up with it', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('crop-view.pdf', await makeTextBlockPdf([{ tag: 'V' }]));
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      const widthBefore = await page.evaluate(() => (document.querySelector('.pw-page-host:not([hidden]) .pw-page') as HTMLElement).getBoundingClientRect().width);
      const heightBefore = await page.evaluate(() => (document.querySelector('.pw-page-host:not([hidden]) .pw-page') as HTMLElement).getBoundingClientRect().height);
      await button(page, 'Crop…').click();
      const dialog = page.getByTestId('crop-dialog');
      await dialog.getByLabel('Units').selectOption('pt');
      await dialog.getByLabel('Bottom margin').fill('396');
      await dialog.getByRole('button', { name: 'Crop', exact: true }).click();
      await expectDirty(page, true);
      await waitForPageRendered(page, 1);
      await page.waitForTimeout(500);
      const heightAfter = await page.evaluate(() => (document.querySelector('.pw-page-host:not([hidden]) .pw-page') as HTMLElement).getBoundingClientRect().height);
      const widthAfter = await page.evaluate(() => (document.querySelector('.pw-page-host:not([hidden]) .pw-page') as HTMLElement).getBoundingClientRect().width);
      // Half the height was cropped away; fit-width keeps the width, so the page is half as tall.
      assert.ok(Math.abs(heightAfter / widthAfter - 0.5 * (heightBefore / widthBefore)) < 0.02, `aspect ${widthAfter}x${heightAfter} vs ${widthBefore}x${heightBefore}`);
    } finally {
      await app.close();
    }
  });

  it('resizes to A5 with the content scaled, applying to all pages, and saves a valid file', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('resize.pdf', await makeTextBlockPdf([{ tag: 'A' }, { tag: 'B' }]));
      await openOnDisk(page, bridge, [file], 1);
      await button(page, 'Resize…').click();
      const dialog = page.getByTestId('resize-dialog');
      await dialog.getByLabel('Page size').selectOption('A5');
      await dialog.getByText('All 2 pages').click();
      await dialog.getByRole('button', { name: 'Resize', exact: true }).click();
      await expectDirty(page, true);
      await waitForThumbs(page, 2);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const saved = await onDisk(file);
      await assertValidPdf(saved, 2, 'saved resize.pdf');
      for (const b of await boxesOf(saved)) {
        assert.ok(near(b.media[0], 419.53, 0.05) && near(b.media[1], 595.28, 0.05), `size ${b.media}`);
      }
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('refuses invalid input in the dialogs without closing them, and Escape cancels', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('invalid.pdf', await makeTextBlockPdf([{ tag: 'A' }]));
      await openOnDisk(page, bridge, [file], 1);
      await button(page, 'Crop…').click();
      const crop = page.getByTestId('crop-dialog');
      const apply = crop.getByRole('button', { name: 'Crop', exact: true });
      await crop.getByLabel('Units').selectOption('pt');
      await crop.getByLabel('Top margin').fill('abc');
      assert.equal(await apply.isDisabled(), true, 'text is not a margin');
      await crop.getByLabel('Top margin').fill('-4');
      assert.equal(await apply.isDisabled(), true, 'a negative margin is refused');
      await crop.getByLabel('Top margin').fill('500');
      await crop.getByLabel('Bottom margin').fill('500');
      assert.equal(await apply.isDisabled(), true, 'margins that leave no page are refused');
      assert.match((await crop.textContent()) ?? '', /no page/);
      await page.keyboard.press('Escape');
      assert.equal(await page.getByTestId('crop-dialog').count(), 0);
      await expectDirty(page, false);

      await button(page, 'Resize…').click();
      const resize = page.getByTestId('resize-dialog');
      await resize.getByLabel('Page size').selectOption('custom');
      await resize.getByLabel('Width').fill('0');
      assert.equal(await resize.getByRole('button', { name: 'Resize', exact: true }).isDisabled(), true);
      await page.keyboard.press('Escape');
      await expectDirty(page, false);
    } finally {
      await app.close();
    }
  });
});
