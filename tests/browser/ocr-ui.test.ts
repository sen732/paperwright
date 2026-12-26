/**
 * Recognizing scanned pages in the application, with the real local engine behind the bridge: the dialog finds the engine and its
 * languages, reads a scanned page and a sideways one, adds the words as one undoable edit, search finds them, the saved file is read
 * by independent tools, and a reopened file still has the text. Skipped where the engine is not installed.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';
import type { Page } from 'playwright';
import { button, expectDirty, openEditorApp, openOnDisk, useHarness, writeDoc } from './editor-app';
import { startHarness, waitForPageRendered, type Harness } from './harness';
import { LINES, haveTesseract, rasterize, scanPdf, text, textPage } from '../support/ocr-fixtures';

let harness: Harness;
before(async () => {
  harness = await startHarness();
  useHarness(harness);
});
after(async () => harness?.close());

async function openBar(page: Page): Promise<void> {
  if ((await page.getByTestId('comment-bar').count()) === 0) await button(page, 'Comment').click();
}

describe('OCR, in the application', () => {
  it('recognizes a scanned page and a sideways one, undoes and redoes, saves a searchable file and reopens it', async (t) => {
    if (!(await haveTesseract)) return t.skip('Tesseract is not installed here');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-ocrui-'));
    const src = path.join(dir, 'src.pdf');
    fs.writeFileSync(src, await textPage());
    const png = new Uint8Array(fs.readFileSync(rasterize(src, 150, path.join(dir, 'scan'))));
    const sideways = new Uint8Array(await sharp(Buffer.from(png)).rotate(90).png().toBuffer());
    const doc = await PDFDocument.create({ updateMetadata: false });
    doc.addPage([612, 792]).drawImage(await doc.embedPng(png), { x: 0, y: 0, width: 612, height: 792 });
    doc.addPage([792, 612]).drawImage(await doc.embedPng(sideways), { x: 0, y: 0, width: 792, height: 612 });
    doc.addPage([612, 792]); // a blank page
    const file = writeDoc('ocr-scan.pdf', new Uint8Array(await doc.save()));
    assert.equal(text(file), '');
    const { app, page, bridge } = await openEditorApp();
    try {
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await openBar(page);
      await button(page, 'Recognize text…').click();
      const dialog = page.getByTestId('ocr-dialog');
      await dialog.getByLabel('Language eng').waitFor({ timeout: 8000 }).catch(async (e) => { throw new Error(`${e.message}\nBODY: ${(await page.locator('body').innerText()).slice(0, 600)}\nPROBLEMS: ${JSON.stringify(app.problems)}`); });
      assert.ok((await dialog.getByLabel(/^Language /).count()) >= 2, 'the installed languages are listed');
      assert.equal(await dialog.getByLabel('Language eng').isChecked(), true);

      // checks before anything runs
      await dialog.getByLabel('Resolution').fill('20');
      assert.equal(await dialog.getByRole('button', { name: 'Recognize this document' }).isDisabled(), true);
      await dialog.getByRole('alert').getByText(/100 to 600/).waitFor();
      await dialog.getByLabel('Resolution').fill('150');

      await dialog.getByRole('button', { name: 'Recognize this document' }).click();
      await dialog.getByTestId('ocr-message').getByText(/Text added to 2 pages/).waitFor({ timeout: 120_000 });
      const report = await dialog.getByTestId('ocr-report').allInnerTexts();
      assert.match(report[0] ?? '', /Page 1: Text added[\s\S]*Page 2: Text added[\s\S]*Page 3: Blank/);
      await dialog.getByRole('button', { name: 'Close' }).click();
      await expectDirty(page, true);

      // Undo takes the whole run back; Redo brings it again
      await button(page, 'Undo').click();
      await expectDirty(page, false);
      await button(page, 'Redo').click();
      await expectDirty(page, true);

      // search in the application finds recognized words
      await page.keyboard.press('Control+f');
      const input = page.getByTestId('search-input');
      await input.fill('Northwind');
      // the view reloads the document after Redo; under load the first search can run against the previous version, so ask again
      for (let attempt = 0; ; attempt++) {
        await page.getByTestId('search-run').click();
        const done = await page.getByTestId('search-status').getByText(/2 matches? in/).waitFor({ timeout: 15_000 }).then(() => true, () => false);
        if (done) break;
        assert.ok(attempt < 3, `search status: ${await page.getByTestId('search-status').innerText()}`);
      }

      await button(page, 'Save').click();
      await expectDirty(page, false);
      const got = text(file);
      for (const line of LINES) assert.ok(got.includes(line), `saved file has "${line}": ${got}`);
      assert.equal(spawnSync('qpdf', ['--check', file]).status, 0);
      const py = spawnSync('python3', ['-I', '-c', 'import pypdf,sys\nr=pypdf.PdfReader(sys.argv[1])\nprint(len(r.pages), "Northwind" in r.pages[0].extract_text(), "Northwind" in r.pages[1].extract_text(), r.pages[2].extract_text().strip()=="")', file], { encoding: 'utf8' });
      assert.equal(py.stdout.trim(), '3 True True True');
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
    // a fresh start: the saved file still has its text
    const second = await openEditorApp();
    try {
      await openOnDisk(second.page, second.bridge, [file], 1);
      await waitForPageRendered(second.page, 1);
      await second.page.keyboard.press('Control+f');
      await second.page.getByTestId('search-input').fill('Wingtip');
      await second.page.getByTestId('search-run').click();
      await second.page.getByTestId('search-status').getByText(/2 matches? in/).waitFor({ timeout: 30_000 });
    } finally {
      await second.app.close();
    }
  });

  it('batch: recognizes several files and saves searchable copies without touching the originals or skipping the damaged one silently', async (t) => {
    if (!(await haveTesseract)) return t.skip('Tesseract is not installed here');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-ocrui2-'));
    const src = path.join(dir, 'src.pdf');
    fs.writeFileSync(src, await textPage());
    const png = new Uint8Array(fs.readFileSync(rasterize(src, 150, path.join(dir, 'scan'))));
    const a = writeDoc('ocrb-a.pdf', await scanPdf(png, 612, 792));
    const b = writeDoc('ocrb-b.pdf', await scanPdf(png, 612, 792));
    const bad = writeDoc('ocrb-bad.pdf', new Uint8Array(Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n')));
    const originals = [a, b].map((f) => fs.readFileSync(f));
    const open = writeDoc('ocrb-open.pdf', await scanPdf(png, 612, 792));
    const { app, page, bridge } = await openEditorApp();
    try {
      await openOnDisk(page, bridge, [open], 1);
      await waitForPageRendered(page, 1);
      await openBar(page);
      await button(page, 'Recognize text…').click();
      const dialog = page.getByTestId('ocr-dialog');
      await dialog.getByLabel('Resolution').fill('150');
      bridge.nextOpen = [a, b, bad];
      await dialog.getByRole('button', { name: 'Add PDFs…' }).click();
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="ocr-batch-files"] li').length >= 2);
      await dialog.getByRole('button', { name: /^Recognize \d+ files?$/ }).click();
      await dialog.getByTestId('ocr-batch-results').waitFor({ timeout: 180_000 });
      const lines = await dialog.getByTestId('ocr-batch-results').locator('li').allInnerTexts();
      assert.ok(lines.some((l) => /ocrb-a\.pdf: Text added to 1 of 1 pages/.test(l)), lines.join('|'));
      assert.ok(lines.some((l) => /ocrb-b\.pdf: Text added to 1 of 1 pages/.test(l)), lines.join('|'));
      if (lines.some((l) => /ocrb-bad/.test(l))) assert.ok(lines.some((l) => /ocrb-bad\.pdf: (Failed|No text)/.test(l)), lines.join('|'));
      const folder = path.join(dir, 'out');
      fs.mkdirSync(folder);
      bridge.nextFolder = folder;
      await dialog.getByRole('button', { name: 'Save searchable copies…' }).click();
      await dialog.getByTestId('ocr-message').getByText(/Saved .*searchable/).waitFor();
      assert.deepEqual(fs.readdirSync(folder).sort(), ['ocrb-a-searchable.pdf', 'ocrb-b-searchable.pdf']);
      for (const f of fs.readdirSync(folder)) {
        assert.ok(text(path.join(folder, f)).includes('Northwind'));
        assert.equal(spawnSync('qpdf', ['--check', path.join(folder, f)]).status, 0);
      }
      [a, b].forEach((f, i) => assert.equal(Buffer.compare(fs.readFileSync(f), originals[i] as Buffer), 0, 'originals are untouched'));
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('shows the words over the page first: one is corrected, one left out, and only then the text is added', async (t) => {
    if (!(await haveTesseract)) return t.skip('Tesseract is not installed here');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-ocrui3-'));
    const src = path.join(dir, 'src.pdf');
    fs.writeFileSync(src, await textPage());
    const png = new Uint8Array(fs.readFileSync(rasterize(src, 150, path.join(dir, 'scan'))));
    const file = writeDoc('ocr-check.pdf', await scanPdf(png, 612, 792));
    const { app, page, bridge } = await openEditorApp();
    try {
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await openBar(page);
      await button(page, 'Recognize text…').click();
      const dialog = page.getByTestId('ocr-dialog');
      await dialog.getByLabel('Resolution').fill('150');
      await dialog.getByLabel('Let me check the words before they are added').check();
      await dialog.getByRole('button', { name: 'Recognize this document' }).click();
      await dialog.getByTestId('ocr-preview').locator('img').waitFor({ timeout: 120_000 });
      await expectDirty(page, false);
      // the box of a word lies on that word: in the picture of the page there is ink inside it
      const word = dialog.getByRole('button', { name: 'Word Northwind', exact: true }).first();
      const [inside, all] = await word.evaluate(async (el) => {
        const img = el.parentElement!.querySelector('img')!;
        await img.decode();
        const c = document.createElement('canvas');
        c.width = img.naturalWidth;
        c.height = img.naturalHeight;
        const ctx = c.getContext('2d')!;
        ctx.drawImage(img, 0, 0);
        const a = img.getBoundingClientRect();
        const b = el.getBoundingClientRect();
        const k = img.naturalWidth / a.width;
        const share = (x: number, y: number, w: number, h: number): number => {
          const d = ctx.getImageData(x, y, w, h).data;
          let n = 0;
          for (let i = 0; i < d.length; i += 4) if (d[i]! < 128) n++;
          return n / (d.length / 4);
        };
        return [share((b.left - a.left) * k, (b.top - a.top) * k, b.width * k, b.height * k), share(0, 0, c.width, c.height)] as const;
      });
      assert.ok(inside > 0.1 && inside > all * 3, `ink in the word's box ${inside}, on the page ${all}`);
      await word.click();
      await dialog.getByLabel('Recognized word').fill('Southwind');
      const before = await dialog.getByRole('button', { name: /^Word / }).count();
      await dialog.getByRole('button', { name: 'Word Wingtip', exact: true }).first().click();
      await dialog.getByRole('button', { name: 'Leave this word out' }).click();
      assert.equal(await dialog.getByRole('button', { name: /^Word / }).count(), before - 1);
      await dialog.getByRole('button', { name: 'Add the text' }).click();
      await dialog.getByTestId('ocr-message').getByText(/Text added to 1 page\./).waitFor();
      await dialog.getByRole('button', { name: 'Close' }).click();
      await expectDirty(page, true);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const got = text(file);
      const count = (w: string): number => got.split(w).length - 1;
      const had = (w: string): number => LINES.join(' ').split(w).length - 1;
      assert.equal(count('Southwind'), 1);
      assert.equal(count('Northwind'), had('Northwind') - 1);
      assert.equal(count('Wingtip'), had('Wingtip') - 1);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});
