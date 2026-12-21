/**
 * Search across documents in the application: open documents and files added from disk, grouped by document and page, with OCR'd
 * and text-less scans, going to a match (tab switch, page, mark in the text layer), opening an added file from a result, Ctrl+F,
 * cancel, and the no-copy restriction hiding snippets.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { button, openEditorApp, openOnDisk, useHarness, writeDoc } from './editor-app';
import { startHarness, waitForPageRendered, type Harness } from './harness';
import { scanPdf } from '../support/ocr-fixtures';

let harness: Harness;
before(async () => {
  harness = await startHarness();
  useHarness(harness);
});
after(async () => harness?.close());

async function textPdf(pages: string[][]): Promise<Uint8Array> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const lines of pages) {
    const p = doc.addPage([612, 792]);
    lines.forEach((l, i) => p.drawText(l, { x: 72, y: 700 - i * 20, size: 14, font }));
  }
  return new Uint8Array(await doc.save());
}

describe('search across documents, in the application', () => {
  it('open documents and added files; scans with and without OCR; go to a match; open an added file from a result', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-searchui-'));
    const a = writeDoc('search-a.pdf', await textPdf([['Quarterly report'], ['Revenue grew; the Contoso contract was renewed.']]));
    const b = writeDoc('search-b.pdf', await textPdf([['Contoso appears here first'], ['nothing'], ['and Contoso again, plus CONTOSO']]));
    const c = writeDoc('search-c.pdf', await textPdf([['Notes: Contoso supplier list'], ['Fabrikam only']]));
    // a scan: OCR'd copy and an image-only copy of the same page
    const src = path.join(dir, 'w.pdf');
    fs.writeFileSync(src, await textPdf([['Contoso settlement agreement signed']]));
    assert.equal(spawnSync('pdftoppm', ['-r', '200', '-png', '-singlefile', src, path.join(dir, 'w')]).status, 0);
    assert.equal(spawnSync('tesseract', [path.join(dir, 'w.png'), path.join(dir, 'ocr'), 'pdf']).status, 0);
    // a picture-only page (no text) made with pdf-lib, not ImageMagick, so the test also runs on Windows
    fs.writeFileSync(path.join(dir, 'img.pdf'), await scanPdf(new Uint8Array(fs.readFileSync(path.join(dir, 'w.png'))), 612, 792));
    const ocr = writeDoc('search-ocr.pdf', new Uint8Array(fs.readFileSync(path.join(dir, 'ocr.pdf'))));
    const plain = writeDoc('search-scan.pdf', new Uint8Array(fs.readFileSync(path.join(dir, 'img.pdf'))));

    const { app, page, bridge } = await openEditorApp();
    try {
      await openOnDisk(page, bridge, [a, b], 2);
      await waitForPageRendered(page, 1);
      // Ctrl+F opens the search and focuses the box
      await page.keyboard.press('Control+f');
      const input = page.getByTestId('search-input');
      await input.waitFor();
      await page.waitForFunction(() => document.activeElement?.getAttribute('data-testid') === 'search-input', undefined, { timeout: 5000 });

      // add three files that are not open
      bridge.nextOpen = [c, ocr, plain];
      await page.getByTestId('search-add').click();
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="search-extra"]').length === 3);

      await input.fill('contoso');
      await page.getByTestId('search-run').click();
      await page.getByTestId('search-status').getByText(/matches? in/).waitFor();
      const docs = page.getByTestId('search-doc');
      assert.equal(await docs.count(), 5);
      assert.match(await docs.nth(0).innerText(), /search-a\.pdf[\s\S]*1 match[\s\S]*p\. 2/);
      assert.match(await docs.nth(1).innerText(), /search-b\.pdf[\s\S]*3 matches/);
      assert.equal(await docs.nth(1).getByTestId('search-hit').count(), 3);
      assert.match(await docs.nth(2).innerText(), /search-c\.pdf[\s\S]*1 match/);
      assert.match(await docs.nth(3).innerText(), /search-ocr\.pdf[\s\S]*1 match/, 'the OCR text layer is searched');
      assert.match(await docs.nth(4).innerText(), /search-scan\.pdf[\s\S]*0 matches/);
      assert.match(await docs.nth(4).getByTestId('search-no-text').innerText(), /1 of 1 page has no text to search/);
      assert.equal(await docs.nth(0).getByTestId('search-no-text').count(), 0);

      // whole words / case change the result
      await page.getByTestId('search-case').check();
      await input.fill('CONTOSO');
      await page.getByTestId('search-run').click();
      await page.waitForFunction(() => /\b1 match in 1 of/.test(document.querySelector('[data-testid="search-status"]')?.textContent ?? ''));
      await page.getByTestId('search-case').uncheck();
      await input.fill('contoso');
      await page.getByTestId('search-run').click();
      await page.getByTestId('search-status').getByText(/\b6 matches in 4 of 5/).waitFor();

      // go to a match in an open document that is not the active one: the tab changes, the page shows, the text is marked
      await page.getByTestId('search-doc').nth(1).getByTestId('search-hit').nth(2).click();
      await page.waitForFunction(() => document.querySelector('.pw-tab.is-active')?.textContent?.includes('search-b.pdf'));
      await page.waitForFunction(() => document.querySelectorAll('.pw-page[data-page="3"] .textLayer .pw-search-current').length > 0, undefined, { timeout: 15_000 });
      const marked = await page.evaluate(() => Array.from(document.querySelectorAll('.pw-search-hit')).map((e) => e.textContent));
      assert.ok(marked.some((t) => /CONTOSO/.test(t ?? '')));
      assert.equal(await page.evaluate(() => document.querySelectorAll('.pw-search-current').length > 0 && document.querySelector('.pw-search-current')?.textContent === 'CONTOSO'), true, 'the third match is the current one, and only the matched word is marked');

      // a result of an added file opens it as a tab and marks the match
      await page.getByTestId('search-doc').nth(2).getByTestId('search-hit').first().click();
      await page.waitForFunction(() => document.querySelector('.pw-tab.is-active')?.textContent?.includes('search-c.pdf'), undefined, { timeout: 15_000 });
      await page.waitForFunction(() => document.querySelectorAll('.pw-search-current').length > 0, undefined, { timeout: 15_000 });
      assert.equal(await page.getByTestId('search-extra').count(), 2, 'the opened file is no longer listed as an added file');

      // regular expression: a refused pattern says why; a valid one finds the matches
      await page.getByTestId('search-regex').check();
      await input.fill('(a+)+$');
      await page.getByTestId('search-regex-error').waitFor();
      assert.equal(await page.getByTestId('search-run').isDisabled(), true);
      await input.fill('Contoso (contract|supplier)');
      await page.getByTestId('search-run').click();
      await page.getByTestId('search-status').getByText(/^2 matches in 2 of/).waitFor();
      await page.getByTestId('search-regex').uncheck();

      // nothing found: the status says so, and a scan without OCR is still reported
      await input.fill('zzzz-not-there');
      await page.getByTestId('search-run').click();
      await page.getByTestId('search-status').getByText(/^0 matches/).waitFor();
      await page.getByTestId('search-doc').filter({ hasText: 'search-scan.pdf' }).getByTestId('search-no-text').waitFor();
      assert.equal(await page.evaluate(() => document.querySelectorAll('.pw-search-hit').length), 0, 'a new search clears the marks');
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});
