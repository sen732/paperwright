/**
 * Real Electron on Windows: conversion through the REAL Windows dialogs, with the LibreOffice installed on this PC found by the main
 * process itself (no bridge).
 * - PDF to Word: saved through the "Save file" dialog under a non-ASCII name; python-docx reads the paragraphs, the table, the
 *   picture and one section per page.
 * - PDF to pictures: saved into a folder through the folder dialog; sizes checked; an existing file is not overwritten.
 * - A picture, a text file and a Word file to PDF: chosen together in the "Choose pictures, text or office files…" dialog,
 *   converted (the Word file by LibreOffice), saved through the folder dialog, read by pdftotext, pdfinfo and qpdf, opened as tabs.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import sharp from 'sharp';
import { officeStatus } from '../../src/main/convert/soffice';
import { runPython } from '../support/page-render';
import { answerDialog, button, capture, closeApp, launch, openFile, qpdfCheck, realOpenDialog, suite, type Running } from './windows-support';

const py = (code: string, ...args: string[]): string => {
  const r = runPython(code, ...args);
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};
const tool = (cmd: string, args: string[]): string => spawnSync(cmd, args, { encoding: 'utf8' }).stdout ?? '';

describe('real Electron on Windows: conversion with native dialogs', suite, () => {
  let dir = '';
  let run: Running | undefined;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw convert Ö '));
  });
  after(async () => {
    await closeApp(run);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('PDF to Word and to pictures; picture, text and Word file to PDF; all through the Windows dialogs', async (t) => {
    const office = await officeStatus();
    if (!office.available) return t.skip(`LibreOffice: ${office.message}`);
    const libs = runPython('import docx, reportlab');
    if (libs.status !== 0) return t.skip('python-docx or reportlab missing');
    const src = path.join(dir, 'review.pdf');
    py(fs.readFileSync(path.join(import.meta.dirname, '..', 'support', 'convert-fixtures.py'), 'utf8'), src, path.join(dir, 'red.png'));
    assert.ok(fs.existsSync(src), 'fixture written');

    const png = path.join(dir, 'photo.png');
    await sharp({ create: { width: 300, height: 200, channels: 3, background: '#2255aa' } }).png().toFile(png);
    const txt = path.join(dir, 'notes.txt');
    fs.writeFileSync(txt, 'First line of the notes\nSecond line, with café\n');
    const docx = path.join(dir, 'letter.docx');
    py('import docx,sys\nd=docx.Document();d.add_paragraph("Dear reader, this came from Word.");d.save(sys.argv[1])', docx);

    run = await launch(1);
    const pid = run.app.process().pid as number;
    await capture(run, 'convert', async () => {
      const r = run as Running;
      await openFile(r, src, 1);
      await realOpenDialog(r);
      if ((await r.window.getByTestId('comment-bar').count()) === 0) await button(r.window, 'Comment').click();
      await button(r.window, 'Convert…').click();
      const dialog = r.window.getByTestId('convert-dialog');
      await dialog.getByLabel('Format').waitFor();
      assert.equal(await dialog.getByTestId('convert-no-office').count(), 0, 'the main process found LibreOffice');

      // PDF to Word through the real save dialog
      const out = path.join(dir, 'Übersicht konvertiert.docx');
      await dialog.getByLabel('Format').selectOption('docx');
      const saving = answerDialog(pid, 'Save file', { fileName: out, timeoutMs: 60_000 });
      await dialog.getByRole('button', { name: 'Convert and save…' }).click();
      assert.equal((await saving).code, 0, 'the Windows save dialog was answered');
      await dialog.getByTestId('convert-message').getByText(/Saved/).waitFor({ timeout: 60_000 });
      assert.match(await dialog.getByTestId('convert-message').innerText(), /2 pages, \d+ characters/);
      const info = JSON.parse(py('import docx,sys,json\nd=docx.Document(sys.argv[1])\nprint(json.dumps({"t":[p.text for p in d.paragraphs if p.text.strip()],"tables":len(d.tables),"pics":len(d.inline_shapes),"sections":len(d.sections)}))', out)) as { t: string[]; tables: number; pics: number; sections: number };
      assert.ok(info.t.includes('Quarterly review'), JSON.stringify(info.t));
      assert.equal(info.tables, 1);
      assert.equal(info.pics, 1);
      assert.equal(info.sections, 2);

      // PDF to pictures into a folder that already holds one of the names
      const folder = path.join(dir, 'Bilder');
      fs.mkdirSync(folder);
      fs.writeFileSync(path.join(folder, 'review-page-001.png'), 'not mine');
      await dialog.getByLabel('Format').selectOption('png');
      await dialog.getByLabel('Picture resolution').fill('72');
      const choosing = answerDialog(pid, 'Choose a folder for the converted files (existing files are never overwritten)', { fileName: folder, timeoutMs: 60_000 });
      await dialog.getByRole('button', { name: 'Convert and save…' }).click();
      assert.equal((await choosing).code, 0, 'the Windows folder dialog was answered');
      await dialog.getByTestId('convert-message').getByText(/2 pictures\. Saved/).waitFor({ timeout: 60_000 });
      assert.deepEqual(fs.readdirSync(folder).sort(), ['review-page-001 (2).png', 'review-page-001.png', 'review-page-002.png']);
      assert.equal(fs.readFileSync(path.join(folder, 'review-page-001.png'), 'utf8'), 'not mine', 'the existing file was kept');
      const meta = await sharp(path.join(folder, 'review-page-001 (2).png')).metadata();
      assert.deepEqual([meta.width, meta.height], [612, 792]);

      // three files to PDF, chosen together in the Windows open dialog
      const adding = answerDialog(pid, 'Choose pictures, text or office files to convert to PDF', { fileName: `"${png}" "${txt}" "${docx}"`, timeoutMs: 60_000 });
      await dialog.getByRole('button', { name: 'Add files…' }).click();
      assert.equal((await adding).code, 0, 'the Windows open dialog was answered');
      await r.window.waitForFunction(() => document.querySelectorAll('[data-testid="convert-files"] li').length === 3, undefined, { timeout: 30_000 });
      await dialog.getByRole('button', { name: 'Make PDFs' }).click();
      await dialog.getByTestId('convert-results').waitFor({ timeout: 180_000 });
      const lines = await dialog.getByTestId('convert-results').locator('li').allInnerTexts();
      assert.deepEqual(lines.sort(), ['letter.pdf (by the office converter)', 'notes.pdf (from text)', 'photo.pdf (from pictures)']);
      const pdfs = path.join(dir, 'PDFs');
      fs.mkdirSync(pdfs);
      const saveAll = answerDialog(pid, 'Choose a folder for the converted files (existing files are never overwritten)', { fileName: pdfs, timeoutMs: 60_000 });
      await dialog.getByRole('button', { name: 'Save PDFs…' }).click();
      assert.equal((await saveAll).code, 0, 'the Windows folder dialog was answered');
      await dialog.getByTestId('convert-message').getByText(/Saved .*letter\.pdf/).waitFor({ timeout: 60_000 });
      assert.deepEqual(fs.readdirSync(pdfs).sort(), ['letter.pdf', 'notes.pdf', 'photo.pdf']);
      assert.match(tool('pdftotext', [path.join(pdfs, 'letter.pdf'), '-']), /Dear reader, this came from Word\./);
      assert.match(tool('pdftotext', [path.join(pdfs, 'notes.pdf'), '-']), /First line of the notes[\s\S]*Second line, with café/);
      assert.match(tool('pdfinfo', [path.join(pdfs, 'photo.pdf')]), /Page size:\s+841\.\d+ x 595\.\d+/);
      for (const f of fs.readdirSync(pdfs)) qpdfCheck(path.join(pdfs, f));

      await dialog.getByRole('button', { name: 'Open in new tabs' }).click();
      await dialog.getByTestId('convert-message').getByText('Opened in new tabs.').waitFor();
      await dialog.getByRole('button', { name: 'Close' }).click();
      await r.window.waitForFunction(() => document.querySelectorAll('[role="tab"]').length === 4, undefined, { timeout: 30_000 });
    });
    const left = (spawnSync('powershell', ['-NoProfile', '-Command', "Get-CimInstance Win32_Process -Filter \"Name like 'soffice%'\" | Where-Object { $_.CommandLine -like '*paperwright-office-*' } | ForEach-Object { $_.ProcessId }"], { encoding: 'utf8' }).stdout ?? '').trim();
    assert.equal(left, '', 'no converter process is left running');
  });
});
