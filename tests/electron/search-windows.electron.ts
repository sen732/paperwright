/**
 * Real Electron on Windows: search across documents. Two documents are open as tabs; four files are added from disk through the
 * REAL Windows "Choose PDFs" dialog (several chosen at once): a text file, a scan recognized by the installed Tesseract, a scan with
 * no text, and a file that needs a password. Ctrl+F, grouping, case, regular expressions, going to a match in another tab, and the
 * position of the marked match on the page compared with poppler's word box for the same word.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { engineStatus } from '../../src/main/ocr/tesseract';
import { bbox, rasterize, scanPdf } from '../support/ocr-fixtures';
import { answerDialog, capture, closeApp, launch, openFile, pageSel, qpdf, realOpenDialog, suite, type Running } from './windows-support';

async function textPdf(pages: string[][]): Promise<Uint8Array> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const lines of pages) {
    const p = doc.addPage([612, 792]);
    lines.forEach((l, i) => p.drawText(l, { x: 72, y: 700 - i * 20, size: 14, font }));
  }
  return new Uint8Array(await doc.save());
}

describe('real Electron on Windows: search across documents', suite, () => {
  let dir = '';
  let run: Running | undefined;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw search É '));
  });
  after(async () => {
    await closeApp(run);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('open tabs and files added through the Windows dialog; OCR text, text-less and locked files; the mark covers the matched word', async (t) => {
    if (!(await engineStatus()).available) return t.skip('Tesseract is not installed');
    if (!qpdf) return t.skip('qpdf is not installed');
    const w = (name: string, bytes: Uint8Array): string => {
      const f = path.join(dir, name);
      fs.writeFileSync(f, bytes);
      return f;
    };
    const a = w('Bericht A.pdf', await textPdf([['Quarterly report'], ['Revenue grew; the Contoso contract was renewed.']]));
    const b = w('Bericht B.pdf', await textPdf([['Contoso appears here first'], ['nothing'], ['and Contoso again, plus CONTOSO']]));
    const c = w('Lieferanten.pdf', await textPdf([['Notes: Contoso supplier list'], ['Fabrikam only']]));
    const src = w('w.pdf', await textPdf([['Contoso settlement agreement signed']]));
    const png = rasterize(src, 200, path.join(dir, 'w'));
    assert.equal(spawnSync('tesseract', [png, path.join(dir, 'ocr'), 'pdf']).status, 0, 'tesseract made a searchable scan');
    const ocr = path.join(dir, 'Scan erkannt.pdf');
    fs.renameSync(path.join(dir, 'ocr.pdf'), ocr);
    const plain = w('Scan ohne Text.pdf', await scanPdf(new Uint8Array(fs.readFileSync(png)), 612, 792));
    const locked = path.join(dir, 'Gesperrt.pdf');
    assert.equal(spawnSync(qpdf, ['--encrypt', 'user-pw', 'owner-pw', '256', '--', c, locked]).status, 0);
    fs.rmSync(src);

    run = await launch(1);
    const pid = run.app.process().pid as number;
    await capture(run, 'search', async () => {
      const r = run as Running;
      await openFile(r, a, 1);
      await openFile(r, b, 1);
      await realOpenDialog(r);
      await r.window.keyboard.press('Control+f');
      const input = r.window.getByTestId('search-input');
      await input.waitFor();
      assert.equal(await input.evaluate((el) => el === document.activeElement), true, 'Ctrl+F puts the cursor in the search box');

      // the dialog's name box holds at most 260 characters: go to the folder first, then choose the four files by name
      const going = answerDialog(pid, 'Choose PDFs', { fileName: dir, timeoutMs: 60_000 });
      await r.window.getByTestId('search-add').click();
      assert.equal((await going).code, 0, 'the folder was typed into the Windows dialog');
      await r.window.waitForTimeout(1000);
      const added = await answerDialog(pid, 'Choose PDFs', { fileName: [c, ocr, plain, locked].map((f) => `"${path.basename(f)}"`).join(' '), timeoutMs: 30_000 });
      assert.equal(added.code, 0, `the Windows dialog was answered: ${JSON.stringify(added)}`);
      await r.window.waitForFunction(() => document.querySelectorAll('[data-testid="search-extra"]').length >= 3, undefined, { timeout: 30_000 });
      const extras = await r.window.getByTestId('search-extra').allInnerTexts();

      await input.fill('contoso');
      await r.window.getByTestId('search-run').click();
      await r.window.getByTestId('search-status').getByText(/matches? in/).waitFor({ timeout: 60_000 });
      const docs = r.window.getByTestId('search-doc');
      const byName = async (name: string): Promise<string> => docs.filter({ hasText: name }).first().innerText();
      assert.match(await byName('Bericht A.pdf'), /1 match[\s\S]*p\. 2/);
      assert.match(await byName('Bericht B.pdf'), /3 matches/);
      assert.match(await byName('Lieferanten.pdf'), /1 match/);
      assert.match(await byName('Scan erkannt.pdf'), /1 match/, 'the OCR text layer is searched');
      assert.match(await byName('Scan ohne Text.pdf'), /0 matches[\s\S]*1 of 1 page has no text to search/);
      // the locked file: it either could not be added or is reported as not searched; it never shows matches
      // the file that needs a password is listed but not searched, says why, and shows no matches
      assert.ok(extras.some((e) => e.includes('Gesperrt.pdf')), JSON.stringify(extras));
      assert.match(await byName('Gesperrt.pdf'), /0 matches[\s\S]*Not searched: This file is encrypted\. Open it/);
      await r.window.getByTestId('search-status').getByText(/\b6 matches in 4 of/).waitFor();

      await r.window.getByTestId('search-case').check();
      await input.fill('CONTOSO');
      await r.window.getByTestId('search-run').click();
      await r.window.waitForFunction(() => /\b1 match in 1 of/.test(document.querySelector('[data-testid="search-status"]')?.textContent ?? ''));
      await r.window.getByTestId('search-case').uncheck();

      await input.fill('contoso');
      await r.window.getByTestId('search-run').click();
      await r.window.getByTestId('search-status').getByText(/\b6 matches in 4 of/).waitFor();

      // going to the first match of Bericht A (the other tab, page 2): the mark sits on the word where poppler puts it
      await docs.filter({ hasText: 'Bericht A.pdf' }).getByTestId('search-hit').first().click();
      await r.window.waitForFunction(() => document.querySelector('.pw-tab.is-active')?.textContent?.includes('Bericht A.pdf'), undefined, { timeout: 15_000 });
      await r.window.waitForFunction((sel) => document.querySelectorAll(`${sel} .textLayer .pw-search-current`).length > 0, pageSel(2), { timeout: 15_000 });
      const mark = await r.window.evaluate((sel) => {
        const page = document.querySelector(sel) as HTMLElement;
        const p = page.getBoundingClientRect();
        const m = page.querySelector('.pw-search-current') as HTMLElement;
        const b = m.getBoundingClientRect();
        return { x0: b.left - p.left, y0: b.top - p.top, x1: b.right - p.left, y1: b.bottom - p.top, width: p.width, visible: b.top >= 0 && b.bottom <= window.innerHeight };
      }, pageSel(2));
      const k = mark.width / 612;
      const word = bbox(a).filter((x) => /Contoso/.test(x.text))[0]!;
      const got = { x0: mark.x0 / k, y0: mark.y0 / k, x1: mark.x1 / k, y1: mark.y1 / k };
      assert.ok(mark.visible, 'the marked match is on screen');
      assert.ok(Math.abs(got.x0 - word.x0) < 3 && Math.abs(got.x1 - word.x1) < 3, `mark ${JSON.stringify(got)} vs poppler word ${JSON.stringify(word)}`);
      assert.ok(got.y0 < word.y1 && got.y1 > word.y0, `mark overlaps the word's line: ${JSON.stringify(got)} vs ${JSON.stringify(word)}`);

      // regular expressions: a pattern that can run away is refused; a good one works
      await r.window.getByTestId('search-regex').check();
      await input.fill('(a+)+$');
      await r.window.getByTestId('search-regex-error').waitFor();
      assert.equal(await r.window.getByTestId('search-run').isDisabled(), true);
      await input.fill('Contoso (contract|supplier)');
      await r.window.getByTestId('search-run').click();
      await r.window.getByTestId('search-status').getByText(/^2 matches in 2 of/).waitFor();
    });
  });
});
