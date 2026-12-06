/** "Edit text" in the real interface: boxes over the text, the inline editor, applying, refusing, undo, save. */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { Page } from 'playwright';
import { createNodePdfEngine } from '../../src/engine/node/node-engine';
import { startHarness, waitForPageRendered, type Harness } from './harness';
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

const CONTENT = 'BT /F1 14 Tf 72 700 Td (Hello World) Tj 0 -30 Td [(Kern) -80 (ed) 40 ( line)] TJ ET';
const boxes = (page: Page) => page.locator('.pw-page-host:not([hidden]) .pw-editbox');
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
      await boxes(page).filter({ hasNot: page.locator('.is-locked') }).first().click();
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
          const field = document.querySelector('.pw-editinput') as HTMLInputElement;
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
});
