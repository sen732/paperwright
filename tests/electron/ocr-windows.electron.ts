/**
 * Real Electron on Windows: recognizing scanned pages with the Tesseract installed on this PC (found by the main process itself,
 * no test bridge). A scanned page and a sideways scan get invisible text as one undoable edit; Stop ends a run with nothing added;
 * Ctrl+F finds recognized words; the file saved over the original is read by pdftotext (words where the scan shows them),
 * pypdf and qpdf; the page still looks the same; a restarted app finds the words again.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';
import { engineStatus } from '../../src/main/ocr/tesseract';
import { LINES, bbox, rasterize, text, textPage } from '../support/ocr-fixtures';
import { runPython } from '../support/page-render';
import { button, capture, closeApp, launch, openFile, qpdfCheck, sha, suite, waitDirty, type Running } from './windows-support';

async function recognizeDialog(r: Running) {
  if ((await r.window.getByTestId('comment-bar').count()) === 0) await button(r.window, 'Comment').click();
  await button(r.window, 'Recognize text…').click();
  const dialog = r.window.getByTestId('ocr-dialog');
  await dialog.getByLabel('Language eng').waitFor({ timeout: 30_000 });
  return dialog;
}

async function searchCount(r: Running, word: string, matches: RegExp): Promise<void> {
  await r.window.keyboard.press('Control+f');
  await r.window.getByTestId('search-input').fill(word);
  for (let attempt = 0; ; attempt++) {
    await r.window.getByTestId('search-run').click();
    const ok = await r.window.getByTestId('search-status').getByText(matches).waitFor({ timeout: 15_000 }).then(() => true, () => false);
    if (ok) return;
    assert.ok(attempt < 3, `search status: ${await r.window.getByTestId('search-status').innerText()}`);
  }
}

describe('real Electron on Windows: OCR with the installed Tesseract', suite, () => {
  let dir = '';
  let run: Running | undefined;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw ocr Ä '));
  });
  after(async () => {
    await closeApp(run);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('recognizes a scan and a sideways scan, Stop adds nothing, undo/redo, search, save over the file, restart', async (t) => {
    const status = await engineStatus();
    if (!status.available) return t.skip(`Tesseract is not installed: ${status.message}`);
    const src = path.join(dir, 'src.pdf');
    fs.writeFileSync(src, await textPage());
    const png = new Uint8Array(fs.readFileSync(rasterize(src, 150, path.join(dir, 'scan'))));
    const sideways = new Uint8Array(await sharp(Buffer.from(png)).rotate(90).png().toBuffer());
    const doc = await PDFDocument.create({ updateMetadata: false });
    doc.addPage([612, 792]).drawImage(await doc.embedPng(png), { x: 0, y: 0, width: 612, height: 792 });
    doc.addPage([792, 612]).drawImage(await doc.embedPng(sideways), { x: 0, y: 0, width: 792, height: 612 });
    const file = path.join(dir, 'Scan Prüfung.pdf');
    fs.writeFileSync(file, await doc.save());
    assert.equal(text(file), '', 'the scan has no text before');
    const before = sha(file);
    const lookBefore = fs.readFileSync(rasterize(file, 72, path.join(dir, 'before')));

    run = await launch(1);
    await capture(run, 'ocr', async () => {
      const r = run as Running;
      await openFile(r, file, 1);
      let dialog = await recognizeDialog(r);
      const languages = await dialog.getByLabel(/^Language /).count();
      assert.ok(languages >= 1, 'the installed languages are listed');
      assert.equal(await dialog.getByLabel('Language eng').isChecked(), true);
      await dialog.getByLabel('Resolution').fill('300');

      // Stop: the run ends and nothing is added (the engine process is stopped by the main process)
      await dialog.getByRole('button', { name: 'Recognize this document' }).click();
      await dialog.getByRole('button', { name: 'Stop' }).click();
      await r.window.waitForTimeout(1500);
      assert.equal(await r.window.locator('[data-testid="dirty-indicator"]').count(), 0, 'a stopped run adds nothing');
      if (!(await dialog.isVisible())) dialog = await recognizeDialog(r);

      await dialog.getByLabel('Resolution').fill('150');
      await dialog.getByRole('button', { name: 'Recognize this document' }).click();
      await dialog.getByTestId('ocr-message').getByText(/Text added to 2 pages/).waitFor({ timeout: 180_000 });
      assert.match((await dialog.getByTestId('ocr-report').allInnerTexts())[0] ?? '', /Page 1: Text added[\s\S]*Page 2: Text added/);
      await dialog.getByRole('button', { name: 'Close' }).click();
      await waitDirty(r.window, true);
      await button(r.window, 'Undo').click();
      await waitDirty(r.window, false);
      await button(r.window, 'Redo').click();
      await waitDirty(r.window, true);
      await searchCount(r, 'Northwind', /2 matches? in/);
      await r.window.keyboard.press('Escape');
      await button(r.window, 'Save').click();
      await waitDirty(r.window, false);
    });
    assert.equal(await closeApp(run), 'closed');
    run = undefined;

    assert.notEqual(sha(file), before);
    qpdfCheck(file);
    const got = text(file);
    for (const line of LINES) assert.ok(got.includes(line), `saved file has "${line}": ${got}`);
    const py = runPython('import pypdf,sys\nr=pypdf.PdfReader(sys.argv[1])\nprint(len(r.pages), "Northwind" in r.pages[0].extract_text(), "Wingtip" in r.pages[1].extract_text())', file);
    assert.equal(py.stdout.trim(), '2 True True', py.stderr);
    // words sit where the scan shows them: the first word of line one is near the top left of page 1, as in the text page it came from
    const want = bbox(src).find((w) => w.text === 'Northwind');
    const have = bbox(file).find((w) => w.text === 'Northwind');
    assert.ok(want && have, 'the word is found in both');
    assert.ok(Math.abs(want.x0 - have.x0) < 6 && Math.abs(want.y0 - have.y0) < 6, `word box ${JSON.stringify(have)} vs ${JSON.stringify(want)}`);
    // the page looks the same (the text is invisible)
    const lookAfter = fs.readFileSync(rasterize(file, 72, path.join(dir, 'after')));
    const [a, b] = await Promise.all([sharp(lookBefore).raw().toBuffer(), sharp(lookAfter).raw().toBuffer()]);
    assert.ok(a.equals(b), 'page 1 draws pixel-identical after recognition');

    run = await launch(1);
    await capture(run, 'ocr-reopen', async () => {
      const r = run as Running;
      await openFile(r, file, 1);
      await searchCount(r, 'Wingtip', /2 matches? in/);
    });
  });

  it('recognizes German and French with umlauts, ß and accents, finds them, and saves them as real characters', async (t) => {
    const status = await engineStatus();
    if (!status.available) return t.skip(`Tesseract is not installed: ${status.message}`);
    // not skipped: this PC has the German and French data (tessdata_fast 4.1.0, see THIRD-PARTY.md); a missing language is a failure
    assert.ok(status.languages.includes('deu') && status.languages.includes('fra'), `installed languages: ${status.languages.join(', ')}`);
    await closeApp(run);
    run = undefined;
    const lines = ['Die Müllerin überquert große Straßen', 'Öl, Äpfel und Übermaß', 'Où est le café de l’été près de là ?', 'Noël à Besançon, déjà vu'];
    const src = path.join(dir, 'langs-src.pdf');
    fs.writeFileSync(src, await textPage(lines, 18));
    const png = new Uint8Array(fs.readFileSync(rasterize(src, 200, path.join(dir, 'langs'))));
    const doc = await PDFDocument.create({ updateMetadata: false });
    doc.addPage([612, 792]).drawImage(await doc.embedPng(png), { x: 0, y: 0, width: 612, height: 792 });
    const file = path.join(dir, 'Prüfung français.pdf');
    fs.writeFileSync(file, await doc.save());
    assert.equal(text(file), '');

    run = await launch(1.5);
    await capture(run, 'ocr-languages', async () => {
      const r = run as Running;
      await openFile(r, file, 1);
      const dialog = await recognizeDialog(r);
      for (const l of ['deu', 'fra']) await dialog.getByLabel(`Language ${l}`).check();
      await dialog.getByLabel('Language eng').uncheck();
      await dialog.getByLabel('Resolution').fill('200');
      await dialog.getByRole('button', { name: 'Recognize this document' }).click();
      await dialog.getByTestId('ocr-message').getByText(/Text added to 1 page/).waitFor({ timeout: 180_000 });
      await dialog.getByRole('button', { name: 'Close' }).click();
      await waitDirty(r.window, true);
      await searchCount(r, 'Müllerin', /1 match in/);
      await searchCount(r, 'Besançon', /1 match in/);
      await r.window.keyboard.press('Escape');
      await button(r.window, 'Save').click();
      await waitDirty(r.window, false);
    });
    assert.equal(await closeApp(run), 'closed');
    run = undefined;
    qpdfCheck(file);
    const got = text(file);
    for (const w of ['Müllerin', 'überquert', 'große', 'Straßen', 'Öl', 'Äpfel', 'Übermaß', 'Où', 'café', 'l’été', 'près', 'là', 'Noël', 'Besançon', 'déjà']) {
      assert.ok(got.includes(w), `${w} in the saved text: ${got}`);
    }
    const py = runPython('import pypdf,sys\nt=pypdf.PdfReader(sys.argv[1]).pages[0].extract_text()\nprint(all(w in t for w in ["Müllerin","Straßen","café","Besançon"]))', file);
    assert.equal(py.stdout.trim(), 'True', py.stdout + py.stderr);
  });
});
