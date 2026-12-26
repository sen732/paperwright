/**
 * Printing through the real interface: what reaches the system's printing is caught as a PDF of the printed paper (made by
 * Chromium's own print path) and compared with the document by an independent renderer (poppler).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { PDFDocument, PDFName, degrees, rgb } from 'pdf-lib';
import type { Page } from 'playwright';
import { encryptDocument } from '../../src/engine/security/document';
import { button, isDirty, openEditorApp, openOnDisk, useHarness, writeDoc, type Bridge } from './editor-app';
import { startHarness, waitForPageRendered, type Harness } from './harness';

let h: Harness;
before(async () => {
  h = await startHarness();
  useHarness(h);
});
after(async () => {
  await h?.close();
});

/** Page n is `n` in 200 pt digits plus a coloured bar at its lower left corner. */
async function numbered(count: number, size: [number, number] = [612, 792]): Promise<PDFDocument> {
  const doc = await PDFDocument.create();
  for (let i = 1; i <= count; i++) {
    const page = doc.addPage(size);
    page.drawText(String(i), { x: 200, y: 300, size: 200 });
    page.drawRectangle({ x: 0, y: 0, width: 60, height: 60, color: rgb(1, 0, 0) });
  }
  return doc;
}

interface Picture { width: number; height: number; data: Buffer }
/** Every page drawn by poppler at 36 dpi. */
function draw(pdf: Uint8Array): Picture[] {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-print-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.pdf'), pdf);
    execFileSync('pdftoppm', ['-r', '36', path.join(dir, 'a.pdf'), path.join(dir, 'p')]);
    return fs.readdirSync(dir).filter((f) => f.endsWith('.ppm')).sort().map((f) => {
      const raw = fs.readFileSync(path.join(dir, f));
      const head = /^P6\s+(\d+)\s+(\d+)\s+255\s/.exec(raw.subarray(0, 40).toString('latin1'))!;
      return { width: Number(head[1]), height: Number(head[2]), data: raw.subarray(head[0].length) };
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
/** Mean difference per colour value, 0-255. */
function difference(a: Picture, b: Picture): number {
  assert.deepEqual([a.width, a.height], [b.width, b.height], 'size of the printed paper');
  let sum = 0;
  for (let i = 0; i < a.data.length; i++) sum += Math.abs(a.data[i]! - b.data[i]!);
  return sum / a.data.length;
}
const at = (p: Picture, x: number, y: number): number[] => Array.from(p.data.subarray((y * p.width + x) * 3, (y * p.width + x) * 3 + 3));
const isRed = (c: number[]): boolean => c[0]! > 200 && c[1]! < 60 && c[2]! < 60;

const dialogOf = (page: Page) => page.getByTestId('print-dialog');
async function open(page: Page): Promise<void> {
  await page.keyboard.press('Control+p');
  await dialogOf(page).waitFor();
  await page.waitForFunction(() => /^Sheet /.test(document.querySelector('[data-testid="print-sheets"]')?.textContent ?? ''));
}
async function print(page: Page, bridge: Bridge): Promise<{ sheets: Picture[]; options: Bridge['printed'][number]['options'] }> {
  const before = bridge.printed.length;
  await dialogOf(page).getByRole('button', { name: 'Print…' }).click();
  await dialogOf(page).waitFor({ state: 'detached', timeout: 60_000 });
  assert.equal(bridge.printed.length, before + 1);
  const job = bridge.printed[before]!;
  return { sheets: draw(job.pdf), options: job.options };
}
const sheetsText = (page: Page, text: string) => page.waitForFunction((t) => document.querySelector('[data-testid="print-sheets"]')?.textContent === t, text);

describe('printing', () => {
  it('prints every page as it looks in the document, and leaves the document and the window as they were', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const doc = await numbered(3);
      doc.getPage(1).setRotation(degrees(180));
      const bytes = await doc.save();
      await openOnDisk(page, bridge, [writeDoc('three.pdf', bytes)], 1);
      await waitForPageRendered(page, 1);
      await open(page);
      await dialogOf(page).getByRole('img', { name: 'Preview of sheet 1' }).waitFor();
      await dialogOf(page).getByLabel('Size', { exact: true }).selectOption('actual');
      const { sheets, options } = await print(page, bridge);
      const source = draw(bytes);
      assert.equal(sheets.length, 3);
      sheets.forEach((s, i) => assert.ok(difference(s, source[i]!) < 2, `page ${i + 1} differs by ${difference(s, source[i]!)}`));
      assert.ok(difference(sheets[0]!, source[2]!) > 2, 'the comparison notices a different page');
      assert.deepEqual([options.silent, options.copies, options.color, options.landscape], [false, 1, true, false]);
      assert.deepEqual(options.pageSize, { width: 215900, height: 279400 });
      assert.equal(await page.locator('.pw-print').count(), 0, 'the sheets are taken away again');
      assert.equal(await page.evaluate(() => document.adoptedStyleSheets.length), 0);
      assert.equal(await isDirty(page), false);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('range, last page first, copies, black and white, and two pages on a sheet; the preview follows', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const bytes = await (await numbered(5)).save();
      await openOnDisk(page, bridge, [writeDoc('five.pdf', bytes)], 1);
      await waitForPageRendered(page, 1);
      await button(page, 'Print…').click();
      const d = dialogOf(page);
      await sheetsText(page, 'Sheet 1 of 5');
      await d.getByLabel('Page range').fill('2-4');
      await sheetsText(page, 'Sheet 1 of 3');
      await d.getByLabel('Last page first').check();
      await d.getByLabel('Black and white').check();
      await d.getByLabel('Copies').fill('2');
      await d.getByRole('button', { name: 'Next sheet' }).click();
      await d.getByRole('img', { name: 'Preview of sheet 2' }).waitFor();
      const job = await print(page, bridge);
      const source = draw(bytes);
      assert.equal(job.sheets.length, 3);
      assert.deepEqual([job.options.copies, job.options.color], [2, false]);
      // which page is it? the nearest one (the bar is grey now, so not equal)
      const nearest = (s: Picture): number => source.map((p, i) => [difference(s, p), i + 1] as const).sort((a, b) => a[0] - b[0])[0]![1];
      assert.deepEqual(job.sheets.map(nearest), [4, 3, 2]);
      const bar = at(job.sheets[0]!, 20, job.sheets[0]!.height - 20);
      assert.ok(Math.max(...bar) - Math.min(...bar) < 6 && bar[0]! < 120, `the red bar is printed grey: ${bar}`);

      await open(page);
      await d.getByLabel('Pages on a sheet').selectOption('2');
      await sheetsText(page, 'Sheet 1 of 3');
      const two = await print(page, bridge);
      assert.equal(two.sheets.length, 3);
      assert.equal(two.options.landscape, true);
      assert.ok(two.sheets.every((s) => s.width > s.height));
      const bars = (s: Picture): number => {
        // red areas along the row of the bars
        let runs = 0;
        let inside = false;
        const y = Math.round(s.height * 0.86);
        for (let x = 0; x < s.width; x++) {
          const red = isRed(at(s, x, y));
          if (red && !inside) runs++;
          inside = red;
        }
        return runs;
      };
      assert.deepEqual(two.sheets.map(bars), [2, 2, 1], 'two pages side by side, the last sheet with one');
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('says when pages are cut at actual size, and checks what is typed', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      await openOnDisk(page, bridge, [writeDoc('big.pdf', await (await numbered(2, [1190.55, 1683.78])).save())], 1);
      await waitForPageRendered(page, 1);
      await open(page);
      const d = dialogOf(page);
      await d.getByLabel('Paper size').selectOption('A4');
      assert.equal(await d.getByTestId('print-cut').count(), 0, 'shrunk to fit at first');
      await d.getByLabel('Size', { exact: true }).selectOption('actual');
      await d.getByText('2 sheets are too small').waitFor();
      const go = d.getByRole('button', { name: 'Print…' });
      await d.getByLabel('Page range').fill('9');
      await d.getByText(/outside the document/).waitFor();
      assert.equal(await go.isDisabled(), true);
      await d.getByLabel('Page range').fill('1');
      await d.getByLabel('Copies').fill('0');
      await d.getByText(/number of copies must be/).waitFor();
      assert.equal(await go.isDisabled(), true);
      await d.getByLabel('Copies').fill('1');
      const { sheets } = await print(page, bridge);
      assert.equal(sheets.length, 1);
      assert.ok(Math.abs(sheets[0]!.width - 298) <= 1 && Math.abs(sheets[0]!.height - 421) <= 1, `A4 paper: ${sheets[0]!.width} x ${sheets[0]!.height}`);
      assert.equal(isRed(at(sheets[0]!, 3, sheets[0]!.height - 4)), false, 'the corner of the page is outside the paper');
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('keeps the dialog open when the system dialog is cancelled or no printer answers', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      await openOnDisk(page, bridge, [writeDoc('one.pdf', await (await numbered(1)).save())], 1);
      await waitForPageRendered(page, 1);
      await open(page);
      const d = dialogOf(page);
      const go = d.getByRole('button', { name: 'Print…' });
      bridge.printAnswer = { success: false, reason: 'Print job canceled' };
      await go.click();
      await d.getByText('Printing was cancelled.').waitFor();
      bridge.printAnswer = { success: false, reason: 'Invalid printer settings' };
      await go.click();
      await d.getByText(/could not be printed \(Invalid printer settings\)/).waitFor();
      assert.equal(await page.locator('.pw-print').count(), 0);
      await page.keyboard.press('Escape');
      await d.waitFor({ state: 'detached' });
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('leaves out comments when asked', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const doc = await numbered(1);
      const p = doc.getPage(0);
      const look = doc.context.register(doc.context.stream('0 0 1 rg 0 0 200 100 re f', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 200, 100] }));
      const square = doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'Square', Rect: [300, 600, 500, 700], F: 4, AP: { N: look } }));
      p.node.set(PDFName.of('Annots'), doc.context.obj([square]));
      await openOnDisk(page, bridge, [writeDoc('comment.pdf', await doc.save())], 1);
      await waitForPageRendered(page, 1);
      const isBlue = (s: Picture): boolean => {
        const c = at(s, 200, 71);
        return c[2]! > 200 && c[0]! < 60;
      };
      await open(page);
      assert.equal(isBlue((await print(page, bridge)).sheets[0]!), true, 'printed with the comment');
      await open(page);
      await dialogOf(page).getByLabel('Print comments and form fields').uncheck();
      assert.equal(isBlue((await print(page, bridge)).sheets[0]!), false, 'printed without it');
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('respects a document that forbids printing, or allows it at low quality only', async () => {
    const protect = async (permissions: { print?: boolean; printHighQuality?: boolean }): Promise<Uint8Array> => {
      const doc = await numbered(1);
      await encryptDocument(doc, { userPassword: 'reader', ownerPassword: 'owner', permissions });
      return doc.save({ useObjectStreams: false, updateFieldAppearances: false });
    };
    const { app, page, bridge } = await openEditorApp();
    const unlock = async (name: string, bytes: Uint8Array, tabs: number): Promise<void> => {
      bridge.nextOpen = [writeDoc(name, bytes)];
      await page.getByRole('button', { name: 'Open', exact: true }).click();
      const ask = page.getByTestId('password-dialog');
      await ask.getByLabel('Password').fill('reader');
      await ask.getByRole('button', { name: 'Open', exact: true }).click();
      await page.waitForFunction((n) => document.querySelectorAll('.pw-tab').length === n, tabs);
      await waitForPageRendered(page, 1);
    };
    try {
      await unlock('no-print.pdf', await protect({ print: false, printHighQuality: false }), 1);
      await page.keyboard.press('Control+p');
      const d = dialogOf(page);
      await d.getByText(/permissions do not allow printing/).waitFor();
      assert.equal(await d.getByRole('button', { name: 'Print…' }).isDisabled(), true);
      await page.keyboard.press('Escape');
      await unlock('low.pdf', await protect({ printHighQuality: false }), 2);
      await open(page);
      await d.getByText(/low quality \(150 dpi\)/).waitFor();
      const { sheets } = await print(page, bridge);
      assert.equal(sheets.length, 1);
      const pdf = await PDFDocument.load(bridge.printed[0]!.pdf);
      const widths = pdf.context.enumerateIndirectObjects().flatMap(([, o]) => {
        const w = (o as { dict?: { get(n: PDFName): unknown } }).dict?.get(PDFName.of('Width'));
        return w ? [Number(String(w))] : [];
      });
      assert.deepEqual(widths, [1275], 'a Letter page 8.5 in wide at 150 dpi');
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});
