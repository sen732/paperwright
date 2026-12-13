/**
 * Remove watermarks in the application, through the optional "Find watermarks automatically" search (manual selection is
 * the default and is tested in watermark-pick-ui.test.ts): the dialog lists what was found with how sure it is, only a watermark the file itself
 * marks is ticked to begin with, the preview shows the page before and after, Remove works, Undo and Redo work, and the saved
 * file reopened in a fresh application has no watermark and renders like a document that never had one.
 */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import { assertValidPdf } from '../support/edit-assertions';
import { differingPixels, renderPages } from '../support/page-render';
import { assertUnrecoverable, containsBytes, extractedText, fileText } from '../support/recovery';
import { IMAGE_MASK, buildImageDoc } from '../support/watermark-images';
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

const N = PDFName.of;
const MARKED = 'MARKEDWORDS';
const SLANTED = 'MAYBEWORDS';

/** Three pages: a marked watermark on all, and a translucent slanted text on the first page only (ambiguous). */
async function build(withMarks: boolean): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const ctx = doc.context;
  const gs = ctx.register(ctx.obj({ Type: 'ExtGState', ca: 0.25 }));
  for (let i = 0; i < 3; i++) {
    const page = doc.addPage([300, 400]);
    page.node.set(N('Resources'), ctx.obj({ Font: { F1: font.ref }, ExtGState: { GS0: gs } }));
    const body = `BT /F1 12 Tf 20 360 Td (Page ${i + 1} body text) Tj ET`;
    const streams = [ctx.register(ctx.flateStream(body))];
    if (withMarks) {
      let wm = `/Artifact <</Type /Pagination /Subtype /Watermark>> BDC q /GS0 gs 1 0 0 rg BT /F1 36 Tf 1 0 0 1 20 200 Tm (${MARKED}) Tj ET Q EMC`;
      if (i === 0) wm += `\nq /GS0 gs 0 0 1 rg BT /F1 30 Tf 0.7071 0.7071 -0.7071 0.7071 60 60 Tm (${SLANTED}) Tj ET Q`;
      streams.push(ctx.register(ctx.flateStream(wm)));
    }
    page.node.set(N('Contents'), ctx.obj(streams));
  }
  return doc.save({ useObjectStreams: false });
}

const inkOf = (page: import('playwright').Page, testId: string) =>
  page.evaluate((id) => {
    const c = document.querySelector<HTMLCanvasElement>(`[data-testid="${id}"]`)!;
    const data = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i]! < 250 || data[i + 1]! < 250 || data[i + 2]! < 250) n++;
    return { w: c.width, n };
  }, testId);

describe('Remove watermarks, in the application', () => {
  it('lists, previews, removes only what is ticked, undoes, redoes, saves, and the reopened file is clean', async () => {
    const withMarks = await build(true);
    const clean = await build(false);
    const file = writeDoc('wm.pdf', withMarks);
    const first = await openEditorApp();
    try {
      const { app, page, bridge } = first;
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await button(page, 'Remove watermark').click();
      await button(page, 'Find watermarks automatically…').click();
      const dialog = page.getByTestId('remove-watermark-dialog');
      const marked = dialog.getByRole('checkbox', { name: new RegExp(MARKED) });
      const maybe = dialog.getByRole('checkbox', { name: new RegExp(SLANTED) });
      await marked.waitFor();
      assert.ok(await marked.isChecked(), 'a watermark the file marks is ticked');
      assert.ok(!(await maybe.isChecked()), 'an ambiguous one is not ticked until the reader chooses');
      assert.match(await dialog.innerText(), /Marked as a watermark in the file/);
      assert.match(await dialog.innerText(), /Might be a watermark/);

      // the preview draws both pictures; removing the ticked watermark changes the second one
      await page.waitForFunction(() => {
        const a = document.querySelector<HTMLCanvasElement>('[data-testid="wm-before"]');
        const b = document.querySelector<HTMLCanvasElement>('[data-testid="wm-after"]');
        return !!a && !!b && a.width > 10 && b.width > 10;
      });
      await page.waitForTimeout(500);
      const b1 = await inkOf(page, 'wm-before');
      const a1 = await inkOf(page, 'wm-after');
      assert.ok(b1.n > a1.n, `after the removal there is less ink on the preview (${b1.n} -> ${a1.n})`);

      await button(page, 'Cancel').click();
      await expectDirty(page, false);

      await button(page, 'Find watermarks automatically…').click();
      await marked.waitFor();
      await button(page, 'Remove selected').click();
      await expectDirty(page, true);
      await button(page, 'Undo').click();
      await expectDirty(page, false);
      await button(page, 'Redo').click();
      await expectDirty(page, true);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const saved = await onDisk(file);
      await assertValidPdf(saved, 3, 'dewatermarked');
      const text = extractedText(saved);
      assert.ok(!text.includes(MARKED) && text.includes('Page 1 body text') && text.includes('Page 3 body text'), text);
      await assertUnrecoverable(saved, MARKED, 'removed in the application');
      assert.ok(fileText(saved).includes(SLANTED), 'the ambiguous watermark was not ticked, so it is untouched');
      assert.deepEqual(app.problems, []);
    } finally {
      await first.app.close();
    }
    const second = await openEditorApp();
    try {
      const { app, page, bridge } = second;
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await button(page, 'Remove watermark').click();
      await button(page, 'Find watermarks automatically…').click();
      const dialog = page.getByTestId('remove-watermark-dialog');
      await dialog.getByRole('checkbox', { name: new RegExp(SLANTED) }).waitFor();
      assert.equal(await dialog.getByRole('checkbox', { name: new RegExp(MARKED) }).count(), 0, 'the marked watermark is gone from the saved file');
      await dialog.getByRole('checkbox', { name: new RegExp(SLANTED) }).check();
      await button(page, 'Remove selected').click();
      await expectDirty(page, true);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const saved = await onDisk(file);
      await assertUnrecoverable(saved, SLANTED, 'second removal');
      const a = renderPages(saved);
      const b = renderPages(clean);
      a.forEach((x, i) => assert.equal(differingPixels(x, b[i]!), 0, `page ${i + 1} renders like a document that never had a watermark`));
      assert.deepEqual(app.problems, []);
    } finally {
      await second.app.close();
    }
  });

  it('a watermark inside one shared template form: removed once for every page, the letterhead stays, undo/redo/save/reopen', async () => {
    const build2 = async (withMark: boolean): Promise<Uint8Array> => {
      const doc = await PDFDocument.create();
      const font = await doc.embedFont(StandardFonts.Helvetica);
      const ctx = doc.context;
      const gs = ctx.register(ctx.obj({ Type: 'ExtGState', ca: 0.25 }));
      const mark = `/Artifact <</Type /Pagination /Subtype /Watermark>> BDC q /GS0 gs 1 0 0 rg BT /F1 36 Tf 0.7071 0.7071 -0.7071 0.7071 40 60 Tm (${MARKED}) Tj ET Q EMC`;
      const tpl = ctx.register(
        ctx.flateStream(`BT /F1 14 Tf 20 380 Td (Letterhead Company Ltd) Tj ET\n${withMark ? mark : ''}`, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 300, 400], Resources: ctx.obj({ Font: { F1: font.ref }, ExtGState: { GS0: gs } }) } as never),
      );
      for (let i = 0; i < 3; i++) {
        const page = doc.addPage([300, 400]);
        page.node.set(N('Resources'), ctx.obj({ Font: { F1: font.ref }, XObject: { Tpl: tpl } }));
        page.node.set(N('Contents'), ctx.register(ctx.flateStream(`BT /F1 12 Tf 20 340 Td (Page ${i + 1} body text) Tj ET\n/Tpl Do`)));
      }
      return doc.save({ useObjectStreams: false });
    };
    const withMark = await build2(true);
    const clean = await build2(false);
    const file = writeDoc('wm-form.pdf', withMark);
    const { app, page, bridge } = await openEditorApp();
    try {
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await button(page, 'Remove watermark').click();
      await button(page, 'Find watermarks automatically…').click();
      const dialog = page.getByTestId('remove-watermark-dialog');
      const box = dialog.getByRole('checkbox', { name: new RegExp(MARKED) });
      await box.waitFor();
      assert.ok(await box.isChecked());
      await button(page, 'Remove selected').click();
      await expectDirty(page, true);
      await button(page, 'Undo').click();
      await expectDirty(page, false);
      await button(page, 'Redo').click();
      await expectDirty(page, true);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const saved = await onDisk(file);
      await assertValidPdf(saved, 3, 'form watermark removed');
      await assertUnrecoverable(saved, MARKED, 'form watermark');
      assert.match(extractedText(saved), /Letterhead Company Ltd/);
      renderPages(saved).forEach((x, i) => assert.equal(differingPixels(x, renderPages(clean)[i]!), 0, `page ${i + 1}`));
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('a picture watermark over scans (soft-mask stencil): listed unticked, removed on request, scans untouched, undo/redo/save/reopen', async () => {
    const withMark = buildImageDoc('stencil', true);
    const clean = buildImageDoc('stencil', false);
    const file = writeDoc('wm-stencil.pdf', withMark);
    const { app, page, bridge } = await openEditorApp();
    try {
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await button(page, 'Remove watermark').click();
      await button(page, 'Find watermarks automatically…').click();
      const dialog = page.getByTestId('remove-watermark-dialog');
      const box = dialog.getByRole('checkbox', { name: /picture 8/ });
      await box.waitFor();
      assert.ok(!(await box.isChecked()), 'a picture without a file marker is not pre-ticked');
      assert.match(await dialog.innerText(), /mostly one picture/, 'the dialog explains marks baked into scans');
      await box.check();
      await button(page, 'Remove selected').click();
      await expectDirty(page, true);
      await button(page, 'Undo').click();
      await expectDirty(page, false);
      await button(page, 'Redo').click();
      await expectDirty(page, true);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const saved = await onDisk(file);
      await assertValidPdf(saved, 2, 'picture watermark removed');
      assert.ok(!containsBytes(saved, IMAGE_MASK), 'the mask data is gone from the saved file');
      renderPages(saved).forEach((x, i) => assert.equal(differingPixels(x, renderPages(clean)[i]!), 0, `page ${i + 1}`));
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});
