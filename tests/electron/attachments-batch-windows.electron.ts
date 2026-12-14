/**
 * Attachments and batch Bates numbering in the real application on Windows, through the REAL Windows open and folder dialogs
 * (answered through win-dialog.ps1), in folders whose names have spaces and non-ASCII letters.
 *
 * Attachments: names written into the PDF by another program (pikepdf) that would be unsafe as Windows file names (a path that
 * climbs out of the folder, a reserved device name, a colon, which on NTFS names an alternate data stream) are saved under safe
 * names inside the chosen folder and nowhere else; a file already in the folder is never overwritten; the extracted bytes are
 * exactly the embedded bytes; add (through the real open dialog), Undo, Redo, remove, save over the file, restart and reopen.
 * Nothing extracted is ever opened or run.
 *
 * Batch: Bates numbers continue across files picked together, a damaged file fails alone, the results and the CSV index go to a
 * folder chosen in the real folder dialog, and the original files are byte-for-byte unchanged. pdftotext (poppler) reads the
 * numbers back; qpdf checks the files.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { runPython } from '../support/page-render';
import { answerDialog, button, capture, closeApp, launch, openFile, qpdfCheck, realOpenDialog, sha, suite, textOf, waitDirty, type Running } from './windows-support';

const windowsOnly = process.platform !== 'win32' ? { skip: 'SKIPPED: drives the native Windows dialogs (Windows only)' } : suite;

const blob = Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 29 + 7) & 255));
const note = Buffer.from('Résumé – 日本語 – naïve\r\nsecond line\n', 'utf8');
// name in the PDF -> what it may be saved as (inside the chosen folder only)
const hostile: Array<[string, Buffer]> = [
  ['..\\..\\escape-attempt.txt', Buffer.from('climbing out')],
  ['CON.txt', Buffer.from('device name')],
  ['data.txt:hidden-stream', Buffer.from('alternate stream')],
];

async function openBar(r: Running): Promise<void> {
  if ((await r.window.getByTestId('comment-bar').count()) === 0) await button(r.window, 'Comment').click();
}

function attachmentNames(file: string): string[] {
  const r = runPython('import pikepdf,sys,json\npdf = pikepdf.open(sys.argv[1])\nprint(json.dumps(sorted(pdf.attachments.keys())))', file);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as string[];
}

/** Every file under `dir`, as paths relative to it. */
function tree(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(path.relative(dir, p));
    }
  };
  walk(dir);
  return out.sort();
}

describe('real Electron on Windows: attachments through the native dialogs', windowsOnly, () => {
  let dir: string;
  let run: Running | undefined;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-win-att Ünïcødé 添付 '));
  });
  after(async () => {
    await closeApp(run);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('lists, adds through the open dialog, saves all to a folder under safe names, removes, saves, and reopens', async () => {
    const work = path.join(dir, 'case files');
    fs.mkdirSync(work);
    fs.writeFileSync(path.join(work, 'blob.bin'), blob);
    fs.writeFileSync(path.join(work, 'note.txt'), note);
    hostile.forEach(([, b], i) => fs.writeFileSync(path.join(work, `h${i}.bin`), b));
    const file = path.join(work, 'Anhänge – attachments.pdf');
    const made = runPython(
      `
import pikepdf, sys, os
w = sys.argv[1]
pdf = pikepdf.new()
pdf.add_blank_page(page_size=(300, 300))
def add(name, src, **kw):
    pdf.attachments[name] = pikepdf.AttachedFileSpec(pdf, open(os.path.join(w, src), 'rb').read(), filename=name, **kw)
add('blob.bin', 'blob.bin', description='Raw data', mime_type='application/octet-stream')
add('Résumé 日本.txt', 'note.txt', mime_type='text/plain')
add(${JSON.stringify(hostile[0]![0])}, 'h0.bin')
add(${JSON.stringify(hostile[1]![0])}, 'h1.bin')
add(${JSON.stringify(hostile[2]![0])}, 'h2.bin')
add('setup.exe', 'h0.bin')
pdf.save(sys.argv[2])
`,
      work,
      file,
    );
    assert.equal(made.status, 0, made.stderr);
    const extra = path.join(work, 'Zusätzlich – extra 追加.txt');
    fs.writeFileSync(extra, 'extra attachment text, added through the Windows open dialog');
    const folder = path.join(dir, 'Ausgabe – out');
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'blob.bin'), 'already here');
    const outside = tree(dir).filter((p) => !p.startsWith('Ausgabe'));

    run = await launch();
    const pid = run.app.process().pid as number;
    try {
      await capture(run, 'attachments', async () => {
        const r = run as Running;
        await openFile(r, file, 1);
        await realOpenDialog(r);
        await openBar(r);
        await button(r.window, 'Attachments…').click();
        const dialog = r.window.getByTestId('attachments-dialog');
        await dialog.getByTestId('attachments-table').waitFor();
        const rows = dialog.getByTestId('attachment-row');
        assert.equal(await rows.count(), 6);
        await rows.filter({ hasText: 'setup.exe' }).click();
        await dialog.getByTestId('attachment-risky').waitFor();

        // add: the real "Choose a file to attach" dialog, answered with the full path
        const picking = answerDialog(pid, 'Choose a file to attach', { fileName: extra, timeoutMs: 30_000 });
        await dialog.getByTestId('attachments-add').click();
        const picked = await picking;
        assert.equal(picked.code, 0, `the Windows open dialog was answered: ${JSON.stringify(picked)}`);
        await r.window.waitForFunction(() => document.querySelectorAll('[data-testid="attachment-row"]').length === 7, undefined, { timeout: 30_000 });
        await waitDirty(r.window, true);
        await dialog.getByRole('button', { name: 'Close' }).click();
        await button(r.window, 'Undo').click();
        await waitDirty(r.window, false);
        await button(r.window, 'Redo').click();
        await waitDirty(r.window, true);

        // save all seven to a folder: the real folder dialog
        await button(r.window, 'Attachments…').click();
        await dialog.getByTestId('attachments-table').waitFor();
        assert.equal(await rows.count(), 7);
        for (const box of await dialog.getByRole('checkbox').all()) await box.check();
        const choosing = answerDialog(pid, 'Choose a folder for the attachments', { fileName: folder, timeoutMs: 30_000 });
        await dialog.getByTestId('attachments-save').click();
        const chosen = await choosing;
        assert.equal(chosen.code, 0, `the Windows folder dialog was answered: ${JSON.stringify(chosen)}`);
        await dialog.getByTestId('attachments-messages').getByText(/^Saved /).waitFor({ timeout: 30_000 });
        const saved = fs.readdirSync(folder).sort();
        assert.equal(fs.readFileSync(path.join(folder, 'blob.bin'), 'utf8'), 'already here', 'an existing file is never overwritten');
        assert.equal(saved.length, 8, `seven saved next to the existing file: ${JSON.stringify(saved)}`);
        assert.deepEqual(tree(dir).filter((p) => !p.startsWith('Ausgabe')), outside, 'nothing was written outside the chosen folder');
        for (const name of saved) {
          assert.doesNotMatch(name, /[:\\/]|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i, `a safe Windows name: ${name}`);
          assert.ok(fs.statSync(path.join(folder, name)).isFile());
        }
        const bytesOf = (re: RegExp): Buffer => {
          const n = saved.find((s) => re.test(s));
          assert.ok(n, `${re} saved: ${JSON.stringify(saved)}`);
          return fs.readFileSync(path.join(folder, n));
        };
        assert.equal(Buffer.compare(bytesOf(/^blob \(2\)\.bin$/), blob), 0);
        assert.equal(Buffer.compare(bytesOf(/^Résumé 日本\.txt$/), note), 0, 'the CRLF and UTF-8 text is byte for byte');
        assert.equal(Buffer.compare(bytesOf(/escape-attempt\.txt$/), hostile[0]![1]), 0);
        assert.equal(Buffer.compare(bytesOf(/CON\.txt$/), hostile[1]![1]), 0);
        assert.equal(Buffer.compare(bytesOf(/^data\.txt.hidden-stream$/), hostile[2]![1]), 0);
        assert.equal(Buffer.compare(bytesOf(/^Zusätzlich – extra 追加\.txt$/), fs.readFileSync(extra)), 0);
        assert.equal(Buffer.compare(bytesOf(/^setup\.exe$/), hostile[0]![1]), 0);
        assert.equal(fs.existsSync(path.join(folder, 'data.txt')), false, 'no file was created from the part before the colon (no alternate stream)');

        // remove two (with confirmation), then save over the file with Ctrl+S
        for (const box of await dialog.getByRole('checkbox').all()) await box.uncheck();
        await dialog.getByLabel('Select setup.exe').check();
        await dialog.getByLabel('Select blob.bin').check();
        await dialog.getByTestId('attachments-remove').click();
        await dialog.getByTestId('attachments-remove-confirm').click();
        await r.window.waitForFunction(() => document.querySelectorAll('[data-testid="attachment-row"]').length === 5, undefined, { timeout: 30_000 });
        await dialog.getByRole('button', { name: 'Close' }).click();
        await r.window.keyboard.press('Control+s');
        await waitDirty(r.window, false);
        assert.deepEqual(r.problems, []);
      });
    } finally {
      await closeApp(run);
      run = undefined;
    }
    qpdfCheck(file);
    const names = attachmentNames(file);
    assert.equal(names.length, 5, JSON.stringify(names));
    assert.ok(names.includes('Zusätzlich – extra 追加.txt') && names.includes('Résumé 日本.txt'), JSON.stringify(names));
    assert.ok(!names.includes('blob.bin') && !names.includes('setup.exe'), JSON.stringify(names));

    run = await launch();
    try {
      await capture(run, 'attachments-reopen', async () => {
        const r = run as Running;
        await openFile(r, file, 1);
        await openBar(r);
        await button(r.window, 'Attachments…').click();
        const rows = r.window.getByTestId('attachments-dialog').getByTestId('attachment-row');
        await rows.first().waitFor();
        assert.equal(await rows.count(), 5);
        assert.deepEqual(r.problems, []);
      });
    } finally {
      await closeApp(run);
      run = undefined;
    }
  });
});

async function make(label: string, pages: number): Promise<Uint8Array> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < pages; i++) doc.addPage([612, 792]).drawText(`${label} page ${i + 1}`, { x: 72, y: 700, size: 14, font });
  return new Uint8Array(await doc.save());
}

describe('real Electron on Windows: batch Bates numbering into a folder chosen in the native dialog', windowsOnly, () => {
  let dir: string;
  let run: Running | undefined;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-win-bates Ünïcødé '));
  });
  after(async () => {
    await closeApp(run);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('numbers continue across files, a damaged file fails alone, results and index saved, originals unchanged', async () => {
    const src = path.join(dir, 'Originale – sources');
    fs.mkdirSync(src);
    const files = [path.join(src, 'Akte A.pdf'), path.join(src, 'Akte B – ü.pdf'), path.join(src, 'kaputt.pdf'), path.join(src, 'Akte C 日本.pdf')];
    fs.writeFileSync(files[0]!, await make('Alpha', 2));
    fs.writeFileSync(files[1]!, await make('Beta', 3));
    fs.writeFileSync(files[2]!, '%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n');
    fs.writeFileSync(files[3]!, await make('Gamma', 1));
    const hashes = files.map(sha);
    const folder = path.join(dir, 'Ergebnis – results');
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'Akte A_bates.pdf'), 'existing file');

    run = await launch();
    const pid = run.app.process().pid as number;
    try {
      await capture(run, 'batch-bates', async () => {
        const r = run as Running;
        await openFile(r, files[0]!, 1);
        await openBar(r);
        await button(r.window, 'Batch…').click();
        const dialog = r.window.getByTestId('batch-dialog');
        await dialog.getByTestId('batch-empty').waitFor();
        // the files: the open dialog is answered in the main process (several files in one native dialog need typed quoting
        // that does not test Paperwright); the folder below goes through the real dialog
        await r.app.evaluate(({ dialog: d }, p: string[]) => {
          d.showOpenDialog = (async () => ({ canceled: false, filePaths: p })) as typeof d.showOpenDialog;
        }, files);
        await dialog.getByTestId('batch-add').click();
        await r.window.waitForFunction(() => document.querySelectorAll('[data-testid="batch-file"]').length === 4, undefined, { timeout: 30_000 });
        await dialog.getByTestId('batch-digits').fill('6');
        await dialog.getByTestId('batch-prefix').fill('ÄKTE-');
        await dialog.getByTestId('batch-suffix').fill('-W');
        await dialog.getByTestId('batch-start').fill('990');
        await dialog.getByTestId('batch-run').click();
        await dialog.getByTestId('batch-summary').waitFor({ timeout: 60_000 });
        assert.match(await dialog.getByTestId('batch-summary').innerText(), /3 of 4 files done, 1 failed/);
        const outcomes = await dialog.getByTestId('batch-outcome').allInnerTexts();
        assert.match(outcomes[2] ?? '', /^Failed/);
        await realOpenDialog(r);

        const choosing = answerDialog(pid, 'Choose a folder for the results (existing files are never overwritten)', { fileName: folder, timeoutMs: 30_000 });
        await dialog.getByTestId('batch-save').click();
        const chosen = await choosing;
        assert.equal(chosen.code, 0, `the Windows folder dialog was answered: ${JSON.stringify(chosen)}`);
        await dialog.getByTestId('batch-notes').getByText(/Saved 4 files/).waitFor({ timeout: 30_000 });
        assert.deepEqual(r.problems, []);
      });
    } finally {
      await closeApp(run);
      run = undefined;
    }
    assert.deepEqual(files.map(sha), hashes, 'the original files are byte-for-byte unchanged');
    assert.equal(fs.readFileSync(path.join(folder, 'Akte A_bates.pdf'), 'utf8'), 'existing file');
    assert.deepEqual(fs.readdirSync(folder).sort(), ['Akte A_bates (2).pdf', 'Akte A_bates.pdf', 'Akte B – ü_bates.pdf', 'Akte C 日本_bates.pdf', 'bates-index.csv'].sort());
    const outFiles = ['Akte A_bates (2).pdf', 'Akte B – ü_bates.pdf', 'Akte C 日本_bates.pdf'].map((n) => path.join(folder, n));
    const series: string[] = [];
    for (const [i, f] of outFiles.entries()) {
      qpdfCheck(f);
      for (let p = 1; p <= [2, 3, 1][i]!; p++) series.push(/ÄKTE-\d{6}-W/.exec(textOf(f, p))?.[0] ?? `missing on ${path.basename(f)} page ${p}`);
    }
    assert.deepEqual(series, ['ÄKTE-000990-W', 'ÄKTE-000991-W', 'ÄKTE-000992-W', 'ÄKTE-000993-W', 'ÄKTE-000994-W', 'ÄKTE-000995-W']);
    const csv = fs.readFileSync(path.join(folder, 'bates-index.csv'), 'utf8');
    assert.match(csv, /Akte B – ü\.pdf,Akte B – ü_bates\.pdf,3,3,ÄKTE-000992-W,ÄKTE-000994-W,yes/);
    // The index names each result as it was really saved: Akte A's result went to "(2)" because the folder held a file of that
    // name (regression: the index named the existing, unrelated file). The failed file is reported in the dialog, not the index.
    assert.match(csv, /\r\nAkte A\.pdf,Akte A_bates \(2\)\.pdf,2,2,ÄKTE-000990-W,ÄKTE-000991-W,yes\r\n/);
    assert.equal(csv.trim().split(/\r\n/).length, 4, 'a header and the three numbered files');
  });
});
