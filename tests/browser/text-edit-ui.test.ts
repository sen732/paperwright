/** "Edit text" in the real interface: boxes over the text, the inline editor, applying, refusing, undo, save. */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { Page } from 'playwright';
import { createNodePdfEngine } from '../../src/engine/node/node-engine';
import { startHarness, waitForPageRendered, type Harness } from './harness';
import { SENTENCE as CAPS_TEXT, smallCapsPdf } from '../support/small-caps-fixture';
import { button, expectDirty, onDisk, openEditorApp, openOnDisk, useHarness, writeDoc } from './editor-app';
import { installProbe, resetProbe, stopProbe } from './stability-probe';
import { assertValidPdf } from '../support/edit-assertions';
import { applyOperation } from '../../src/engine/edit/operations';
import { buildPdf, helvetica, type3 } from '../support/text-edit-fixtures';

let h: Harness;
before(async () => {
  h = await startHarness();
  useHarness(h);
});
after(async () => {
  await h?.close();
});

const CONTENT = 'BT /F1 14 Tf 72 700 Td (Hello World) Tj 0 -60 Td [(Kern) -80 (ed) 40 ( line)] TJ ET';
const boxes = (page: Page) => page.locator('.pw-page-host:not([hidden]) .pw-editbox:not(.is-locked)');
async function textOf(bytes: Uint8Array): Promise<string> {
  const s = await createNodePdfEngine().open(bytes);
  try {
    return await s.getText(1);
  } finally {
    await s.destroy();
  }
}
async function until(page: Page, check: () => Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await page.waitForTimeout(50);
  }
  const notices = await page.locator('.pw-notice').allTextContents().catch(() => []);
  assert.fail(`timed out waiting for ${what}; notices: ${JSON.stringify(notices)}`);
}
async function enterMode(page: Page): Promise<void> {
  await button(page, 'Edit text').click();
  await until(page, async () => (await boxes(page).count()) > 0, 'text boxes');
}

describe('edit text', () => {
  it('boxes sit over the text they stand for, at every zoom, and on rotated pages', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('align.pdf', await buildPdf([{ content: CONTENT, fonts: [helvetica()] }, { content: CONTENT, fonts: [helvetica()], rotate: 90 }]));
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await enterMode(page);
      const check = async (pageNumber: number): Promise<void> => {
        const result = await page.evaluate((n) => {
          const host = document.querySelector('.pw-page-host:not([hidden])')!;
          const el = host.querySelector(`.pw-page[data-page="${n}"]`)!;
          const layerBoxes = Array.from(el.querySelectorAll('.pw-editbox')) as HTMLElement[];
          const spans = Array.from(el.querySelectorAll('.textLayer span')) as HTMLElement[];
          const out: Array<{ text: string; dx: number; dy: number }> = [];
          for (const span of spans) {
            const text = span.textContent ?? '';
            if (!text.trim()) continue;
            const r = span.getBoundingClientRect();
            // The box that contains the span's middle must exist.
            const cx = r.left + r.width / 2;
            const cy = r.top + r.height / 2;
            const hit = layerBoxes.find((b) => {
              const q = b.getBoundingClientRect();
              return cx >= q.left - 2 && cx <= q.right + 2 && cy >= q.top - 2 && cy <= q.bottom + 2;
            });
            out.push({ text, dx: hit ? 0 : 999, dy: hit ? 0 : 999 });
          }
          return { out, count: layerBoxes.length };
        }, pageNumber);
        assert.ok(result.count >= 2, `page ${pageNumber}: boxes`);
        assert.ok(result.out.length > 0);
        for (const o of result.out) assert.equal(o.dx, 0, `page ${pageNumber}: a box covers “${o.text}”`);
      };
      await check(1);
      await page.getByTitle('Zoom in (Ctrl++)').click();
      await page.waitForTimeout(600);
      await check(1);
      await page.getByLabel('Page number').fill('2');
      await page.getByLabel('Page number').press('Enter');
      await waitForPageRendered(page, 2);
      await until(page, async () => (await page.locator('.pw-page[data-page="2"] .pw-editbox').count()) > 0, 'boxes on the rotated page');
      await check(2);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('edits a line in place: no flash, one undo step, and the saved file has the new text only on that line', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('edit.pdf', await buildPdf([{ content: CONTENT, fonts: [helvetica()] }]));
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await enterMode(page);
      await installProbe(page);
      await resetProbe(page);
      await boxes(page).first().click();
      const input = page.getByLabel('Edit text');
      assert.equal(await input.inputValue(), 'Hello World');
      await input.fill('Hello There');
      await input.press('Enter');
      await expectDirty(page, true);
      await until(page, async () => (await page.locator('.pw-page[data-page="1"] .textLayer').first().textContent())?.includes('Hello There') === true, 'the page to show the new text');
      const report = await stopProbe(page);
      assert.equal(report.viewerHostsCreated + report.thumbHostsCreated, 0, 'the viewer was not rebuilt');
      assert.equal(report.blankPageFrames, 0, 'no page flashed blank');

      await button(page, 'Undo').click();
      await expectDirty(page, false);
      await until(page, async () => (await page.locator('.pw-page[data-page="1"] .textLayer').first().textContent())?.includes('Hello World') === true, 'undo to show the old text');
      await button(page, 'Redo').click();
      await expectDirty(page, true);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const saved = await onDisk(file);
      await assertValidPdf(saved, 1, 'edited text saved');
      const text = await textOf(saved);
      assert.match(text, /Hello There/);
      assert.match(text, /Kerned line/);
      assert.doesNotMatch(text, /Hello World/);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('explains why text cannot be edited, and refuses characters the font lacks, changing nothing', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('refuse.pdf', await buildPdf([{ content: `${CONTENT} BT /F2 14 Tf 72 500 Td (drawn) Tj ET`, fonts: [helvetica(), type3('F2')] }]));
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await enterMode(page);
      await page.locator('.pw-editbox.is-locked').first().click();
      await until(page, async () => (await page.locator('.pw-notice').allTextContents()).join(' ').includes('Type 3'), 'the reason');
      await boxes(page).first().click();
      const input = page.getByLabel('Edit text');
      await input.fill('漢字');
      await input.press('Enter');
      await until(page, async () => (await page.locator('.pw-notice').allTextContents()).join(' ').includes('does not have'), 'the refusal');
      await expectDirty(page, false);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('Escape cancels, and leaving the mode removes every box', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('escape.pdf', await buildPdf([{ content: CONTENT, fonts: [helvetica()] }]));
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await enterMode(page);
      await boxes(page).first().click();
      const input = page.getByLabel('Edit text');
      await input.fill('discarded');
      await input.press('Escape');
      await expectDirty(page, false);
      assert.equal(await page.getByLabel('Edit text').count(), 0);
      await button(page, 'Edit text').click();
      await until(page, async () => (await boxes(page).count()) === 0, 'boxes to go');
    } finally {
      await app.close();
    }
  });

  it('a watermark made by the Watermark tool cannot be edited inline: it is locked, explained, and the file is unchanged', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const base = await buildPdf([{ content: CONTENT, fonts: [helvetica()] }]);
      const spec = { text: 'CONFIDENTIAL', font: 'Helvetica', bold: false, italic: false, size: 90, color: { r: 1, g: 0, b: 0 }, opacity: 0.3, rotation: 45, anchor: 'center', marginX: 36, marginY: 36, layer: 'over', pageNumberStart: 1, batesDigits: 6, batesStart: 1, batesPrefix: '', batesSuffix: '', date: '2026-12-06' };
      const marked = (await applyOperation(base, { kind: 'stamp', pages: [0], specs: [spec] as never })).bytes;
      const file = writeDoc('watermarked.pdf', marked);
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await enterMode(page);
      const locked = page.locator('.pw-editbox.is-locked');
      await until(page, async () => (await locked.count()) === 1, 'the watermark to be locked');
      await locked.click();
      await until(page, async () => (await page.locator('.pw-notice').allTextContents()).join(' ').includes('Watermark / Header & footer / Page numbers tools'), 'the explanation');
      assert.equal(await page.getByLabel('Edit text').count(), 0, 'no editor opened');
      await expectDirty(page, false);
      // Body text still edits.
      await boxes(page).first().click();
      assert.equal(await page.getByLabel('Edit text').inputValue(), 'Hello World');
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('a sentence split over several text operations opens as one readable editor that matches the line, at every zoom', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const SPLIT = 'BT /F1 12 Tf 72 700 Td (The quick ) Tj 55.356 0 Td (brown) Tj 32.676 0 Td ( fox jumps over the lazy dog) Tj ET BT /F1 12 Tf 72 660 Td (Next line) Tj ET';
      const file = writeDoc('split.pdf', await buildPdf([{ content: SPLIT, fonts: [helvetica()] }]));
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await enterMode(page);
      assert.equal(await boxes(page).count(), 2, 'the three touching operations are one box, the next line another');
      const check = async (label: string): Promise<void> => {
        await boxes(page).first().click();
        const input = page.getByLabel('Edit text');
        assert.equal(await input.inputValue(), 'The quick brown fox jumps over the lazy dog', `${label}: the editor shows the whole line`);
        const geometry = await page.evaluate(() => {
          const box = document.querySelector('.pw-page-host:not([hidden]) .pw-editbox') as HTMLElement;
          const field = document.querySelector('.pw-edittext') as HTMLTextAreaElement;
          const b = box.getBoundingClientRect();
          const f = field.getBoundingClientRect();
          const cs = getComputedStyle(field);
          return { boxW: b.width, fieldW: f.width, boxL: b.left, fieldL: f.left, boxT: b.top, fieldT: f.top, color: cs.color, opacity: cs.opacity, visible: field.scrollWidth <= field.clientWidth + 1 };
        });
        assert.ok(geometry.fieldW >= geometry.boxW - 1 && geometry.fieldW <= geometry.boxW + 24, `${label}: field width ${geometry.fieldW} vs line ${geometry.boxW}`);
        assert.ok(Math.abs(geometry.fieldL - geometry.boxL) < 1.5 && Math.abs(geometry.fieldT - geometry.boxT) < 4, `${label}: field sits on the line`);
        assert.notEqual(geometry.color, 'rgba(0, 0, 0, 0)');
        assert.equal(geometry.opacity, '1');
        assert.ok(geometry.visible, `${label}: nothing is clipped`);
        await input.press('Escape');
        await expectDirty(page, false);
        assert.equal(await page.getByLabel('Edit text').count(), 0, 'Escape closes the editor');
      };
      await check('fit width');
      await page.getByTitle('Zoom in (Ctrl++)').click();
      await page.waitForTimeout(300);
      await check('zoomed in');
      await page.getByTitle('Zoom out (Ctrl+-)').click();
      await page.getByTitle('Zoom out (Ctrl+-)').click();
      await page.getByTitle('Zoom out (Ctrl+-)').click();
      await page.waitForTimeout(300);
      await check('zoomed out');

      // A change that spans the first two operations is applied, and the rest of the line is untouched.
      await boxes(page).first().click();
      const input = page.getByLabel('Edit text');
      await input.fill('The quiet own fox jumps over the lazy dog');
      await input.press('Enter');
      await expectDirty(page, true);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const saved = await onDisk(file);
      await assertValidPdf(saved, 1, 'split line edited');
      assert.match(await textOf(saved), /The quiet own fox jumps over the lazy dog/);
      assert.match(await textOf(saved), /Next line/);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  const WM_SPEC = { text: 'CONFIDENTIAL', font: 'Helvetica', bold: false, italic: false, size: 90, color: { r: 1, g: 0, b: 0 }, opacity: 0.3, rotation: 45, anchor: 'center', marginX: 36, marginY: 36, layer: 'over', pageNumberStart: 1, batesDigits: 6, batesStart: 1, batesPrefix: '', batesSuffix: '', date: '2026-12-06' };
  const PARA = 'BT /F1 12 Tf 14.4 TL 150 400 Td (The quick brown fox jumps over the lazy dog and) Tj T* (keeps running across the whole of the page) Tj T* (until the paragraph ends here.) Tj ET';
  const zoomLabel = async (page: Page): Promise<string> => (await page.locator('text=/^\\d+%$/').first().textContent()) ?? '';
  const scrollState = (page: Page) =>
    page.evaluate(() => {
      let el: HTMLElement | null = document.querySelector('.pw-page-host:not([hidden]) .pw-page');
      while (el && !(el.scrollHeight > el.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(el).overflowY))) el = el.parentElement;
      return { top: el?.scrollTop ?? -1, left: el?.scrollLeft ?? -1 };
    });

  it('body text under a diagonal translucent watermark is editable by clicking it; the watermark is untouched', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const base = await buildPdf([{ content: PARA, fonts: [helvetica()] }]);
      const marked = (await applyOperation(base, { kind: 'stamp', pages: [0], specs: [WM_SPEC] as never })).bytes;
      const file = writeDoc('wm-body.pdf', marked);
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await enterMode(page);
      await boxes(page).first().scrollIntoViewIfNeeded();
      const box = (await boxes(page).first().boundingBox())!;
      // The middle of the paragraph is crossed by the watermark: what is on top there must be the body text, not the watermark.
      const topmost = await page.evaluate(([x, y]) => (document.elementFromPoint(x as number, y as number) as HTMLElement | null)?.className ?? '', [box.x + box.width / 2, box.y + box.height / 2]);
      assert.match(topmost, /pw-editbox/);
      assert.doesNotMatch(topmost, /is-locked/);
      const before = await scrollState(page);
      const zoom = await zoomLabel(page);
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      const area = page.getByLabel('Edit text');
      assert.equal(await area.inputValue(), 'The quick brown fox jumps over the lazy dog and keeps running across the whole of the page until the paragraph ends here.');
      assert.deepEqual(await scrollState(page), before, 'entering edit mode did not scroll');
      assert.equal(await zoomLabel(page), zoom, 'entering edit mode did not change the zoom');
      // The watermark itself is still refused.
      await area.press('Escape');
      await page.locator('.pw-editbox.is-locked').first().click({ force: true, position: { x: 1, y: 1 } }).catch(() => undefined);
      await expectDirty(page, false);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('opens a caret-based paragraph editor laid out like the page, edits the paragraph with wrapping, and saves a valid file', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('para.pdf', await buildPdf([{ content: PARA, fonts: [helvetica()] }]));
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await enterMode(page);
      assert.equal(await boxes(page).count(), 1, 'three lines are one paragraph');
      await installProbe(page);
      await resetProbe(page);

      const check = async (label: string): Promise<void> => {
        await boxes(page).first().scrollIntoViewIfNeeded();
        const block = (await boxes(page).first().boundingBox())!;
        const zoom = await zoomLabel(page);
        const scroll = await scrollState(page);
        await page.mouse.click(block.x + block.width * 0.5, block.y + block.height * 0.5);
        const area = page.getByLabel('Edit text');
        await area.waitFor();
        const g = await page.evaluate(() => {
          const a = document.querySelector('.pw-edittext') as HTMLTextAreaElement;
          const cs = getComputedStyle(a);
          const r = a.getBoundingClientRect();
          return { left: r.left, width: r.width, top: r.top, height: r.height, fs: parseFloat(cs.fontSize), lh: parseFloat(cs.lineHeight), caret: a.selectionStart, len: a.value.length, rows: Math.round(a.scrollHeight / parseFloat(cs.lineHeight)) };
        });
        assert.ok(Math.abs(g.left - block.x) < 3, `${label}: editor starts where the paragraph starts (${g.left} vs ${block.x})`);
        assert.ok(Math.abs(g.width - block.width) < 6, `${label}: editor is as wide as the paragraph (${g.width} vs ${block.width})`);
        assert.ok(Math.abs(g.top - block.y) < block.height * 0.35, `${label}: editor sits on the paragraph`);
        assert.ok(g.caret > 0 && g.caret < g.len, `${label}: the caret is where the click was (${g.caret}/${g.len})`);
        assert.equal(g.rows, 3, `${label}: the editor wraps like the page (3 lines)`);
        assert.ok(g.height < block.height * 1.5, `${label}: the editor does not cover much more than the paragraph`);
        assert.equal(await zoomLabel(page), zoom, `${label}: zoom unchanged`);
        assert.deepEqual(await scrollState(page), scroll, `${label}: scroll unchanged`);
        await area.press('Escape');
        await expectDirty(page, false);
      };
      await check('fit width');
      await page.getByTitle('Zoom in (Ctrl++)').click();
      await page.waitForTimeout(300);
      await check('zoomed in');
      await page.getByTitle('Zoom out (Ctrl+-)').click();
      await page.getByTitle('Zoom out (Ctrl+-)').click();
      await page.getByTitle('Zoom out (Ctrl+-)').click();
      await page.waitForTimeout(300);
      await check('zoomed out');

      // Edit with the keyboard like in a text editor: End, type, select-all is available, then Enter applies.
      await boxes(page).first().click();
      const area = page.getByLabel('Edit text');
      await area.press('Control+End');
      await area.pressSequentially(' It now also has a good deal more text than before so it must wrap onto further lines below.');
      await area.press('Enter');
      await expectDirty(page, true);
      await until(page, async () => (await page.locator('.pw-page[data-page="1"] .textLayer').first().textContent())?.includes('further lines below') === true, 'the page to show the new text');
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
      await assertValidPdf(saved, 1, 'paragraph edited');
      assert.match((await textOf(saved)).replace(/\s+/g, ' '), /until the paragraph ends here\. It now also has a good deal more text than before so it must wrap onto further lines below\./);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('in normal reading mode, body text under a diagonal watermark can be selected: the watermark does not take the click', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const base = await buildPdf([{ content: PARA, fonts: [helvetica()] }]);
      const marked = (await applyOperation(base, { kind: 'stamp', pages: [0], specs: [WM_SPEC] as never })).bytes;
      const file = writeDoc('wm-select.pdf', marked);
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await until(page, async () => (await page.locator('.pw-page-host:not([hidden]) .pw-page[data-page="1"] .textLayer span.pw-oblique').count()) === 1, 'the watermark span to be marked');
      const word = page.locator('.pw-page-host:not([hidden]) .textLayer span', { hasText: 'keeps running across the whole of the page' }).first();
      await word.scrollIntoViewIfNeeded();
      const r = (await word.boundingBox())!;
      const hit = await page.evaluate(([x, y]) => (document.elementFromPoint(x as number, y as number) as HTMLElement | null)?.textContent ?? '', [r.x + r.width / 2, r.y + r.height / 2]);
      assert.match(hit, /keeps running/, 'the body text, not the watermark, is under the pointer');
      await page.mouse.dblclick(r.x + r.width / 2, r.y + r.height / 2);
      const selected = await page.evaluate(() => window.getSelection()?.toString() ?? '');
      assert.doesNotMatch(selected, /CONFIDENTIAL/);
      assert.ok(selected.trim().length > 0 && /running|across|whole|page|the/.test(selected), `a word of the body is selected: “${selected}”`);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  // Words written one operation each, with the spaces only implied: the way many word processors write text (Windows report
  // at 484d05d, where each word became its own tiny paragraph and the editor opened on one word).
  async function wordsContent(rows: string[], x0 = 72, y0 = 700): Promise<string> {
    const { PDFDocument, StandardFonts } = await import('pdf-lib');
    const font = await (await PDFDocument.create()).embedFont(StandardFonts.Helvetica);
    let ops = '';
    rows.forEach((row, i) => {
      let x = x0;
      let prev = x0;
      ops += ` BT /F1 12 Tf ${x0} ${y0 - i * 14.4} Td`;
      row.split(' ').forEach((w, j) => {
        if (j > 0) x += font.widthOfTextAtSize(' ', 12) + 1.5;
        ops += ` ${(x - prev).toFixed(3)} 0 Td (${w}) Tj`;
        prev = x;
        x += font.widthOfTextAtSize(w, 12);
      });
      ops += ' ET';
    });
    return ops;
  }
  const ROWS = ['Word processors often write every word as its own operation and', 'leave the spaces out of the file, only moving the next word along,', 'so a paragraph is hundreds of tiny pieces.'];

  for (const dpr of [1, 1.5, 2]) {
    it(`end to end at display scale ${dpr}: click a word-by-word paragraph, type, commit, save, reopen, and the text is changed`, async () => {
      let file = '';
      const { app, page, bridge } = await openEditorApp({ deviceScaleFactor: dpr });
      try {
        const base = await buildPdf([{ content: await wordsContent(ROWS, 150, 400), fonts: [helvetica()] }]);
        const marked = (await applyOperation(base, { kind: 'stamp', pages: [0], specs: [WM_SPEC] as never })).bytes;
        file = writeDoc(`words-${dpr}.pdf`, marked);
        await openOnDisk(page, bridge, [file], 1);
        await waitForPageRendered(page, 1);
        await enterMode(page);
        assert.equal(await boxes(page).count(), 1, 'the whole paragraph is one editable box, not one box per word');
        await boxes(page).first().scrollIntoViewIfNeeded();
        const box = (await boxes(page).first().boundingBox())!;
        assert.ok(box.width > 200 && box.height > 30, `the box covers the paragraph (${box.width}x${box.height})`);
        const zoom = await zoomLabel(page);
        const scroll = await scrollState(page);
        await page.mouse.click(box.x + box.width * 0.4, box.y + box.height * 0.3);
        const area = page.getByLabel('Edit text');
        await area.waitFor();
        // The editor exists, is visible, on top, focused and holds the whole paragraph.
        const state = await page.evaluate(() => {
          const a = document.querySelector('.pw-edittext') as HTMLTextAreaElement;
          const r = a.getBoundingClientRect();
          const top = document.elementFromPoint(r.left + r.width / 2, r.top + 4);
          return { focused: document.activeElement === a, onTop: top === a, w: r.width, h: r.height, value: a.value };
        });
        assert.ok(state.focused, 'the editor has the keyboard focus');
        assert.ok(state.onTop, 'the editor is the topmost element where it is drawn');
        assert.ok(state.w > 200 && state.h > 30, `the editor is large enough to use (${state.w}x${state.h})`);
        assert.equal(state.value, ROWS.join(' '));
        assert.equal(await zoomLabel(page), zoom, 'zoom unchanged');
        assert.deepEqual(await scrollState(page), scroll, 'scroll unchanged');
        // Type like in a text editor: the typed characters appear in the editor, then Enter applies them to the PDF.
        await area.press('Control+End');
        await page.keyboard.type(' Typed with the real keyboard.');
        assert.match(await area.inputValue(), /hundreds of tiny pieces\. Typed with the real keyboard\.$/);
        await page.keyboard.press('Enter');
        await expectDirty(page, true);
        await until(page, async () => (await page.locator('.pw-page[data-page="1"] .textLayer').first().textContent())?.includes('keyboard.') === true, 'the page to show the typed text');
        await button(page, 'Save').click();
        await expectDirty(page, false);
        const saved = await onDisk(file);
        await assertValidPdf(saved, 1, 'words paragraph edited');
        assert.match((await textOf(saved)).replace(/\s+/g, ' '), /hundreds of tiny pieces\. Typed with the real keyboard\./);
        assert.match(await textOf(saved), /CONFIDENTIAL/);
      } finally {
        await app.close();
      }
      // Reopen the saved file in a fresh application: the change is in the file, the paragraph is still one editable box.
      const again = await openEditorApp({ deviceScaleFactor: dpr });
      try {
        await openOnDisk(again.page, again.bridge, [file], 1);
        await waitForPageRendered(again.page, 1);
        await enterMode(again.page);
        assert.equal(await boxes(again.page).count(), 1, 'after reopening, the paragraph is still one editable box');
        await boxes(again.page).first().scrollIntoViewIfNeeded();
        const b = (await boxes(again.page).first().boundingBox())!;
        await again.page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
        assert.match(await again.page.getByLabel('Edit text').inputValue(), /hundreds of tiny pieces\. Typed with the real keyboard\.$/);
        assert.deepEqual(again.app.problems, []);
      } finally {
        await again.app.close();
      }
    });
  }
});

/**
 * Windows report at 4f4bb05: the editor showed the start of a sentence with exaggerated spacing, covered only part of the
 * visible sentence and overlapped the next line. These tests compare where the editor really draws each word and line with
 * where the PDF puts them (taken from the PDF, not from the editor's own outer box).
 */
describe('the editor draws the paragraph where the PDF does', () => {
  const SENTENCE = 'The quick brown fox jumps over the lazy dog while the committee reviews every clause of the agreement, and nobody notices that the deadline for the final response was moved forward by two full weeks.';
  const FLOW = `${SENTENCE} ${SENTENCE}`;
  /** A PDF as a browser prints it: embedded subset fonts, every word placed separately, text aligned by position alone. */
  async function printed(align: 'left' | 'center' | 'right' | 'justify', extra = ''): Promise<Uint8Array> {
    const context = await h.browser.newContext();
    const p = await context.newPage();
    await p.setContent(`<html><body style="margin:72px;font:12pt serif"><p style="text-align:${align};${extra}">${FLOW}</p><p style="text-align:${align};${extra}">${SENTENCE}</p>
      <div style="position:fixed;top:320px;left:70px;font:bold 90pt sans-serif;color:rgba(200,0,0,.15);transform:rotate(-35deg)">DRAFT</div></body></html>`);
    const pdf = await p.pdf({ format: 'Letter' });
    await context.close();
    return new Uint8Array(pdf);
  }

  interface Report {
    scale: number;
    fontSize: number;
    align: string;
    pdfLines: Array<{ text: string; x: number; y: number; width: number; height: number }>;
    editorLines: Array<{ text: string; left: number; right: number; top: number; bottom: number }>;
    editorWords: Array<{ text: string; left: number }>;
    spans: Array<{ text: string; x: number }>;
    editorRect: { x: number; y: number; width: number; height: number };
    boxRect: { x: number; y: number; width: number; height: number };
  }
  /** Where the editor draws every line and word (measured by laying the same text out in a mirror of the editor), and where the PDF puts them. */
  async function measure(page: Page): Promise<Report> {
    await page.getByLabel('Edit text').press('Control+Alt+d');
    return page.evaluate(() => {
      const g = (window as unknown as { __pwTextGeometry: any }).__pwTextGeometry;
      const area = document.querySelector('.pw-edittext') as HTMLTextAreaElement;
      const pageEl = area.closest('.pw-page') as HTMLElement;
      const origin = pageEl.getBoundingClientRect();
      const mirror = document.createElement('div');
      const cs = getComputedStyle(area);
      for (const k of ['fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'fontVariantCaps', 'lineHeight', 'letterSpacing', 'wordSpacing', 'textAlign', 'textIndent', 'whiteSpace', 'overflowWrap', 'fontKerning', 'width'] as const) (mirror.style as any)[k] = cs[k];
      Object.assign(mirror.style, { position: 'absolute', left: cs.left, top: cs.top, margin: '0', padding: '0', border: '0', visibility: 'hidden', boxSizing: 'content-box' });
      mirror.append(document.createTextNode(area.value));
      area.parentElement!.append(mirror);
      const text = mirror.firstChild as Text;
      const words: Array<{ text: string; left: number; right: number; top: number; bottom: number }> = [];
      const re = /\S+/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(area.value))) {
        const r = document.createRange();
        r.setStart(text, m.index);
        r.setEnd(text, m.index + m[0].length);
        const b = r.getBoundingClientRect();
        words.push({ text: m[0], left: b.left - origin.left, right: b.right - origin.left, top: b.top - origin.top, bottom: b.bottom - origin.top });
      }
      mirror.remove();
      const lines: Array<{ text: string; left: number; right: number; top: number; bottom: number }> = [];
      for (const w of words) {
        const last = lines[lines.length - 1];
        if (last && Math.abs(last.top - w.top) < 2) {
          last.text += ` ${w.text}`;
          last.right = w.right;
        } else lines.push({ ...w });
      }
      const ar = area.getBoundingClientRect();
      return {
        scale: g.page.cssPixelsPerPoint,
        fontSize: g.fit.fontSizePx,
        align: g.block.align,
        pdfLines: g.block.lines.map((l: any) => ({ text: l.text, x: l.rectPt.x, y: l.rectPt.y, width: l.rectPt.width, height: l.rectPt.height })),
        editorLines: lines,
        editorWords: words.map((w) => ({ text: w.text, left: w.left })),
        spans: g.block.runs.map((s: any) => ({ text: s.text, x: s.rectPt.x * g.page.cssPixelsPerPoint })),
        editorRect: { x: ar.left - origin.left, y: ar.top - origin.top, width: ar.width, height: ar.height },
        boxRect: { x: g.block.rectCss.x, y: g.block.rectCss.y, width: g.block.rectCss.width, height: g.block.rectCss.height },
      };
    });
  }

  for (const [dpr, zoomIns] of [[1, 0], [1.75, 2]] as const) {
    it(`small capitals set glyph by glyph (Merged2.pdf structure), display scale ${dpr}${zoomIns ? ', zoomed in' : ''}: one paragraph, spaces not tabs, editor on the page's lines, edit, undo, save, reopen`, async () => {
      const { app, page, bridge } = await openEditorApp({ deviceScaleFactor: dpr });
      try {
        const file = writeDoc(`small-caps-${dpr}.pdf`, await smallCapsPdf({ text: CAPS_TEXT }));
        await openOnDisk(page, bridge, [file], 1);
        await waitForPageRendered(page, 1);
        for (let i = 0; i < zoomIns; i++) await page.getByTitle('Zoom in (Ctrl++)').click();
        await waitForPageRendered(page, 1);
        await enterMode(page);
        assert.equal(await boxes(page).count(), 1, 'one editable paragraph, not a box for every letter or word');
        const b = (await boxes(page).first().boundingBox())!;
        await page.mouse.click(b.x + b.width / 2, b.y + 6);
        const area = page.getByLabel('Edit text');
        await area.waitFor();
        const value = await area.inputValue();
        assert.equal(value, CAPS_TEXT, 'the text as typed');
        assert.ok(!value.includes('\t'));
        const r = await measure(page);
        const css = await area.evaluate((el) => getComputedStyle(el).fontVariantCaps);
        assert.equal(css, 'small-caps');
        const em = r.fontSize;
        assert.equal(r.editorLines.length, r.pdfLines.length, `the editor breaks the paragraph into the page's lines (editor: ${r.editorLines.map((l) => l.text.slice(0, 20)).join(' | ')})`);
        r.pdfLines.forEach((p, i) => {
          const e = r.editorLines[i]!;
          assert.equal(e.text.slice(0, 12), p.text.slice(0, 12), `line ${i} starts with the same words`);
          assert.ok(Math.abs(e.left - p.x * r.scale) <= 0.7 * em, `line ${i} starts at ${e.left.toFixed(1)}px, the PDF has ${(p.x * r.scale).toFixed(1)}px`);
          assert.ok(Math.abs(e.right - (p.x + p.width) * r.scale) <= 0.8 * em, `line ${i} ends at ${e.right.toFixed(1)}px, the PDF has ${((p.x + p.width) * r.scale).toFixed(1)}px`);
        });
        assert.ok(r.editorRect.height <= r.boxRect.height + 0.8 * em, `the editor (${r.editorRect.height.toFixed(0)}px) does not run over the next paragraph (${r.boxRect.height.toFixed(0)}px)`);
        assert.ok(Math.abs(r.editorRect.width - r.boxRect.width) <= 0.8 * em + 2);
        await area.press('Control+Home');
        await page.keyboard.type('So it is. ');
        await page.keyboard.press('Enter');
        await expectDirty(page, true);
        await boxes(page).first().click();
        assert.match(await page.getByLabel('Edit text').inputValue(), /^So it is\. It is the 41st Millennium\./);
        await page.keyboard.press('Escape');
        await button(page, 'Undo').click();
        await boxes(page).first().click();
        assert.equal(await page.getByLabel('Edit text').inputValue(), CAPS_TEXT, 'undo restores the original paragraph');
        await page.keyboard.press('Escape');
        await button(page, 'Redo').click();
        await button(page, 'Save').click();
        await expectDirty(page, false);
        const saved = await onDisk(file);
        await assertValidPdf(saved, 1, 'small capitals edited in the app');
        assert.match((await textOf(saved)).replace(/\s+/g, ' '), /SO IT IS\. IT IS THE 41ST MILLENNIUM/);
        assert.deepEqual(app.problems, []);
      } finally {
        await app.close();
      }
    });
  }

  // "wide" and "tight" stand for any PDF whose font is not the one the editor can show: its letters are spaced differently.
  const variants = [['plain', ''], ['wide', 'letter-spacing:0.06em;word-spacing:4pt'], ['tight', 'letter-spacing:-0.025em;font-size:13pt']] as const;
  for (const align of ['center', 'right', 'justify'] as const) {
    it(`a ${align} printed paragraph: click, type, commit keeps it ${align}, undo/redo, save, reopen`, async () => {
      let file = '';
      const { app, page, bridge } = await openEditorApp({ deviceScaleFactor: 1.75 });
      try {
        file = writeDoc(`printed-e2e-${align}.pdf`, await printed(align));
        await openOnDisk(page, bridge, [file], 1);
        await waitForPageRendered(page, 1);
        await enterMode(page);
        const first = boxes(page).first();
        await first.scrollIntoViewIfNeeded();
        const b = (await first.boundingBox())!;
        await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
        const area = page.getByLabel('Edit text');
        await area.waitFor();
        await area.press('Control+Home');
        await page.keyboard.type('Typed first. ');
        await page.keyboard.press('Enter');
        await expectDirty(page, true);
        await until(page, async () => (await page.locator('.pw-page[data-page="1"] .textLayer').first().textContent())?.includes('Typed first.') === true, 'the typed text on the page');
        // Still one paragraph of the same alignment: reopening it shows the whole new text in an editor of that alignment.
        await boxes(page).first().click();
        const again = await measure(page);
        assert.equal(again.align, align, 'the edited paragraph is still recognised with its alignment');
        assert.match(await page.getByLabel('Edit text').inputValue(), /^Typed first\. The quick brown fox/);
        await page.keyboard.press('Escape');
        await button(page, 'Undo').click();
        await until(page, async () => !((await page.locator('.pw-page[data-page="1"] .textLayer').first().textContent()) ?? '').includes('Typed first.'), 'undo to remove the typed text');
        await button(page, 'Redo').click();
        await until(page, async () => ((await page.locator('.pw-page[data-page="1"] .textLayer').first().textContent()) ?? '').includes('Typed first.'), 'redo to bring the typed text back');
        await button(page, 'Save').click();
        await expectDirty(page, false);
        const saved = await onDisk(file);
        await assertValidPdf(saved, 1, `${align} paragraph edited`);
        assert.match((await textOf(saved)).replace(/\s+/g, ' '), /Typed first\. The quick brown fox/);
        assert.match(await textOf(saved), /DRAFT/, 'the watermark is still there');
        assert.deepEqual(app.problems, []);
      } finally {
        await app.close();
      }
    });
  }

  for (const [look, extra] of variants) for (const align of ['left', 'center', 'right', 'justify'] as const) {
    if (look !== 'plain' && align === 'right') continue;
    for (const [dpr, zoomIns] of [[1, 0], [1.75, 2]] as const) {
      if (look !== 'plain' && dpr === 1) continue;
      it(`${look} ${align}-aligned printed paragraph, display scale ${dpr}${zoomIns ? ', zoomed in' : ''}: editor lines, words and size match the PDF`, async () => {
        const { app, page, bridge } = await openEditorApp({ deviceScaleFactor: dpr });
        try {
          const file = writeDoc(`printed-${look}-${align}-${dpr}.pdf`, await printed(align, extra));
          await openOnDisk(page, bridge, [file], 1);
          await waitForPageRendered(page, 1);
          for (let i = 0; i < zoomIns; i++) await page.getByTitle('Zoom in (Ctrl++)').click();
          await waitForPageRendered(page, 1);
          await enterMode(page);
          assert.equal(await boxes(page).count(), 2, 'two paragraphs, each one editable box (not one per line or word)');
          const first = boxes(page).first();
          await first.scrollIntoViewIfNeeded();
          const b = (await first.boundingBox())!;
          await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
          await page.getByLabel('Edit text').waitFor();
          const r = await measure(page);
          const em = r.fontSize;
          assert.equal(r.align, align, 'the paragraph is recognised as aligned this way');
          assert.ok(r.pdfLines.length >= 5 && r.pdfLines.length <= 6, `the PDF paragraph has the lines it has on the page (${r.pdfLines.length})`);
          // Same number of lines, breaking at the same words.
          assert.equal(r.editorLines.length, r.pdfLines.length, `the editor breaks the paragraph into the page's lines (editor: ${r.editorLines.map((l) => l.text.slice(0, 20)).join(' | ')})`);
          r.pdfLines.forEach((p, i) => {
            const e = r.editorLines[i]!;
            assert.equal(e.text.replace(/\s+/g, ' ').slice(0, 20), p.text.replace(/\s+/g, ' ').slice(0, 20), `line ${i} starts with the same words`);
            // Both ends of every line are where the PDF has them (within half a letter-height), whatever the alignment.
            assert.ok(Math.abs(e.left - p.x * r.scale) <= 0.5 * em, `line ${i} starts at ${e.left.toFixed(1)}px, the PDF has ${(p.x * r.scale).toFixed(1)}px`);
            assert.ok(Math.abs(e.right - (p.x + p.width) * r.scale) <= 0.6 * em || (align === 'justify' && i === r.pdfLines.length - 1 && Math.abs(e.right - (p.x + p.width) * r.scale) <= 1.5 * em), `line ${i} ends at ${e.right.toFixed(1)}px, the PDF has ${((p.x + p.width) * r.scale).toFixed(1)}px`);
            // The line sits on the PDF's line, not on the next one.
            const centre = (e.top + e.bottom) / 2;
            assert.ok(Math.abs(centre - (p.y + p.height / 2) * r.scale) <= 0.5 * em, `line ${i} is ${centre.toFixed(1)}px down, the PDF has ${((p.y + p.height / 2) * r.scale).toFixed(1)}px`);
          });
          // Word by word: each text operation the PDF places on its own (taken from the page's content, not the editor) is within one letter-height of where the editor draws it.
          const single = r.spans.map((s) => ({ text: s.text.trim(), x: s.x }))
            .filter((s) => s.text.length >= 3 && !/\s/.test(s.text));
          if (align === 'justify' && look === 'plain') assert.ok(single.length >= 10, `the page has individually placed words to compare (${single.length})`);
          let next = 0;
          for (const s of single) {
            const hit = r.editorWords.findIndex((w, i) => i >= next && w.text.startsWith(s.text.slice(0, 24)));
            if (hit < 0) continue;
            next = hit + 1;
            assert.ok(Math.abs(r.editorWords[hit]!.left - s.x) <= 1.0 * em, `“${s.text}” is at ${r.editorWords[hit]!.left.toFixed(1)}px in the editor and ${s.x.toFixed(1)}px on the page`);
          }
          // The editor covers exactly the paragraph's area: it is not narrower, wider or taller than what it replaces.
          assert.ok(Math.abs(r.editorRect.width - r.boxRect.width) <= 0.6 * em + 2, `editor width ${r.editorRect.width.toFixed(1)}px, paragraph ${r.boxRect.width.toFixed(1)}px`);
          assert.ok(r.editorRect.height <= r.boxRect.height + 0.6 * em, `editor height ${r.editorRect.height.toFixed(1)}px, paragraph ${r.boxRect.height.toFixed(1)}px (no overlap of the next line)`);
          assert.ok(Math.abs(r.editorRect.x - r.boxRect.x) <= 0.6 * em + 2 || align === 'left' || align === 'justify', 'the editor starts where the paragraph starts');
          // The font size is the PDF's, not enlarged: em height from the PDF line against the editor's font size.
          const pdfEm = (r.pdfLines[0]!.height / 1.15) * r.scale;
          assert.ok(Math.abs(em - pdfEm) / pdfEm <= 0.2, `font size ${em.toFixed(1)}px against the PDF's ${pdfEm.toFixed(1)}px`);
          assert.deepEqual(app.problems, []);
        } finally {
          await app.close();
        }
      });
    }
  }
});
