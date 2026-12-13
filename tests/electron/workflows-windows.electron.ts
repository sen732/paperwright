/**
 * Real-Electron acceptance tests of everyday workflows, written and first run on Windows (2026-12-13): fill in a form, move and
 * resize a picture, and remove a watermark, each with the real window driven by Playwright's mouse and keyboard, Undo and Redo,
 * Save over the file (through the native replace helper on Windows), a restart, and a check of the saved file by tools that
 * share no code with Paperwright: qpdf (structure), pypdf (form values), poppler pdftoppm (where the picture is drawn) and
 * poppler pdftotext (what text is left).
 *
 * The watermark tests also run on the owner's Merged2.pdf when PAPERWRIGHT_MERGED2 names it; it is copied to a temporary
 * folder first and its SHA-256 is checked before and after. Without the variable those tests are SKIPPED with a reason.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { PDFDocument, PDFName, StandardFonts, type PDFRef } from 'pdf-lib';
import { dragSelect, lineBoxes } from '../browser/selection-probe';
import { buildPdf, helvetica } from '../support/text-edit-fixtures';
import { button, capture, closeApp, findTool, launch, merged2, merged2Skip, openFile, pageSel, qpdfCheck, sha, skipReason, suite, textOf, waitDirty, type Running } from './windows-support';

const pdftoppm = findTool('pdftoppm');
const python = findTool('python3') ?? findTool('python');

async function save(run: Running): Promise<void> {
  await button(run.window, 'Save').click();
  await waitDirty(run.window, false);
}

/** The page drawn by poppler at `dpi`, as RGB pixels. */
function popplerRender(file: string, page: number, dpi: number): { width: number; height: number; rgb: Buffer } {
  assert.ok(pdftoppm, 'poppler pdftoppm is required (docs/WINDOWS-BUILD.md)');
  const out = path.join(path.dirname(file), `render-${page}-${Date.now()}`);
  const r = spawnSync(pdftoppm, ['-r', String(dpi), '-f', String(page), '-l', String(page), '-singlefile', file, out], { encoding: 'utf8' });
  assert.equal(r.status, 0, `pdftoppm failed: ${r.stderr}`);
  const data = fs.readFileSync(`${out}.ppm`);
  fs.rmSync(`${out}.ppm`, { force: true });
  // P6 header: magic, width, height, maxval, each followed by whitespace.
  const fields: string[] = [];
  let at = 0;
  while (fields.length < 4) {
    while (/\s/.test(String.fromCharCode(data[at] as number))) at++;
    let s = '';
    while (!/\s/.test(String.fromCharCode(data[at] as number))) s += String.fromCharCode(data[at++] as number);
    fields.push(s);
  }
  assert.equal(fields[0], 'P6');
  return { width: Number(fields[1]), height: Number(fields[2]), rgb: data.subarray(at + 1) };
}
/** The bounding box, in PDF points from the bottom left, of the pixels `match` accepts. */
function inkBox(img: { width: number; height: number; rgb: Buffer }, dpi: number, match: (r: number, g: number, b: number) => boolean) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let y = 0; y < img.height; y++) {
    for (let x = 0; x < img.width; x++) {
      const i = (y * img.width + x) * 3;
      if (match(img.rgb[i] as number, img.rgb[i + 1] as number, img.rgb[i + 2] as number)) {
        x0 = Math.min(x0, x); x1 = Math.max(x1, x + 1); y0 = Math.min(y0, y); y1 = Math.max(y1, y + 1);
      }
    }
  }
  const k = 72 / dpi;
  return { x: x0 * k, y: (img.height - y1) * k, width: (x1 - x0) * k, height: (y1 - y0) * k };
}

/** Form values as pypdf (an independent reader) reads them. */
function pypdfFields(file: string): Record<string, string | null> {
  assert.ok(python, 'Python with pypdf is required (docs/WINDOWS-BUILD.md)');
  const r = spawnSync(python, ['-I', '-c', [
    'import sys, json',
    'from pypdf import PdfReader',
    'f = PdfReader(sys.argv[1]).get_fields() or {}',
    'print(json.dumps({k: (None if v.get("/V") is None else str(v.get("/V"))) for k, v in f.items()}))',
  ].join('\n'), file], { encoding: 'utf8' });
  assert.equal(r.status, 0, `pypdf failed: ${r.stderr}`);
  return JSON.parse(r.stdout) as Record<string, string | null>;
}

/**
 * The element's box once it has stopped changing: the object boxes are rebuilt when an edit is committed, so a single read can
 * fall between the old element going and the new one coming.
 */
async function settledBox(page: Running['window'], selector: string): Promise<{ x: number; y: number; width: number; height: number }> {
  let last = '';
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const b = await page.locator(selector).boundingBox().catch(() => null);
    const key = b ? JSON.stringify(b) : '';
    if (b && key === last) return b;
    last = key;
    await page.waitForTimeout(100);
  }
  throw new Error(`no settled box for ${selector}: last ${last}`);
}

// ---------------------------------------------------------------------------------------------------------------------------

describe('real Electron on Windows: fill in a form, save, restart, reopen', suite, () => {
  let dir: string;
  let run: Running | undefined;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-win-forms-'));
  });
  after(async () => {
    await closeApp(run);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('types into text fields with the keyboard, ticks a box, picks a choice; pypdf and qpdf read the saved values', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const form = doc.getForm();
    form.createTextField('first').addToPage(page, { x: 72, y: 700, width: 200, height: 24 });
    form.createTextField('last').addToPage(page, { x: 72, y: 660, width: 200, height: 24 });
    form.createCheckBox('agree').addToPage(page, { x: 72, y: 620, width: 18, height: 18 });
    const drop = form.createDropdown('country');
    drop.addOptions(['France', 'Japan', 'Peru']);
    drop.addToPage(page, { x: 72, y: 570, width: 150, height: 24 });
    const file = path.join(dir, 'form.pdf');
    fs.writeFileSync(file, await doc.save());

    run = await launch();
    try {
      await capture(run, 'form-fill', async () => {
        const r = run as Running;
        await openFile(r, file, 1);
        if ((await r.window.getByTestId('comment-bar').count()) === 0) await button(r.window, 'Comment').click();
        await button(r.window, 'Fill form').click();
        await r.window.waitForSelector('.pw-formfield');
        assert.equal(await r.window.locator('.pw-formfield').count(), 4);
        // Real mouse click on the field, then real key presses.
        const first = r.window.locator('.pw-formfield[data-field="first"]');
        const fb = (await first.boundingBox())!;
        await r.window.mouse.click(fb.x + 10, fb.y + fb.height / 2);
        await r.window.keyboard.type('Ada Ünal');
        await r.window.keyboard.press('Tab');
        await r.window.waitForFunction(() => (document.activeElement as HTMLElement | null)?.dataset?.field === 'last');
        await r.window.keyboard.type('Lovelace');
        await r.window.keyboard.press('Tab');
        const box = (await r.window.locator('.pw-formfield[data-field="agree"]').boundingBox())!;
        await r.window.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        await r.window.locator('.pw-formfield[data-field="country"]').selectOption('Japan');
        await waitDirty(r.window, true);
        await r.window.waitForTimeout(400);
        await save(r);
        assert.deepEqual(r.problems, []);
      });
    } finally {
      await closeApp(run);
      run = undefined;
    }
    qpdfCheck(file);
    const values = pypdfFields(file);
    assert.equal(values.first, 'Ada Ünal');
    assert.equal(values.last, 'Lovelace');
    assert.equal(values.agree, '/Yes');
    assert.equal(values.country, 'Japan');

    // Restart: the fields show the saved values.
    run = await launch();
    try {
      await capture(run, 'form-reopen', async () => {
        const r = run as Running;
        await openFile(r, file, 1);
        if ((await r.window.getByTestId('comment-bar').count()) === 0) await button(r.window, 'Comment').click();
        await button(r.window, 'Fill form').click();
        await r.window.waitForSelector('.pw-formfield');
        assert.equal(await r.window.locator('.pw-formfield[data-field="first"]').inputValue(), 'Ada Ünal');
        assert.equal(await r.window.locator('.pw-formfield[data-field="last"]').inputValue(), 'Lovelace');
        assert.equal(await r.window.locator('.pw-formfield[data-field="agree"]').isChecked(), true);
        assert.equal(await r.window.locator('.pw-formfield[data-field="country"]').inputValue(), 'Japan');
        assert.deepEqual(r.problems, []);
      });
    } finally {
      await closeApp(run);
      run = undefined;
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------------

describe('real Electron on Windows: move and resize a picture with the mouse', suite, () => {
  let dir: string;
  let run: Running | undefined;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-win-objects-'));
  });
  after(async () => {
    await closeApp(run);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  for (const scale of [1, 1.5]) {
    it(`drags the picture, resizes it from a corner, undo and redo, save; poppler draws it where the screen showed it (device scale ${scale})`, async () => {
      const image = (doc: PDFDocument): PDFRef => {
        const data = new Uint8Array(4 * 4 * 3);
        for (let i = 0; i < 16; i++) data.set([255, 0, 0], i * 3);
        return doc.context.register(doc.context.flateStream(data, { Type: 'XObject', Subtype: 'Image', Width: 4, Height: 4, ColorSpace: 'DeviceRGB', BitsPerComponent: 8 }));
      };
      const file = path.join(dir, `objects-${scale}.pdf`);
      fs.writeFileSync(file, await buildPdf([{ content: 'q 150 0 0 100 100 500 cm /Im1 Do Q BT /F1 12 Tf 72 300 Td (Body text under the picture) Tj ET', fonts: [helvetica()], xobjects: { Im1: image } }]));
      const red = (r: number, g: number, b: number): boolean => r > 200 && g < 60 && b < 60;
      const before0 = inkBox(popplerRender(file, 1, 72), 72, red);
      assert.ok(Math.abs(before0.x - 100) < 1.5 && Math.abs(before0.y - 500) < 1.5, `fixture picture at (100, 500): ${JSON.stringify(before0)}`);

      run = await launch(scale);
      let moved = { dx: 0, dy: 0, dw: 0, dh: 0, pxPerPt: 1 };
      try {
        await capture(run, `object-move-${scale}`, async () => {
          const r = run as Running;
          await openFile(r, file, 1);
          // The whole page on screen, so the mouse can reach the corner after the move.
          await button(r.window, 'Fit page').click();
          await r.window.waitForTimeout(500);
          await button(r.window, 'Edit objects').click();
          const picSel = `${pageSel(1)} .pw-objbox[data-kind="image"]`;
          const pic = r.window.locator(picSel);
          await pic.waitFor({ timeout: 15_000 });
          const b0 = await settledBox(r.window, picSel);
          const viewport = (await r.window.evaluate('({ w: innerWidth, h: innerHeight })')) as { w: number; h: number };
          assert.ok(b0.y + b0.height + 120 < viewport.h, `the picture and room to drag it are on screen: ${JSON.stringify(b0)} in ${JSON.stringify(viewport)}`);
          const pxPerPt = b0.width / 150;
          await r.window.mouse.move(b0.x + b0.width / 2, b0.y + b0.height / 2);
          await r.window.mouse.down();
          await r.window.mouse.move(b0.x + b0.width / 2 + 60, b0.y + b0.height / 2 + 45, { steps: 8 });
          await r.window.mouse.up();
          await waitDirty(r.window, true);
          await r.window.waitForFunction(({ s, x }) => {
            const e = document.querySelector(s);
            return !!e && Math.abs(e.getBoundingClientRect().left - x) < 2;
          }, { s: `${pageSel(1)} .pw-objbox[data-kind="image"]`, x: b0.x + 60 });
          const b1 = await settledBox(r.window, picSel);
          await r.window.waitForFunction((s) => document.querySelectorAll(s).length === 4, `${pageSel(1)} .pw-objbox[data-kind="image"] .pw-objhandle`);
          await r.window.mouse.move(b1.x + b1.width - 1, b1.y + b1.height - 1);
          await r.window.mouse.down();
          await r.window.mouse.move(b1.x + b1.width + 39, b1.y + b1.height + 29, { steps: 8 });
          await r.window.mouse.up();
          await r.window.waitForFunction(({ s, w }) => {
            const e = document.querySelector(s);
            return !!e && e.getBoundingClientRect().width > w + 25;
          }, { s: `${pageSel(1)} .pw-objbox[data-kind="image"]`, w: b1.width });
          const b2 = await settledBox(r.window, picSel);
          // Undo twice puts the picture back; Redo twice moves it again.
          await r.window.keyboard.press('Control+z');
          await r.window.keyboard.press('Control+z');
          await waitDirty(r.window, false);
          await r.window.keyboard.press('Control+y');
          await r.window.keyboard.press('Control+y');
          await waitDirty(r.window, true);
          await save(r);
          moved = { dx: (b2.x - b0.x) / pxPerPt, dy: -(b2.y + b2.height - (b0.y + b0.height)) / pxPerPt, dw: (b2.width - b0.width) / pxPerPt, dh: (b2.height - b0.height) / pxPerPt, pxPerPt };
          assert.deepEqual(r.problems, []);
        });
      } finally {
        await closeApp(run);
        run = undefined;
      }
      qpdfCheck(file);
      const after0 = inkBox(popplerRender(file, 1, 72), 72, red);
      const want = { x: 100 + moved.dx, y: 500 + moved.dy, width: 150 + moved.dw, height: 100 + moved.dh };
      const detail = `poppler draws ${JSON.stringify(after0)}, the screen showed ${JSON.stringify(want)} (${moved.pxPerPt.toFixed(3)} px/pt)`;
      // One rendered pixel at 72 dpi is one point; allow it plus the rounding of the mouse to whole screen pixels.
      const tol = 1.5 + 1 / moved.pxPerPt;
      assert.ok(Math.abs(after0.x - want.x) < tol && Math.abs(after0.y - want.y) < tol, `moved where it was dropped: ${detail}`);
      assert.ok(Math.abs(after0.width - want.width) < tol + 1 && Math.abs(after0.height - want.height) < tol + 1, `resized as dragged: ${detail}`);
      assert.ok(moved.dx > 30 && moved.dw > 15, `the drag really moved and grew it: ${detail}`);
      assert.match(textOf(file, 1), /Body text under the picture/);
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------------

const N = PDFName.of;
const MARK = 'MARKEDWORDS';
async function watermarked(withMark: boolean): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const ctx = doc.context;
  const gs = ctx.register(ctx.obj({ Type: 'ExtGState', ca: 0.25 }));
  for (let i = 0; i < 2; i++) {
    const page = doc.addPage([400, 500]);
    page.node.set(N('Resources'), ctx.obj({ Font: { F1: font.ref }, ExtGState: { GS0: gs } }));
    const body = `BT /F1 12 Tf 30 400 Td (Page ${i + 1} first body line under the mark) Tj 0 -16 Td (second body line of page ${i + 1}) Tj ET`;
    const streams = [ctx.register(ctx.flateStream(body))];
    if (withMark) streams.push(ctx.register(ctx.flateStream(`/Artifact <</Type /Pagination /Subtype /Watermark>> BDC q /GS0 gs 1 0 0 rg BT /F1 40 Tf 0.7071 0.7071 -0.7071 0.7071 60 300 Tm (${MARK}) Tj ET Q EMC`)));
    page.node.set(N('Contents'), ctx.obj(streams));
  }
  return doc.save({ useObjectStreams: false });
}

/** Non-white pixels of a preview canvas, and a fingerprint of its pixels. */
const previewOf = (page: Running['window'], testId: string) =>
  page.evaluate(`(() => {
    const c = document.querySelector('[data-testid="${testId}"]');
    if (!c || c.width < 10) return { w: 0, n: 0, sum: 0 };
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let n = 0, sum = 0;
    for (let i = 0; i < d.length; i += 4) { if (d[i] < 250 || d[i + 1] < 250 || d[i + 2] < 250) n++; sum = (sum + d[i] * 3 + d[i + 1] * 5 + d[i + 2] * 7 + i) % 1000000007; }
    return { w: c.width, n, sum };
  })()`) as Promise<{ w: number; n: number; sum: number }>;

/**
 * Opens Remove watermark and finds the watermark matching `name`. A watermark the file marks as one is ticked to begin with;
 * one that is only probably a watermark is not, and the reader ticks it (with the mouse). The before/after preview must show
 * the page and differ. Then Remove selected, Undo, Redo and Save.
 */
/** Remove watermark starts the click-to-select mode; the document-wide search is its optional "Find watermarks automatically…". */
async function openAutomaticSearch(r: Running): Promise<void> {
  const mode = button(r.window, 'Remove watermark');
  if ((await mode.getAttribute('aria-pressed')) !== 'true') await mode.click();
  await button(r.window, 'Find watermarks automatically…').click();
}

async function removeWatermark(r: Running, name: RegExp, markedInFile: boolean): Promise<void> {
  await openAutomaticSearch(r);
  const dialog = r.window.getByTestId('remove-watermark-dialog');
  const box = dialog.getByRole('checkbox', { name });
  await box.first().waitFor({ timeout: 30_000 });
  assert.equal(await box.first().isChecked(), markedInFile, `the watermark ${name} is ${markedInFile ? '' : 'not '}ticked to begin with`);
  if (!markedInFile) {
    const b = (await box.first().boundingBox())!;
    await r.window.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
    assert.equal(await box.first().isChecked(), true, 'ticked by the reader');
  }
  // The preview draws the page before and after; give it time to render, then compare.
  let before = { w: 0, n: 0, sum: 0 };
  let after = { w: 0, n: 0, sum: 0 };
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    before = await previewOf(r.window, 'wm-before');
    after = await previewOf(r.window, 'wm-after');
    if (before.n > 0 && after.n > 0 && before.sum !== after.sum) break;
    await r.window.waitForTimeout(250);
  }
  assert.ok(before.n > 0, `the "now" preview shows the page (non-white pixels: ${before.n}, width ${before.w})`);
  assert.ok(after.n > 0, `the "after" preview shows the page (non-white pixels: ${after.n}, width ${after.w})`);
  assert.notEqual(before.sum, after.sum, 'the preview after removal differs from the page now');
  await button(r.window, 'Remove selected').click();
  await waitDirty(r.window, true);
  await r.window.keyboard.press('Control+z');
  await waitDirty(r.window, false);
  await r.window.keyboard.press('Control+y');
  await waitDirty(r.window, true);
  await save(r);
}

describe('real Electron on Windows: remove a watermark, save, restart, reopen', suite, () => {
  let dir: string;
  let run: Running | undefined;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-win-wm-'));
  });
  after(async () => {
    await closeApp(run);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('a marked watermark: removed from every page, the body text stays; pdftotext and qpdf agree; gone after a restart', async () => {
    const file = path.join(dir, 'wm.pdf');
    fs.writeFileSync(file, await watermarked(true));
    const clean = path.join(dir, 'clean.pdf');
    fs.writeFileSync(clean, await watermarked(false));
    // The mark is really there: poppler draws the page differently from the clean one and reads more text on it.
    assert.notEqual(popplerRender(file, 1, 72).rgb.compare(popplerRender(clean, 1, 72).rgb), 0, 'the fixture has a visible watermark');
    assert.notEqual(textOf(file, 1), textOf(clean, 1), 'pdftotext reads the watermark letters');
    run = await launch();
    try {
      await capture(run, 'watermark-fixture', async () => {
        const r = run as Running;
        await openFile(r, file, 1);
        await removeWatermark(r, new RegExp(MARK), true);
        assert.deepEqual(r.problems, []);
      });
    } finally {
      await closeApp(run);
      run = undefined;
    }
    qpdfCheck(file);
    for (const p of [1, 2]) {
      const t = textOf(file, p);
      assert.equal(t, textOf(clean, p), `page ${p}: pdftotext reads exactly the text of the clean document`);
      assert.match(t, new RegExp(`Page ${p} first body line under the mark`));
      assert.match(t, new RegExp(`second body line of page ${p}`));
    }
    // The saved file draws exactly like one that never had the watermark (poppler, 72 dpi).
    for (const p of [1, 2]) {
      const a = popplerRender(file, p, 72);
      const b = popplerRender(clean, p, 72);
      assert.equal(a.rgb.compare(b.rgb), 0, `page ${p} renders like the clean document`);
    }
    run = await launch();
    try {
      await capture(run, 'watermark-fixture-reopen', async () => {
        const r = run as Running;
        await openFile(r, file, 1);
        await openAutomaticSearch(r);
        const dialog = r.window.getByTestId('remove-watermark-dialog');
        await dialog.waitFor();
        await r.window.waitForTimeout(1500);
        assert.equal(await dialog.getByRole('checkbox', { name: new RegExp(MARK) }).count(), 0, 'nothing left to remove');
        assert.deepEqual(r.problems, []);
      });
    } finally {
      await closeApp(run);
      run = undefined;
    }
  });
});

describe('real Electron on Windows: Merged2.pdf watermark (a temporary copy)', { ...suite, ...(merged2Skip && !skipReason ? { skip: merged2Skip } : {}) }, () => {
  let dir: string;
  let originalHash = '';
  let run: Running | undefined;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-win-m2wm-'));
    originalHash = sha(merged2);
  });
  after(async () => {
    await closeApp(run);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    assert.equal(sha(merged2), originalHash, 'the original Merged2.pdf was not changed');
  });

  it('the CONFIDENTIAL watermark is removed from all five pages; body text unchanged; page 3 selection still on its lines', async () => {
    const file = path.join(dir, 'm2-wm.pdf');
    fs.copyFileSync(merged2, file);
    const bodyBefore = [1, 2, 3, 4, 5].map((p) => textOf(file, p));
    run = await launch();
    try {
      await capture(run, 'merged2-watermark', async () => {
        const r = run as Running;
        await openFile(r, file, 1);
        await removeWatermark(r, /CONFIDENTIAL/i, false);
        assert.deepEqual(r.problems, []);
      });
    } finally {
      await closeApp(run);
      run = undefined;
    }
    qpdfCheck(file);
    const words = (t: string): string[] => t.split(/\s+/).filter((w) => w.length > 3 && !/^CONFIDENTIAL$/i.test(w));
    for (let p = 1; p <= 5; p++) {
      const t = textOf(file, p);
      assert.ok(!/CONFIDENTIAL/i.test(t), `page ${p}: no CONFIDENTIAL left`);
      // Every longer word of the page is still there, in order (pdftotext may break lines differently once the mark is gone).
      const was = words(bodyBefore[p - 1] as string).join(' ');
      const now = words(t).join(' ');
      assert.equal(now.replace(/\s+/g, ''), was.replace(/\s+/g, '').replace(/CONFIDENTIAL/gi, ''), `page ${p}: the body text is unchanged`);
    }
    run = await launch();
    try {
      await capture(run, 'merged2-watermark-reopen', async () => {
        const r = run as Running;
        await openFile(r, file, 1);
        await button(r.window, 'Fit width').click();
        await r.window.locator('.pw-thumb-host:not([hidden]) .pw-thumb[data-page="3"]').click();
        await r.window.waitForSelector(`${pageSel(3)} .textLayer span`, { timeout: 30_000 });
        await r.window.waitForTimeout(600);
        const lines = (await lineBoxes(r.window, 3)).filter((l) => l.right - l.left > 200);
        assert.ok(lines.length >= 10, `text lines on page 3: ${lines.length}`);
        for (const l of lines.slice(0, 6)) {
          if (l.top < 0 || l.bottom > 740) continue;
          const mid = (l.top + l.bottom) / 2;
          const res = await dragSelect(r.window, { x: l.left + 15, y: mid }, { x: l.right - 15, y: mid }, lines);
          assert.deepEqual(res.selectedLines, [l.index], `one line selected ("${l.text.slice(0, 30)}"): ${res.selectedLines}`);
        }
        assert.deepEqual(r.problems, []);
      });
    } finally {
      await closeApp(run);
      run = undefined;
    }
  });
});
