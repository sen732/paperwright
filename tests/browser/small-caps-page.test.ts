/**
 * Small capitals, a translucent diagonal watermark and an unrelated image on one page (Windows report on Merged2.pdf).
 * Edits the small-capitals paragraph in the real interface, saves, reopens, and checks with independent tools that the paragraph
 * and its per-character sizes are right and that nothing around it changed: the watermark (content, matrix, alpha, and how it
 * renders), the image and the vector graphic (bytes and rendering), the body text. Then checks that ordinary text selection on
 * the page does not jump onto the diagonal watermark. Linux only: the Windows application is not covered by this test.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream, decodePDFRawStream } from 'pdf-lib';
import type { Page } from 'playwright';
import { pageContentStreams, readPageText } from '../../src/engine/content/text-runs';
import { createNodePdfEngine } from '../../src/engine/node/node-engine';
import { assertValidPdf } from '../support/edit-assertions';
import { BIG, SMALL } from '../support/small-caps-fixture';
import { BODY_LINES, GRAPHICS_STREAM, imageBytes, PARAGRAPH, smallCapsPageWithWatermark, WATERMARK_STREAM } from '../support/small-caps-page-fixture';
import { button, expectDirty, onDisk, openEditorApp, openOnDisk, useHarness, writeDoc } from './editor-app';
import { startHarness, waitForPageRendered, type Harness } from './harness';
import { dragSelect, lineBoxes, type LineBox } from './selection-probe';

let h: Harness;
before(async () => {
  h = await startHarness();
  useHarness(h);
});
after(async () => {
  await h?.close();
});

const boxes = (page: Page) => page.locator('.pw-page-host:not([hidden]) .pw-editbox:not(.is-locked)');
const TYPED = 'So it is. ';

/** Page 1 as 72 dpi RGB pixels, rendered by poppler (independent of the application's own renderer). */
function render(bytes: Uint8Array): { width: number; height: number; px: Uint8Array } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-scp-'));
  try {
    const pdf = path.join(dir, 'in.pdf');
    fs.writeFileSync(pdf, bytes);
    const r = spawnSync('pdftoppm', ['-r', '72', '-f', '1', '-l', '1', pdf, path.join(dir, 'out')], { encoding: 'utf8' });
    assert.equal(r.status, 0, `pdftoppm failed: ${r.stderr}`);
    const file = fs.readdirSync(dir).find((f) => f.startsWith('out') && f.endsWith('.ppm'));
    assert.ok(file, 'pdftoppm wrote a PPM file');
    const raw = fs.readFileSync(path.join(dir, file));
    const m = /^P6\s+(\d+)\s+(\d+)\s+255\s/.exec(raw.subarray(0, 40).toString('latin1'));
    assert.ok(m, 'a binary PPM');
    return { width: Number(m[1]), height: Number(m[2]), px: new Uint8Array(raw.subarray(m[0].length)) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

interface Region { name: string; x0: number; y0: number; x1: number; y1: number }
/** Region in PDF points (origin bottom-left) to pixel rows (origin top-left). */
const region = (name: string, x0: number, yBottom: number, x1: number, yTop: number): Region => ({ name, x0, y0: 792 - yTop, x1, y1: 792 - yBottom });

function differing(a: ReturnType<typeof render>, b: ReturnType<typeof render>, r: Region): number {
  let n = 0;
  for (let y = Math.max(0, r.y0); y < Math.min(a.height, r.y1); y++)
    for (let x = r.x0; x < Math.min(a.width, r.x1); x++) {
      const i = (y * a.width + x) * 3;
      if (a.px[i] !== b.px[i] || a.px[i + 1] !== b.px[i + 1] || a.px[i + 2] !== b.px[i + 2]) n++;
    }
  return n;
}
function count(a: ReturnType<typeof render>, r: Region, test: (red: number, green: number, blue: number) => boolean): number {
  let n = 0;
  for (let y = r.y0; y < r.y1; y++) for (let x = r.x0; x < r.x1; x++) {
    const i = (y * a.width + x) * 3;
    if (test(a.px[i]!, a.px[i + 1]!, a.px[i + 2]!)) n++;
  }
  return n;
}

async function contents(bytes: Uint8Array): Promise<{ doc: PDFDocument; streams: string[]; text: string }> {
  const doc = await PDFDocument.load(bytes);
  const leaf = doc.getPages()[0]!.node;
  const streams = pageContentStreams(doc.context, leaf).map((s) => Buffer.from(s.bytes).toString('latin1'));
  return { doc, streams, text: streams.join('\n') };
}

async function sizedRuns(bytes: Uint8Array): Promise<Array<{ ch: string; size: number }>> {
  const doc = await PDFDocument.load(bytes);
  const leaf = doc.getPages()[0]!.node;
  const runs = readPageText(doc.context, leaf, pageContentStreams(doc.context, leaf)).runs;
  return runs.filter((r) => r.fontSize === BIG || r.fontSize === SMALL).flatMap((r) => Array.from(r.text).filter((c) => c.trim() !== '').map((ch) => ({ ch, size: r.fontSize })));
}

/** What the page sets: capitals at 20 pt, every other character (letters as capitals, digits, punctuation) at 15 pt. */
const expectedSizes = (text: string): Array<{ ch: string; size: number }> => Array.from(text).filter((c) => c !== ' ').map((ch) => ({ ch: ch.toUpperCase(), size: /\p{Lu}/u.test(ch) ? BIG : SMALL }));

/** Everything about the page that is not the small-capitals paragraph or the body text. */
async function surroundings(bytes: Uint8Array): Promise<{ alpha: number[]; image: { dict: string; data: string }; matrix: string }> {
  const doc = await PDFDocument.load(bytes);
  const resources = doc.getPages()[0]!.node.get(PDFName.of('Resources')) as PDFDict;
  const gs = doc.context.lookup((resources.get(PDFName.of('ExtGState')) as PDFDict).get(PDFName.of('GS1'))) as PDFDict;
  const alpha = [(gs.get(PDFName.of('ca')) as PDFNumber).asNumber(), (gs.get(PDFName.of('CA')) as PDFNumber).asNumber()];
  const im = doc.context.lookup((resources.get(PDFName.of('XObject')) as PDFDict).get(PDFName.of('Im1'))) as PDFRawStream;
  const dict = ['Subtype', 'Width', 'Height', 'ColorSpace', 'BitsPerComponent'].map((k) => `${k}=${im.dict.get(PDFName.of(k))?.toString()}`).join(' ');
  return { alpha, image: { dict, data: Buffer.from(decodePDFRawStream(im).decode()).toString('hex') }, matrix: '' };
}

async function selectionStaysOffTheWatermark(page: Page, label: string): Promise<void> {
  const oblique = await page.evaluate(() => [...document.querySelectorAll('.pw-page-host:not([hidden]) .textLayer span')].filter((s) => /DRAFT/.test(s.textContent ?? '')).map((s) => s.classList.contains('pw-oblique')));
  assert.ok(oblique.length > 0 && oblique.every(Boolean), `${label}: the watermark's text is in the page's text layer and marked diagonal`);
  // Bring the body lines to the middle of the window: a drag that ends near its edge makes the window scroll by itself, which
  // would move the text under the pointer and has nothing to do with what is being tested.
  await page.evaluate(() => {
    const scroller = document.querySelector('.pw-page-host:not([hidden]) .pw-scroller') as HTMLElement;
    const first = [...document.querySelectorAll('.pw-page-host:not([hidden]) .textLayer span')].find((s) => /^Body line 5:/.test(s.textContent ?? ''));
    if (first) scroller.scrollTop += first.getBoundingClientRect().top - scroller.getBoundingClientRect().top - scroller.clientHeight / 2;
  });
  await page.waitForTimeout(300);
  const body: LineBox[] = (await lineBoxes(page)).filter((l) => /^Body line/.test(l.text) && !/DRAFT/.test(l.text));
  assert.ok(body.length >= 10, `${label}: the body's lines are found (${body.length})`);
  // Drags that end in the empty space between two body lines, at several places across the page (the watermark's tilted box
  // covers a large part of this area, and its text lies diagonally across these lines).
  for (const to of [2, 4, 6, 8]) {
    for (const along of [60, 180, 300, 420, 540]) {
      const a = body[to] as LineBox;
      const b = body[to + 1] as LineBox;
      const from = body[to - 2] as LineBox;
      const result = await dragSelect(page, { x: a.left + 40, y: (from.top + from.bottom) / 2 }, { x: a.left + along, y: (a.bottom + b.top) / 2 }, body);
      const where = `drag from body line ${to - 1} to the gap below body line ${to + 1} at ${along}px`;
      assert.ok(!/DRAFT/.test(result.selected), `${label}: ${where}: the selection ran onto the watermark (…${result.selected.slice(-30)})`);
      assert.ok(result.selected.includes('Body line'), `${label}: ${where}: body text was selected (selected: ${JSON.stringify(result.selected.slice(0, 120))}, lines ${result.selectedLines.join(",")})`);
      const last = Math.max(...result.selectedLines);
      assert.ok(last <= b.index, `${label}: ${where}: the selection reached line index ${last}, past the pointer (line index ${a.index}/${b.index})`);
      await page.mouse.click(5, 5);
    }
  }
}

describe('small capitals with a translucent diagonal watermark and an unrelated image', () => {
  it('edit, save, reopen: the paragraph and its sizes are right and the watermark, image, graphic and body text are unchanged', async () => {
    const original = await smallCapsPageWithWatermark();
    const file = writeDoc('small-caps-watermark.pdf', original);
    await assertValidPdf(original, 1, 'the fixture');
    const before = await contents(original);
    const surroundingsBefore = await surroundings(original);
    const renderBefore = render(original);

    // The fixture must really contain what the report describes.
    const beforeSizes = await sizedRuns(original);
    assert.deepEqual(beforeSizes, expectedSizes(PARAGRAPH), 'the fixture sets the paragraph glyph by glyph: capitals at 20 pt, the other characters at 15 pt');
    assert.ok(before.text.includes('0.7071 0.7071 -0.7071 0.7071 130 230 Tm') && before.text.includes('/GS1 gs'), 'the watermark is diagonal and uses the translucent graphics state');
    assert.deepEqual(surroundingsBefore.alpha, [0.25, 0.25]);

    // Regions (PDF points). Everything below the small-capitals paragraph must be identical after the edit.
    const watermarkRegion = region('watermark', 100, 200, 470, 480);
    const imageRegion = region('image', 395, 115, 525, 205);
    const graphicRegion = region('vector graphic', 55, 95, 165, 165);
    const bodyRegion = region('body text', 60, 380, 560, 535);
    const belowParagraph = region('everything below the paragraph', 0, 0, 612, 590);
    assert.ok(count(renderBefore, watermarkRegion, (r, g, b) => r > 235 && g > 150 && g < 235 && Math.abs(g - b) < 14) > 500, 'the watermark renders as translucent red (25 % over white)');
    assert.ok(count(renderBefore, imageRegion, (r, g, b) => !(r > 250 && g > 250 && b > 250)) > 5000, 'the image renders');
    assert.ok(count(renderBefore, graphicRegion, (r, g, b) => b > 200 && r < 80) > 100, 'the blue rectangle renders');

    let saved: Uint8Array;
    {
      const { app, page, bridge } = await openEditorApp();
      try {
        await openOnDisk(page, bridge, [file], 1);
        await waitForPageRendered(page, 1);
        await button(page, 'Edit text').click();
        const deadline = Date.now() + 15_000;
        while ((await boxes(page).count()) === 0 && Date.now() < deadline) await page.waitForTimeout(50);
        // The small-capitals paragraph is the topmost editable box; the editor must show it as one paragraph with real spaces.
        const all = await boxes(page).evaluateAll((els) => els.map((el) => { const r = el.getBoundingClientRect(); return { top: r.top, left: r.left, width: r.width, height: r.height }; }));
        const topmost = all.reduce((best, b, i) => (b.top < (all[best] as { top: number }).top ? i : best), 0);
        const b = all[topmost] as { top: number; left: number; width: number; height: number };
        await page.mouse.click(b.left + b.width / 2, b.top + 6);
        const area = page.getByLabel('Edit text');
        await area.waitFor();
        const value = await area.inputValue();
        assert.equal(value, PARAGRAPH, 'the editor shows the paragraph as typed, not a fragment of it');
        assert.ok(!value.includes('\t'), 'spaces are not tabs in the editor');
        await area.press('Control+Home');
        await page.keyboard.type(TYPED);
        await page.keyboard.press('Enter');
        await expectDirty(page, true);
        await button(page, 'Save').click();
        await expectDirty(page, false);
        saved = await onDisk(file);
        assert.deepEqual(app.problems, []);
      } finally {
        await app.close();
      }
    }

    // Independent validity and the paragraph itself.
    await assertValidPdf(saved, 1, 'small capitals edited beside a watermark and an image');
    const text = await (async () => { const s = await createNodePdfEngine().open(saved); try { return await s.getText(1); } finally { await s.destroy(); } })();
    assert.ok(!text.includes('\t'), 'no tab characters in the saved text');
    assert.match(text.replace(/\s+/g, ' '), /SO IT IS\. IT IS THE 41ST MILLENNIUM\. FOR MORE THAN A HUNDRED/, 'the saved paragraph reads as edited');
    for (const line of BODY_LINES) assert.ok(text.includes(line), `body text kept: ${line.slice(0, 20)}`);
    assert.deepEqual(await sizedRuns(saved), expectedSizes(TYPED + PARAGRAPH), 'every character of the saved paragraph has the size the page gives it (20 pt capitals, 15 pt the rest), in order');

    // Watermark, image and graphic: the same operators, the same resources.
    const after = await contents(saved);
    assert.ok(after.text.includes(WATERMARK_STREAM), 'the watermark (translucent, rotated 45 degrees, at its position) is byte for byte as it was');
    assert.ok(after.text.includes(GRAPHICS_STREAM), 'the image placement and the vector graphic are byte for byte as they were');
    const surroundingsAfter = await surroundings(saved);
    assert.deepEqual(surroundingsAfter.alpha, [0.25, 0.25], 'the watermark opacity is unchanged');
    assert.deepEqual(surroundingsAfter.image, surroundingsBefore.image, 'the image object (dictionary and pixel data) is unchanged');
    assert.equal(surroundingsAfter.image.data, Buffer.from(imageBytes()).toString('hex'));

    // Rendering regions, before against after (poppler).
    const renderAfter = render(saved);
    assert.equal(renderAfter.width, renderBefore.width);
    assert.equal(renderAfter.height, renderBefore.height);
    for (const r of [watermarkRegion, imageRegion, graphicRegion, bodyRegion, belowParagraph]) assert.equal(differing(renderBefore, renderAfter, r), 0, `the ${r.name} renders pixel for pixel as before`);

    // Reopened in the application: the document shows the edit, and ordinary selection stays off the watermark.
    {
      const { app, page, bridge } = await openEditorApp();
      try {
        await openOnDisk(page, bridge, [file], 1);
        await waitForPageRendered(page, 1);
        const layerText = (await page.locator('.pw-page[data-page="1"] .textLayer').first().textContent()) ?? '';
        assert.match(layerText.replace(/\s+/g, ' '), /SO IT IS/i, 'the reopened document shows the edited paragraph');
        await selectionStaysOffTheWatermark(page, 'reopened document');
        assert.deepEqual(app.problems, []);
      } finally {
        await app.close();
      }
    }
  });

  it('ordinary text selection on the original page does not jump onto the diagonal watermark', async () => {
    const file = writeDoc('small-caps-watermark-selection.pdf', await smallCapsPageWithWatermark());
    for (const dpr of [1, 1.75]) {
      const { app, page, bridge } = await openEditorApp({ deviceScaleFactor: dpr });
      try {
        await openOnDisk(page, bridge, [file], 1);
        await waitForPageRendered(page, 1);
        await selectionStaysOffTheWatermark(page, `display scale ${dpr}`);
        assert.deepEqual(app.problems, []);
      } finally {
        await app.close();
      }
    }
  });
});
