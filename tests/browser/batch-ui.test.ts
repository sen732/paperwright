/**
 * Batch workflows in the application: files are picked, ordered and processed with Bates numbering that continues from file to
 * file; a damaged file fails alone; the results are saved to a folder without touching existing files, and an independent reader
 * (pdftotext) finds the exact number series. Cancel and the Bates settings checks are exercised too.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import type { Page } from 'playwright';
import { button, openEditorApp, openOnDisk, useHarness, writeDoc } from './editor-app';
import { startHarness, waitForPageRendered, type Harness } from './harness';

let harness: Harness;
before(async () => {
  harness = await startHarness();
  useHarness(harness);
});
after(async () => harness?.close());

async function make(label: string, pages: number): Promise<Uint8Array> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < pages; i++) doc.addPage([612, 792]).drawText(`${label} page ${i + 1}`, { x: 72, y: 700, size: 14, font });
  return new Uint8Array(await doc.save());
}

async function openBar(page: Page): Promise<void> {
  if ((await page.getByTestId('comment-bar').count()) === 0) await button(page, 'Comment').click();
}

const texts = (file: string): string[] => {
  const pages = Number(/Pages:\s+(\d+)/.exec(spawnSync('pdfinfo', [file], { encoding: 'utf8' }).stdout)?.[1]);
  return Array.from({ length: pages }, (_, i) => spawnSync('pdftotext', ['-f', String(i + 1), '-l', String(i + 1), '-layout', file, '-'], { encoding: 'utf8' }).stdout);
};

describe('batch, in the application', () => {
  it('Bates numbering across several files with a damaged one, saved to a folder; originals untouched', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-batchui-'));
    const a = writeDoc('batch-a.pdf', await make('Alpha', 2));
    const b = writeDoc('batch-b.pdf', await make('Beta', 3));
    const bad = writeDoc('batch-bad.pdf', new Uint8Array(Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n')));
    const c = writeDoc('batch-c.pdf', await make('Gamma', 1));
    const before = [a, b, c].map((f) => fs.readFileSync(f));
    const { app, page, bridge } = await openEditorApp();
    try {
      await openOnDisk(page, bridge, [a], 1);
      await waitForPageRendered(page, 1);
      await openBar(page);
      await button(page, 'Batch…').click();
      const dialog = page.getByTestId('batch-dialog');
      await dialog.getByTestId('batch-empty').waitFor();
      assert.equal(await dialog.getByTestId('batch-run').isDisabled(), true);

      bridge.nextOpen = [a, b, bad, c];
      await dialog.getByTestId('batch-add').click();
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="batch-file"]').length === 4);

      // settings are checked before anything runs
      await dialog.getByTestId('batch-digits').fill('0');
      await dialog.getByTestId('batch-problem').waitFor();
      assert.equal(await dialog.getByTestId('batch-run').isDisabled(), true);
      await dialog.getByTestId('batch-digits').fill('5');
      await dialog.getByTestId('batch-prefix').fill('CASE-');
      await dialog.getByTestId('batch-suffix').fill('-X');
      await dialog.getByTestId('batch-start').fill('100');

      await dialog.getByTestId('batch-run').click();
      await dialog.getByTestId('batch-summary').waitFor();
      assert.match(await dialog.getByTestId('batch-summary').innerText(), /3 of 4 files done, 1 failed/);
      const outcomes = await dialog.getByTestId('batch-outcome').allInnerTexts();
      assert.match(outcomes[0] ?? '', /CASE-00100-X to CASE-00101-X/);
      assert.match(outcomes[1] ?? '', /CASE-00102-X to CASE-00104-X/);
      assert.match(outcomes[2] ?? '', /^Failed/);
      assert.match(outcomes[3] ?? '', /CASE-00105-X to CASE-00105-X/);

      const folder = path.join(dir, 'out');
      fs.mkdirSync(folder);
      fs.writeFileSync(path.join(folder, 'batch-a_bates.pdf'), 'existing file');
      bridge.nextFolder = folder;
      await dialog.getByTestId('batch-save').click();
      await dialog.getByTestId('batch-notes').getByText(/Saved 4 files/).waitFor();
      assert.equal(fs.readFileSync(path.join(folder, 'batch-a_bates.pdf'), 'utf8'), 'existing file');
      const got = fs.readdirSync(folder).sort();
      assert.deepEqual(got, ['batch-a_bates (2).pdf', 'batch-a_bates.pdf', 'batch-b_bates.pdf', 'batch-c_bates.pdf', 'bates-index.csv']);
      const series = [
        ...texts(path.join(folder, 'batch-a_bates (2).pdf')),
        ...texts(path.join(folder, 'batch-b_bates.pdf')),
        ...texts(path.join(folder, 'batch-c_bates.pdf')),
      ].map((t) => /CASE-\d{5}-X/.exec(t)?.[0]);
      assert.deepEqual(series, ['CASE-00100-X', 'CASE-00101-X', 'CASE-00102-X', 'CASE-00103-X', 'CASE-00104-X', 'CASE-00105-X']);
      const csv = fs.readFileSync(path.join(folder, 'bates-index.csv'), 'utf8');
      assert.match(csv, /batch-b\.pdf,batch-b_bates\.pdf,3,3,CASE-00102-X,CASE-00104-X,yes/);
      // the index names the file really saved, not the existing one that took its name (Windows acceptance regression)
      assert.match(csv, /\r\nbatch-a\.pdf,batch-a_bates \(2\)\.pdf,2,2,CASE-00100-X,CASE-00101-X,yes\r\n/);
      await dialog.getByTestId('batch-notes').getByText(/batch-a_bates\.pdf was already in that folder, so this result was saved as batch-a_bates \(2\)\.pdf/).waitFor();
      assert.equal(spawnSync('qpdf', ['--check', path.join(folder, 'batch-b_bates.pdf')]).status, 0);
      [a, b, c].forEach((f, i) => assert.equal(Buffer.compare(fs.readFileSync(f), before[i] as Buffer), 0, 'originals are untouched'));
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('another workflow (rotate) and Cancel', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-batchui2-'));
    const files = [] as string[];
    for (let i = 0; i < 6; i++) files.push(writeDoc(`batch-r${i}.pdf`, await make(`R${i}`, 30)));
    const { app, page, bridge } = await openEditorApp();
    try {
      await openOnDisk(page, bridge, [files[0] as string], 1);
      await waitForPageRendered(page, 1);
      await openBar(page);
      await button(page, 'Batch…').click();
      const dialog = page.getByTestId('batch-dialog');
      bridge.nextOpen = files;
      await dialog.getByTestId('batch-add').click();
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="batch-file"]').length === 6);
      await dialog.getByTestId('batch-workflow').selectOption('rotate-right');
      await dialog.getByTestId('batch-run').click();
      await dialog.getByTestId('batch-summary').waitFor();
      assert.match(await dialog.getByTestId('batch-summary').innerText(), /6 of 6 files done/);
      const folder = path.join(dir, 'out');
      fs.mkdirSync(folder);
      bridge.nextFolder = folder;
      await dialog.getByTestId('batch-save').click();
      await dialog.getByTestId('batch-notes').getByText(/Saved 6 files/).waitFor();
      const doc = await PDFDocument.load(fs.readFileSync(path.join(folder, 'batch-r3_rotated.pdf')));
      assert.equal(doc.getPage(0).getRotation().angle, 90);
      assert.equal(doc.getPage(29).getRotation().angle, 90);

      // cancel: start again and cancel straight away; no file is reported done after the cancel and nothing is half-finished
      // Run and Cancel are pressed from inside the page, Cancel as soon as it appears: Playwright's own checks before a click take
      // longer than this batch needs on a fast Windows PC, so its Cancel button was already gone again (Windows acceptance).
      const cancelled = await page.evaluate(async () => {
        const q = (id: string) => document.querySelector<HTMLButtonElement>(`[data-testid="batch-dialog"] [data-testid="${id}"]`);
        q('batch-run')?.click();
        for (let i = 0; i < 400; i++) {
          const c = q('batch-cancel');
          if (c) {
            c.click();
            return true;
          }
          await new Promise((r) => setTimeout(r, 5));
        }
        return false;
      });
      assert.ok(cancelled, 'the Cancel button appeared while the batch ran');
      await dialog.getByTestId('batch-summary').waitFor();
      const text = await dialog.getByTestId('batch-summary').innerText();
      assert.match(text, /cancelled/);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('runs a queue of two jobs: redaction, and a saved workflow of several steps; the results go to one folder', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-batchq-'));
    const a = writeDoc('queue-a.pdf', await make('Alpha', 2));
    const b = writeDoc('queue-b.pdf', await make('Beta', 1));
    const { app, page, bridge } = await openEditorApp();
    try {
      await openOnDisk(page, bridge, [a], 1);
      await waitForPageRendered(page, 1);
      await openBar(page);
      await button(page, 'Batch…').click();
      const dialog = page.getByTestId('batch-dialog');
      const add = async (files: string[]): Promise<void> => {
        bridge.nextOpen = files;
        await dialog.getByTestId('batch-add').click();
        await page.waitForFunction((n) => document.querySelectorAll('[data-testid="batch-file"]').length === n, files.length);
      };
      await add([a, b]);
      await dialog.getByTestId('batch-workflow').selectOption('redact-text');
      assert.equal(await dialog.getByTestId('batch-enqueue').isDisabled(), true, 'words are needed');
      await dialog.getByLabel('Workflow: words to redact').fill('Alpha');
      await dialog.getByTestId('batch-enqueue').click();
      await dialog.getByTestId('batch-empty').waitFor();

      await dialog.getByTestId('batch-workflow').selectOption('steps');
      await dialog.getByRole('button', { name: 'Remove step 1' }).click();
      await dialog.getByTestId('batch-add-step').selectOption('page-numbers');
      await dialog.getByTestId('batch-add-step').selectOption('replace-text');
      await dialog.getByLabel('Step 2: text to find').fill('Beta');
      await dialog.getByLabel('Step 2: replace with').fill('Gamma');
      await dialog.getByRole('button', { name: 'Move step 2 up' }).click();
      assert.match(await dialog.getByTestId('batch-step').first().innerText(), /^Replace text/);
      await dialog.getByTestId('batch-saved-name').fill('Number and rename');
      await dialog.getByTestId('batch-saved-save').click();
      await dialog.getByTestId('batch-notes').getByText('Saved the workflow').waitFor();
      await dialog.getByTestId('batch-workflow').selectOption('bates');
      await dialog.getByTestId('batch-saved-list').selectOption('');
      await dialog.getByTestId('batch-saved-list').selectOption('Number and rename');
      assert.equal(await dialog.getByLabel('Step 1: replace with').inputValue(), 'Gamma');
      await add([b]);
      await dialog.getByTestId('batch-enqueue').click();

      await dialog.getByTestId('batch-run-queue').click();
      const jobs = dialog.getByTestId('batch-job');
      await jobs.nth(1).getByText(/Finished: 1 of 1 file done/).waitFor();
      assert.match(await jobs.first().innerText(), /Finished: 1 of 2 files done, 1 skipped[^]*queue-b\.pdf: Not found: “Alpha”/);
      const folder = path.join(dir, 'out');
      fs.mkdirSync(folder);
      bridge.nextFolder = folder;
      await dialog.getByTestId('batch-save-queue').click();
      await dialog.getByTestId('batch-notes').getByText(/Saved 2 files/).waitFor();
      assert.deepEqual(fs.readdirSync(folder).sort(), ['queue-a_redacted.pdf', 'queue-b_processed.pdf']);
      assert.doesNotMatch(texts(path.join(folder, 'queue-a_redacted.pdf')).join(' '), /Alpha/);
      const numbered = texts(path.join(folder, 'queue-b_processed.pdf')).join(' ');
      assert.match(numbered, /Gamma[^]*Page 1 of 1/);
      assert.doesNotMatch(numbered, /Beta/);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});
