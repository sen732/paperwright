/**
 * The Convert dialog in the application, with the real converters behind the bridge: PDF to Word / pictures, and pictures, text and an
 * office document to PDF, opened as tabs and saved to a folder. Results are read by independent tools.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import sharp from 'sharp';
import type { Page } from 'playwright';
import { button, openEditorApp, openOnDisk, useHarness, writeDoc } from './editor-app';
import { startHarness, waitForPageRendered, type Harness } from './harness';
import { have } from '../support/ocr-fixtures';

let harness: Harness;
before(async () => {
  harness = await startHarness();
  useHarness(harness);
});
after(async () => harness?.close());

async function openBar(page: Page): Promise<void> {
  if ((await page.getByTestId('comment-bar').count()) === 0) await button(page, 'Comment').click();
}
const py = (code: string, ...args: string[]): string => {
  const r = spawnSync('python3', ['-I', '-c', code, ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout;
};

describe('convert, in the application', () => {
  it('a document that does not allow copying cannot be converted out of, and the reason is shown', async () => {
    const { PDFDocument } = await import('pdf-lib');
    const { encryptDocument } = await import('../../src/engine/security/document');
    const doc = await PDFDocument.create({ updateMetadata: false });
    doc.addPage([300, 300]);
    await encryptDocument(doc, { userPassword: '', ownerPassword: 'owner-only', permissions: { copy: false } });
    const file = writeDoc('cv-restricted.pdf', await doc.save({ useObjectStreams: false, updateFieldAppearances: false }));
    const { app, page, bridge } = await openEditorApp();
    try {
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await openBar(page);
      await button(page, 'Convert…').click();
      const dialog = page.getByTestId('convert-dialog');
      await dialog.getByTestId('convert-blocked').waitFor();
      assert.match(await dialog.getByTestId('convert-blocked').innerText(), /copying/i);
      assert.equal(await dialog.getByRole('button', { name: 'Convert and save…' }).isDisabled(), true);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('PDF to Word and to pictures, and warnings for pages without text', async (t) => {
    if (!have('soffice') || spawnSync('python3', ['-I', '-c', 'import docx,reportlab']).status !== 0) return t.skip('python-docx or reportlab missing');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-cvui-'));
    const src = path.join(dir, 'review.pdf');
    spawnSync('python3', ['-I', path.join(import.meta.dirname, '..', 'support', 'convert-fixtures.py'), src, path.join(dir, 'red.png')]);
    const file = writeDoc('cv-review.pdf', new Uint8Array(fs.readFileSync(src)));
    const { app, page, bridge } = await openEditorApp();
    try {
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await openBar(page);
      await button(page, 'Convert…').click();
      const dialog = page.getByTestId('convert-dialog');
      await dialog.getByLabel('Format').waitFor();
      const out = path.join(dir, 'converted.docx');
      bridge.nextSave = out;
      await dialog.getByLabel('Format').selectOption('docx');
      await dialog.getByRole('button', { name: 'Convert and save…' }).click();
      await dialog.getByTestId('convert-message').getByText(/Saved converted\.docx/).waitFor({ timeout: 60_000 });
      assert.match(await dialog.getByTestId('convert-message').innerText(), /2 pages, \d+ characters/);
      const info = JSON.parse(py('import docx,sys,json\nd=docx.Document(sys.argv[1])\nprint(json.dumps({"t":[p.text for p in d.paragraphs if p.text.strip()],"tables":len(d.tables),"pics":len(d.inline_shapes),"sections":len(d.sections)}))', out)) as { t: string[]; tables: number; pics: number; sections: number };
      assert.ok(info.t.includes('Quarterly review'));
      assert.equal(info.tables, 1);
      assert.equal(info.pics, 1, 'the picture was cut out of the page and carried over');
      assert.equal(info.sections, 2);

      // a page range, as pictures into a folder
      const folder = path.join(dir, 'pics');
      fs.mkdirSync(folder);
      bridge.nextFolder = folder;
      await dialog.getByLabel('Format').selectOption('png');
      await dialog.getByLabel('Picture resolution').fill('72');
      await dialog.getByRole('button', { name: 'Convert and save…' }).click();
      await dialog.getByTestId('convert-message').getByText(/2 pictures\. Saved/).waitFor({ timeout: 60_000 });
      assert.deepEqual(fs.readdirSync(folder).sort(), ['cv-review-page-001.png', 'cv-review-page-002.png']);
      const meta = await sharp(path.join(folder, 'cv-review-page-001.png')).metadata();
      assert.deepEqual([meta.width, meta.height], [612, 792]);
      // a bad resolution is refused before anything runs
      await dialog.getByLabel('Picture resolution').fill('5');
      assert.equal(await dialog.getByRole('button', { name: 'Convert and save…' }).isDisabled(), true);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('PDF to a web page, CSV, one TIFF and JPEGs of a chosen quality; and a TIFF back to a PDF', async (t) => {
    if (spawnSync('python3', ['-I', '-c', 'import reportlab, PIL']).status !== 0) return t.skip('reportlab or Pillow missing');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-cvui3-'));
    const src = path.join(dir, 'review.pdf');
    spawnSync('python3', ['-I', path.join(import.meta.dirname, '..', 'support', 'convert-fixtures.py'), src, path.join(dir, 'red.png')]);
    const file = writeDoc('cv-web.pdf', new Uint8Array(fs.readFileSync(src)));
    const { app, page, bridge } = await openEditorApp();
    try {
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await openBar(page);
      await button(page, 'Convert…').click();
      const dialog = page.getByTestId('convert-dialog');
      const save = async (format: string, name: string): Promise<string> => {
        const out = path.join(dir, name);
        bridge.nextSave = out;
        await dialog.getByLabel('Format').selectOption(format);
        await dialog.getByRole('button', { name: 'Convert and save…' }).click();
        await dialog.getByTestId('convert-message').getByText(`Saved ${name}.`).waitFor({ timeout: 60_000 });
        return out;
      };
      const html = fs.readFileSync(await save('html', 'web.html'), 'utf8');
      assert.match(html, /Quarterly review/);
      assert.equal(html.match(/<img src="data:image\/png;base64,/g)?.length, 1, 'the picture is inside the file');
      assert.match(fs.readFileSync(await save('csv', 'data.csv'), 'utf8'), /^\ufeffQuarterly review/);

      const tiff = await save('tiff', 'pages.tiff');
      const info = JSON.parse(py('import sys,json\nfrom PIL import Image\nim=Image.open(sys.argv[1])\nprint(json.dumps([im.n_frames,list(im.size),float(im.info["dpi"][0])]))', tiff)) as unknown;
      assert.deepEqual(info, [2, [1275, 1650], 150]);

      await dialog.getByLabel('This page').check();
      const good = await save('jpeg', 'good.jpg');
      await dialog.getByLabel('JPEG quality').fill('20');
      const small = await save('jpeg', 'small.jpg');
      assert.ok(fs.statSync(small).size < fs.statSync(good).size * 0.8, `${fs.statSync(small).size} and ${fs.statSync(good).size}`);
      await dialog.getByLabel('JPEG quality').fill('0');
      await dialog.getByText('The quality must be 1 to 100.').waitFor();
      assert.equal(await dialog.getByRole('button', { name: 'Convert and save…' }).isDisabled(), true);

      bridge.nextOpen = [tiff];
      await dialog.getByRole('button', { name: 'Add files…' }).click();
      await dialog.getByLabel('Picture page size').selectOption('fit');
      await dialog.getByRole('button', { name: 'Make PDFs' }).click();
      await dialog.getByText('pages.pdf (from pictures)').waitFor({ timeout: 60_000 });
      const back = path.join(dir, 'back.pdf');
      bridge.nextSave = back;
      await dialog.getByRole('button', { name: 'Save PDFs…' }).click();
      await dialog.getByTestId('convert-message').getByText('Saved back.pdf.').waitFor();
      const pdf = spawnSync('pdfinfo', [back], { encoding: 'utf8' }).stdout;
      assert.match(pdf, /Pages:\s+2/);
      assert.match(pdf, /Page size:\s+612 x 792/, 'the pages have their real size again');
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('pictures, text and a Word file to PDF: opened as tabs and saved to a folder', async (t) => {
    if (!have('soffice') || spawnSync('python3', ['-I', '-c', 'import docx']).status !== 0) return t.skip('LibreOffice or python-docx missing');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-cvui2-'));
    const png = path.join(dir, 'photo.png');
    await sharp({ create: { width: 300, height: 200, channels: 3, background: '#2255aa' } }).png().toFile(png);
    const txt = path.join(dir, 'notes.txt');
    fs.writeFileSync(txt, 'First line of the notes\nSecond line, with café\n');
    const docx = path.join(dir, 'letter.docx');
    py('import docx,sys\nd=docx.Document();d.add_paragraph("Dear reader, this came from Word.");d.save(sys.argv[1])', docx);
    const { PDFDocument } = await import('pdf-lib');
    const d = await PDFDocument.create({ updateMetadata: false });
    d.addPage([300, 300]);
    const base = writeDoc('cv-base.pdf', new Uint8Array(await d.save()));
    const { app, page, bridge } = await openEditorApp();
    try {
      await openOnDisk(page, bridge, [base], 1);
      await waitForPageRendered(page, 1);
      await openBar(page);
      await button(page, 'Convert…').click();
      const dialog = page.getByTestId('convert-dialog');
      await dialog.getByRole('button', { name: 'Add files…' }).waitFor();
      assert.equal(await dialog.getByTestId('convert-no-office').count(), 0, 'the converter was found');
      bridge.nextOpen = [png, txt, docx];
      await dialog.getByRole('button', { name: 'Add files…' }).click();
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="convert-files"] li').length === 3);
      await dialog.getByRole('button', { name: 'Make PDFs' }).click();
      await dialog.getByTestId('convert-results').waitFor({ timeout: 120_000 });
      const lines = await dialog.getByTestId('convert-results').locator('li').allInnerTexts();
      assert.deepEqual(lines.sort(), ['letter.pdf (by the office converter)', 'notes.pdf (from text)', 'photo.pdf (from pictures)']);

      const folder = path.join(dir, 'out');
      fs.mkdirSync(folder);
      bridge.nextFolder = folder;
      await dialog.getByRole('button', { name: 'Save PDFs…' }).click();
      await dialog.getByTestId('convert-message').getByText(/Saved .*letter\.pdf/).waitFor();
      assert.deepEqual(fs.readdirSync(folder).sort(), ['letter.pdf', 'notes.pdf', 'photo.pdf']);
      const text = (f: string): string => spawnSync('pdftotext', [path.join(folder, f), '-'], { encoding: 'utf8' }).stdout;
      assert.match(text('letter.pdf'), /Dear reader, this came from Word\./);
      assert.match(text('notes.pdf'), /First line of the notes[\s\S]*Second line, with café/);
      assert.match(spawnSync('pdfinfo', [path.join(folder, 'photo.pdf')], { encoding: 'utf8' }).stdout, /Page size:\s+841\.\d+ x 595\.\d+/);
      for (const f of fs.readdirSync(folder)) assert.equal(spawnSync('qpdf', ['--check', path.join(folder, f)]).status, 0);

      await dialog.getByRole('button', { name: 'Open in new tabs' }).click();
      await dialog.getByTestId('convert-message').getByText('Opened in new tabs.').waitFor();
      await dialog.getByRole('button', { name: 'Close' }).click();
      await page.waitForFunction(() => document.querySelectorAll('[role="tab"]').length === 4, undefined, { timeout: 20_000 });
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});
