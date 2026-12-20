/**
 * Real-Electron acceptance tests on Windows (2026-12-13) for the editing features not covered by the other Windows files:
 * redaction, bookmarks, comments, crop and resize, password protection, a large document, and what survives a crash. Each one
 * uses the real window with Playwright's mouse and keyboard, Undo/Redo where the feature has it, Save over the file (through the
 * native replace helper), and a check of the saved file by tools that share no code with Paperwright: qpdf (structure, and the
 * uncompressed bytes for what must be gone), poppler pdftotext/pdfinfo, and pypdf.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { buildPdf, helvetica } from '../support/text-edit-fixtures';
import { button, capture, closeApp, edited, findTool, launch, openFile, pageSel, qpdf, qpdfCheck, sha, suite, textOf, waitDirty, type Running } from './windows-support';

const python = findTool('python3') ?? findTool('python');
const pdfinfo = findTool('pdfinfo');

async function save(r: Running): Promise<void> {
  await button(r.window, 'Save').click();
  await waitDirty(r.window, false);
}
async function commentBar(r: Running): Promise<void> {
  if ((await r.window.getByTestId('comment-bar').count()) === 0) await button(r.window, 'Comment').click();
}
/** Every byte of the file once qpdf has decompressed its streams: what is gone must be gone from here too. */
function uncompressed(file: string, password?: string): string {
  assert.ok(qpdf, 'qpdf is required');
  const args = ['--qdf', '--object-streams=disable', '--stream-data=uncompress'];
  if (password) args.push(`--password=${password}`, '--decrypt');
  const r = spawnSync(qpdf, [...args, file, '-'], { encoding: 'latin1', maxBuffer: 1 << 28 });
  assert.ok(r.status === 0 || r.status === 3, `qpdf --qdf failed: ${r.stderr}`);
  return r.stdout;
}
function py(code: string, file: string): string {
  assert.ok(python, 'Python with pypdf is required');
  const r = spawnSync(python, ['-I', '-c', code, file], { encoding: 'utf8' });
  assert.equal(r.status, 0, `python failed: ${r.stderr}`);
  return r.stdout.trim();
}
/** The page area on screen and its pixels per point (pages are 612 pt wide in these fixtures). */
async function pageGeometry(r: Running, n: number, widthPt = 612) {
  const rect = (await r.window.locator(pageSel(n)).boundingBox())!;
  return { rect, s: rect.width / widthPt };
}
async function drag(r: Running, from: { x: number; y: number }, to: { x: number; y: number }): Promise<void> {
  await r.window.mouse.move(from.x, from.y);
  await r.window.mouse.down();
  await r.window.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 4 });
  await r.window.mouse.move(to.x, to.y, { steps: 4 });
  await r.window.mouse.up();
}

describe('real Electron on Windows: editing features, saved and checked independently', suite, () => {
  let dir: string;
  let run: Running | undefined;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-win-features-'));
  });
  after(async () => {
    await closeApp(run);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  /** Launches, runs `body` with failure artifacts kept under `label`, and always closes. */
  async function session(label: string, body: (r: Running) => Promise<void>, scale = 1): Promise<void> {
    run = await launch(scale);
    try {
      await capture(run, label, () => body(run as Running));
      assert.deepEqual(run.problems, [], `${label}: no console errors`);
    } finally {
      await closeApp(run);
      run = undefined;
    }
  }

  it('redaction: a dragged area over a word, applied and saved: the word is gone from the text AND the file bytes; the rest stays', async () => {
    const file = path.join(dir, 'redact.pdf');
    fs.writeFileSync(file, await buildPdf([{ content: 'BT /F1 14 Tf 72 700 Td (Highlight these words please.) Tj ET\nBT /F1 14 Tf 72 650 Td (Second line has words too.) Tj ET', fonts: [helvetica()] }]));
    await session('redact', async (r) => {
      await openFile(r, file, 1);
      await commentBar(r);
      await button(r.window, 'Redact area').click();
      await r.window.waitForSelector(`${pageSel(1)} .pw-annotlayer`);
      const { rect, s } = await pageGeometry(r, 1);
      await drag(r, { x: rect.x + 70 * s, y: rect.y + 78 * s }, { x: rect.x + 128 * s, y: rect.y + 98 * s });
      await r.window.waitForSelector('.pw-redact-mark');
      await button(r.window, 'Apply redactions (1)').click();
      await waitDirty(r.window, true);
      await r.window.keyboard.press('Control+z');
      await waitDirty(r.window, false);
      await r.window.keyboard.press('Control+y');
      await waitDirty(r.window, true);
      await save(r);
    });
    qpdfCheck(file);
    const t = textOf(file, 1);
    assert.ok(!/ighlight/.test(t), `the redacted word is not readable: ${t}`);
    assert.match(t, /these words please\./);
    assert.match(t, /Second line has words too\./);
    assert.ok(!uncompressed(file).includes('Highlight'), 'the word is not anywhere in the decompressed file');
  });

  it('bookmarks: add one for page 2 and name it with the keyboard; undo/redo; saved outline read by pypdf; shown after a restart', async () => {
    const file = path.join(dir, 'bookmarks.pdf');
    fs.writeFileSync(file, await buildPdf([1, 2, 3].map((n) => ({ content: `BT /F1 14 Tf 72 700 Td (Chapter page ${n}) Tj ET`, fonts: [helvetica()] }))));
    await session('bookmarks', async (r) => {
      await openFile(r, file, 1);
      await r.window.locator('.pw-thumb-host:not([hidden]) .pw-thumb[data-page="2"]').click();
      await r.window.getByRole('button', { name: 'Bookmarks', exact: true }).click();
      await r.window.getByRole('toolbar', { name: 'Bookmark tools' }).getByRole('button', { name: 'Add', exact: true }).click();
      const name = r.window.getByLabel('Bookmark name');
      await name.waitFor();
      await name.press('Control+a');
      await r.window.keyboard.type('Second chapter Ñ');
      await edited(r.window, () => r.window.keyboard.press('Enter'));
      await waitDirty(r.window, true);
      const rows = r.window.getByTestId('bookmark-row');
      await rows.filter({ hasText: 'Second chapter Ñ' }).waitFor();
      // each step is checked on its own: undo the name, then the bookmark; redo both
      await button(r.window, 'Undo').click();
      await rows.filter({ hasText: 'New bookmark' }).waitFor();
      await button(r.window, 'Undo').click();
      await waitDirty(r.window, false);
      assert.equal(await rows.count(), 0, 'both undone: no bookmark');
      await button(r.window, 'Redo').click();
      await rows.filter({ hasText: 'New bookmark' }).waitFor();
      await button(r.window, 'Redo').click();
      await rows.filter({ hasText: 'Second chapter Ñ' }).waitFor();
      await waitDirty(r.window, true);
      await save(r);
    });
    qpdfCheck(file);
    const outline = py([
      'import sys, json', 'from pypdf import PdfReader', 'r = PdfReader(sys.argv[1])',
      'print(json.dumps([[o.title, r.get_destination_page_number(o)] for o in r.outline if not isinstance(o, list)]))',
    ].join('\n'), file);
    assert.deepEqual(JSON.parse(outline), [['Second chapter Ñ', 1]], 'one bookmark, to page 2 (index 1)');
    await session('bookmarks-reopen', async (r) => {
      await openFile(r, file, 1);
      await r.window.getByRole('button', { name: 'Bookmarks', exact: true }).click();
      const row = r.window.getByTestId('bookmark-row').filter({ hasText: 'Second chapter Ñ' });
      await row.waitFor();
      await row.click();
      await r.window.waitForFunction(() => (document.querySelector('input[aria-label="Page number"]') as HTMLInputElement | null)?.value === '2');
    });
  });

  for (const scale of [1, 1.5]) {
    it(`comments at device scale ${scale}: a rectangle and a typed note land where they were drawn; pypdf reads them from the saved file`, async () => {
      const file = path.join(dir, `comments-${scale}.pdf`);
      fs.writeFileSync(file, await buildPdf([{ content: 'BT /F1 14 Tf 72 700 Td (A page to comment on) Tj ET', fonts: [helvetica()] }]));
      await session(`comments-${scale}`, async (r) => {
        await openFile(r, file, 1);
        // The whole page on screen (at 150 % the window shows less), so every point drawn is reachable.
        await button(r.window, 'Fit page').click();
        await r.window.waitForTimeout(500);
        await commentBar(r);
        await button(r.window, 'Rectangle').click();
        await r.window.waitForSelector(`${pageSel(1)} .pw-annotlayer`);
        let { rect, s } = await pageGeometry(r, 1);
        const viewport = (await r.window.evaluate('({ h: innerHeight })')) as { h: number };
        assert.ok(rect.y + 300 * s < viewport.h, `the area to draw on is on screen: page ${JSON.stringify(rect)}, window height ${viewport.h}`);
        await drag(r, { x: rect.x + 100 * s, y: rect.y + 200 * s }, { x: rect.x + 300 * s, y: rect.y + 300 * s });
        await waitDirty(r.window, true);
        await button(r.window, 'Note').click();
        ({ rect, s } = await pageGeometry(r, 1));
        await r.window.mouse.click(rect.x + 400 * s, rect.y + 150 * s);
        const area = r.window.getByLabel('Comment', { exact: true });
        await area.waitFor();
        await r.window.keyboard.type('Check this figure');
        await r.window.keyboard.press('Enter');
        await r.window.waitForTimeout(300);
        await save(r);
      }, scale);
      qpdfCheck(file);
      const annots = JSON.parse(py([
        'import sys, json', 'from pypdf import PdfReader', 'p = PdfReader(sys.argv[1]).pages[0]',
        'out = []',
        'for a in (p.get("/Annots") or []):',
        '    a = a.get_object()',
        '    out.append({"subtype": str(a["/Subtype"]), "rect": [float(x) for x in a["/Rect"]], "contents": str(a.get("/Contents", ""))})',
        'print(json.dumps(out))',
      ].join('\n'), file)) as Array<{ subtype: string; rect: number[]; contents: string }>;
      const square = annots.find((a) => a.subtype === '/Square');
      assert.ok(square, `a rectangle comment: ${JSON.stringify(annots)}`);
      // Drawn from (100, 200) to (300, 300) points from the top-left of a 792 pt page: x 100..300, y 492..592.
      const [x0, y0, x1, y1] = square.rect as [number, number, number, number];
      const tol = 3;
      assert.ok(Math.abs(x0 - 100) < tol + 2 && Math.abs(x1 - 300) < tol + 2 && Math.abs(y0 - 492) < tol + 2 && Math.abs(y1 - 592) < tol + 2, `rectangle where it was drawn: ${square.rect}`);
      const note = annots.find((a) => a.subtype === '/Text');
      assert.ok(note, `a note: ${JSON.stringify(annots)}`);
      assert.equal(note.contents, 'Check this figure');
      assert.ok(Math.abs((note.rect[0] as number) - 400) < 25 && Math.abs((note.rect[3] as number) - (792 - 150)) < 25, `note where it was clicked: ${note.rect}`);
    });
  }

  it('crop by margins and resize to A5: the saved page boxes are what was asked (pdfinfo); undo/redo', async () => {
    const file = path.join(dir, 'pages.pdf');
    fs.writeFileSync(file, await buildPdf([1, 2].map((n) => ({ content: `BT /F1 14 Tf 72 700 Td (Page ${n} body) Tj ET`, fonts: [helvetica()] }))));
    await session('crop-resize', async (r) => {
      await openFile(r, file, 1);
      await button(r.window, 'Crop…').click();
      const crop = r.window.getByTestId('crop-dialog');
      await crop.getByLabel('Units').selectOption('pt');
      for (const [label, v] of [['Top margin', '100'], ['Left margin', '50'], ['Right margin', '50'], ['Bottom margin', '100']] as const) {
        await crop.getByLabel(label).click();
        await r.window.keyboard.press('Control+a');
        await r.window.keyboard.type(v);
      }
      await crop.getByRole('button', { name: 'Crop', exact: true }).click();
      await waitDirty(r.window, true);
      await r.window.keyboard.press('Control+z');
      await waitDirty(r.window, false);
      await r.window.keyboard.press('Control+y');
      await waitDirty(r.window, true);
      await save(r);
    });
    qpdfCheck(file);
    assert.ok(pdfinfo, 'pdfinfo is required');
    const boxes = (page: number): string => spawnSync(pdfinfo as string, ['-box', '-f', String(page), '-l', String(page), file], { encoding: 'utf8' }).stdout;
    assert.match(boxes(1), /Page\s+1 CropBox:\s+50\.00\s+100\.00\s+562\.00\s+692\.00/, boxes(1));
    assert.match(boxes(1), /Page\s+1 MediaBox:\s+0\.00\s+0\.00\s+612\.00\s+792\.00/, 'the MediaBox keeps the whole page');
    assert.match(boxes(2), /Page\s+2 CropBox:\s+0\.00\s+0\.00\s+612\.00\s+792\.00/, 'only the current page was cropped');

    await session('resize', async (r) => {
      await openFile(r, file, 1);
      await button(r.window, 'Resize…').click();
      const resize = r.window.getByTestId('resize-dialog');
      await resize.getByLabel('Page size').selectOption('A5');
      await resize.getByText('All 2 pages').click();
      await resize.getByRole('button', { name: 'Resize', exact: true }).click();
      await waitDirty(r.window, true);
      await save(r);
    });
    qpdfCheck(file);
    for (const p of [1, 2]) {
      const info = spawnSync(pdfinfo as string, ['-f', String(p), '-l', String(p), file], { encoding: 'utf8' }).stdout;
      const m = /Page\s+\d+ size:\s+([\d.]+) x ([\d.]+) pts/.exec(info);
      assert.ok(m && Math.abs(Number(m[1]) - 419.53) < 0.1 && Math.abs(Number(m[2]) - 595.28) < 0.1, `page ${p} is A5: ${m?.[0]}`);
      assert.match(textOf(file, p), new RegExp(`Page ${p} body`));
    }
  });

  it('Protect with a password, save; qpdf needs it; a restarted app asks for it (a wrong one is refused) and opens with it', async () => {
    const file = path.join(dir, 'protect.pdf');
    fs.writeFileSync(file, await buildPdf([{ content: 'BT /F1 14 Tf 72 700 Td (Secret quarterly numbers) Tj ET', fonts: [helvetica()] }]));
    await session('protect', async (r) => {
      await openFile(r, file, 1);
      await commentBar(r);
      await button(r.window, 'Protect…').click();
      const dialog = r.window.getByTestId('protect-dialog');
      for (const [label, v] of [['Opening password', 'abc123'], ['Opening password again', 'abc123'], ['Permissions password', 'owner-secret']] as const) {
        await dialog.getByLabel(label, { exact: true }).click();
        await r.window.keyboard.type(v);
      }
      await button(r.window, 'Protect').click();
      await waitDirty(r.window, true);
      await save(r);
    });
    assert.ok(qpdf);
    const noPw = spawnSync(qpdf, ['--check', file], { encoding: 'utf8' });
    assert.notEqual(noPw.status, 0, 'qpdf cannot read it without a password');
    const withPw = spawnSync(qpdf, ['--check', '--password=abc123', file], { encoding: 'utf8' });
    assert.ok(withPw.status === 0 || withPw.status === 3, withPw.stderr);
    assert.match(spawnSync(qpdf, ['--show-encryption', '--password=abc123', file], { encoding: 'utf8' }).stdout, /AESv3|AESv2/, 'AES encryption');
    assert.ok(!fs.readFileSync(file).toString('latin1').includes('Secret quarterly'), 'the text is not readable in the file');
    assert.match(uncompressed(file, 'abc123'), /Secret quarterly numbers/);

    await session('protect-reopen', async (r) => {
      await r.app.evaluate(({ dialog }, p: string) => {
        dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [p] })) as typeof dialog.showOpenDialog;
      }, file);
      await button(r.window, 'Open').click();
      const pw = r.window.getByTestId('password-dialog');
      await pw.getByLabel('Password').click();
      await r.window.keyboard.type('wrong');
      await pw.getByRole('button', { name: 'Open', exact: true }).click();
      await pw.getByText('That password was not accepted').waitFor({ timeout: 15_000 });
      await pw.getByLabel('Password').fill('');
      await pw.getByLabel('Password').click();
      await r.window.keyboard.type('abc123');
      await pw.getByRole('button', { name: 'Open', exact: true }).click();
      await r.window.waitForSelector(`${pageSel(1)} canvas`, { timeout: 30_000 });
    });
  });

  it('a large document (600 pages): opens, goes to the last page, rotates it, saves; time limits generous, recorded in the log', async () => {
    const file = path.join(dir, 'large.pdf');
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    for (let i = 1; i <= 600; i++) {
      const p = doc.addPage([612, 792]);
      for (let l = 0; l < 40; l++) p.drawText(`Page ${i} line ${l + 1}: the quick brown fox jumps over the lazy dog`, { x: 50, y: 750 - l * 17, size: 10, font });
    }
    fs.writeFileSync(file, await doc.save());
    const sizeMb = fs.statSync(file).size / 1e6;
    const times: Record<string, number> = {};
    await session('large', async (r) => {
      let t = Date.now();
      await openFile(r, file, 1);
      times.open = Date.now() - t;
      const last = r.window.getByRole('textbox', { name: 'Page number' }).or(r.window.locator('input[aria-label="Page number"]')).first();
      t = Date.now();
      await last.click();
      await r.window.keyboard.press('Control+a');
      await r.window.keyboard.type('600');
      await r.window.keyboard.press('Enter');
      await r.window.waitForSelector(`${pageSel(600)} canvas`, { timeout: 60_000 });
      times.lastPage = Date.now() - t;
      t = Date.now();
      await r.window.getByRole('button', { name: /^Rotate/ }).last().click();
      await waitDirty(r.window, true);
      times.rotate = Date.now() - t;
      t = Date.now();
      await save(r);
      times.save = Date.now() - t;
    });
    console.log(`[large document] ${sizeMb.toFixed(1)} MB, 600 pages: ${JSON.stringify(times)} ms`);
    assert.ok(times.open! < 20_000 && times.lastPage! < 20_000 && times.rotate! < 20_000 && times.save! < 60_000, `within the generous limits: ${JSON.stringify(times)}`);
    qpdfCheck(file);
    assert.ok(pdfinfo);
    const info = spawnSync(pdfinfo, ['-f', '600', '-l', '600', file], { encoding: 'utf8' }).stdout;
    assert.match(info, /Pages:\s+600/);
    assert.match(info, /Page\s+600 rot:\s+90/, info);
    assert.match(textOf(file, 600), /Page 600 line 40/);
  });

  it('a heavy document (150 pages, each with its own 360x360 picture, about 58 MB): opens, scrolls to the end, rotates, saves', async () => {
    const file = path.join(dir, 'heavy.pdf');
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    let seed = 12345;
    const rnd = (): number => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 16) & 0xff;
    for (let i = 1; i <= 150; i++) {
      const side = 360;
      const px = new Uint8Array(side * side * 3);
      for (let k = 0; k < px.length; k++) px[k] = rnd();
      const img = doc.context.register(doc.context.flateStream(px, { Type: 'XObject', Subtype: 'Image', Width: side, Height: side, ColorSpace: 'DeviceRGB', BitsPerComponent: 8 }));
      const p = doc.addPage([612, 792]);
      const name = p.node.newXObject('Im', img);
      p.drawText(`Heavy page ${i}`, { x: 50, y: 750, size: 14, font });
      const content = doc.context.flateStream(`q 400 0 0 400 106 250 cm /${name.asString().slice(1)} Do Q`);
      p.node.addContentStream(doc.context.register(content));
    }
    fs.writeFileSync(file, await doc.save());
    const sizeMb = fs.statSync(file).size / 1e6;
    assert.ok(sizeMb > 30, `the fixture is heavy: ${sizeMb.toFixed(1)} MB`);
    const times: Record<string, number> = {};
    await session('heavy', async (r) => {
      let t = Date.now();
      await openFile(r, file, 1);
      times.open = Date.now() - t;
      t = Date.now();
      const last = r.window.locator('input[aria-label="Page number"]').first();
      await last.click();
      await r.window.keyboard.press('Control+a');
      await r.window.keyboard.type('150');
      await r.window.keyboard.press('Enter');
      await r.window.waitForSelector(`${pageSel(150)} canvas`, { timeout: 60_000 });
      times.lastPage = Date.now() - t;
      t = Date.now();
      await r.window.getByRole('button', { name: /^Rotate/ }).last().click();
      await waitDirty(r.window, true);
      times.rotate = Date.now() - t;
      t = Date.now();
      await save(r);
      times.save = Date.now() - t;
    });
    console.log(`[heavy document] ${sizeMb.toFixed(1)} MB, 150 pages: ${JSON.stringify(times)} ms`);
    assert.ok(times.open! < 30_000 && times.lastPage! < 30_000 && times.rotate! < 30_000 && times.save! < 90_000, `within the generous limits: ${JSON.stringify(times)}`);
    qpdfCheck(file);
    const info = spawnSync(pdfinfo as string, ['-f', '150', '-l', '150', file], { encoding: 'utf8' }).stdout;
    assert.match(info, /Pages:\s+150/);
    assert.match(info, /Page\s+150 rot:\s+90/, info);
    assert.ok(fs.statSync(file).size / 1e6 > 30, 'the pictures are still there');
    assert.match(textOf(file, 150), /Heavy page 150/);
  });

  it('a crash loses only unsaved changes: the renderer crashing, or the whole app being killed, leaves the file on disk as it was', async () => {
    const file = path.join(dir, 'crash.pdf');
    fs.writeFileSync(file, await buildPdf([{ content: 'BT /F1 14 Tf 72 700 Td (Do not lose me) Tj ET', fonts: [helvetica()] }]));
    const before = sha(file);
    // 1. The renderer process crashes with an unsaved change.
    run = await launch();
    try {
      const r = run;
      await openFile(r, file, 1);
      await r.window.getByRole('button', { name: /^Rotate/ }).last().click();
      await waitDirty(r.window, true);
      await r.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.webContents.forcefullyCrashRenderer());
      await new Promise((res) => setTimeout(res, 1500));
      assert.equal(sha(file), before, 'the file is unchanged after the renderer crash');
    } finally {
      // The renderer is gone; the main process may still ask about unsaved changes, so end it outright.
      await closeApp(run, 5_000);
      run = undefined;
    }
    // 2. The whole application is killed with an unsaved change.
    run = await launch();
    try {
      const r = run;
      await openFile(r, file, 1);
      await r.window.getByRole('button', { name: /^Rotate/ }).last().click();
      await waitDirty(r.window, true);
      spawnSync('taskkill', ['/PID', String(r.app.process().pid), '/T', '/F']);
      await new Promise((res) => setTimeout(res, 1500));
    } finally {
      run = undefined;
    }
    assert.equal(sha(file), before, 'the file is unchanged after the app was killed');
    qpdfCheck(file);
    // 3. A new start opens it normally (no lock or temporary file left in the way).
    await session('crash-reopen', async (r) => {
      await openFile(r, file, 1);
      await r.window.getByRole('button', { name: /^Rotate/ }).last().click();
      await waitDirty(r.window, true);
      await save(r);
    });
    qpdfCheck(file);
    assert.match(spawnSync(pdfinfo as string, [file], { encoding: 'utf8' }).stdout, /Pages:\s+1/);
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.startsWith('crash') && n !== 'crash.pdf'), [], 'no temporary files left next to it');
  });
});
