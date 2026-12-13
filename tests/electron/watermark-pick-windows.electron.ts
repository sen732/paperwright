/**
 * Remove a watermark by clicking it, in the real Electron application on Windows, on a temporary copy of the owner's Merged2.pdf
 * (PAPERWRIGHT_MERGED2; skipped with a reason without it). Its CONFIDENTIAL watermark is 72 pt text turned 45° about the page
 * centre on all five pages, drawn over the body text (page 2 is shown turned 180°).
 *
 * At display scale 1 and 1.5: "Remove watermark" starts click-to-select at once (no document search, no "Looking for
 * watermarks…"); hovering a letter of the watermark draws a turned outline; clicking selects it (choosing it from the list of
 * objects under the pointer if body text is on top); the live preview is drawn and differs from the page; "Matching in the whole
 * document" finds it on all five pages; Remove, Undo, Redo, Save. The saved file is checked by tools that share no code with
 * Paperwright: qpdf (structure, and the decompressed bytes hold no CONFIDENTIAL), poppler pdftotext (no CONFIDENTIAL; every
 * longer body word of every page unchanged and in order). A restarted application finds nothing to select there any more.
 * The original's SHA-256 is checked before and after.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { button, capture, closeApp, findTool, launch, merged2, merged2Skip, openFile, pageSel, qpdf, qpdfCheck, sha, skipReason, suite, textOf, waitDirty, type Running } from './windows-support';

/** Merged2 draws the mark as `<434F4E464944454E5449414C> Tj` (hex for CONFIDENTIAL) after a 45° `cm` about the page centre. */
const holdsMark = (raw: Buffer): boolean => {
  const t = raw.toString('latin1');
  return /434F4E464944454E5449414C/i.test(t) || t.includes('CONFIDENTIAL) Tj') || t.includes('0.7071 0.7071 -0.7071 0.7071 306 396 cm');
};
const python = findTool('python3') ?? findTool('python');
/** Pages (from 1) on which pypdf finds CONFIDENTIAL drawn as text: independent of Paperwright and of pdftotext's layout. */
function markPages(file: string): number[] {
  assert.ok(python, 'python with pypdf is required (docs/WINDOWS-BUILD.md)');
  const code = 'import sys\nfrom pypdf import PdfReader\nout=[]\nfor i,p in enumerate(PdfReader(sys.argv[1]).pages):\n    seen=[]\n    p.extract_text(visitor_text=lambda t,*a: seen.append(t))\n    if any("CONFIDENTIAL" in t for t in seen): out.append(i+1)\nprint(out)';
  const r = spawnSync(python, ['-c', code, file], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as number[];
}
const panel = (r: Running) => r.window.getByTestId('wm-pick-panel');
const layers = (r: Running) => r.window.locator('.pw-page-host:not([hidden]) .pw-wmlayer');
const hoverPolys = (r: Running) => r.window.locator('.pw-page-host:not([hidden]) .pw-wm-hover');
const selectedPolys = (r: Running) => r.window.locator('.pw-page-host:not([hidden]) .pw-wm-selected');
const selectedText = async (r: Running): Promise<string> => {
  const list = panel(r).locator('.pw-wm-selected-list');
  return (await list.count()) > 0 ? list.innerText() : '';
};

async function until(r: Running, check: () => Promise<boolean>, what: string, ms = 20_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await r.window.waitForTimeout(100);
  }
  const notices = await r.window.locator('.pw-notice').allTextContents().catch(() => []);
  assert.fail(`timed out waiting for ${what}; notices: ${JSON.stringify(notices)}`);
}

/** A point on the watermark's glyphs, in page points: `u` along its baseline from its centre, `v` up from the baseline. */
const onMark = (u: number, v: number): [number, number] => [306 + 0.7071 * u - 0.7071 * (v - 25.2), 396 + 0.7071 * u + 0.7071 * (v - 25.2)];

/** Screen point of a page point on page 1 (612 × 792, shown upright); asserts it is inside the window. */
async function screenAt(r: Running, x: number, y: number): Promise<{ x: number; y: number }> {
  const box = await r.window.locator(pageSel(1)).boundingBox();
  assert.ok(box, 'page 1 is shown');
  const s = box.width / 612;
  const p = { x: box.x + x * s, y: box.y + (792 - y) * s };
  const view = (await r.window.evaluate('({ w: innerWidth, h: innerHeight })')) as { w: number; h: number };
  assert.ok(p.x > 0 && p.y > 0 && p.x < view.w && p.y < view.h, `the point is on screen: ${JSON.stringify(p)} in ${JSON.stringify(view)}`);
  return p;
}

/** Pixels that differ between the page's own canvas and the live preview canvas (both drawn at the same size). */
const previewDiff = (r: Running) =>
  r.window.evaluate(`(() => {
    const host = document.querySelector('.pw-page-host:not([hidden]) .pw-page[data-page="1"]');
    const page = host && host.querySelector('canvas:not(.pw-wm-preview):not([data-testid="wm-live-preview"])');
    const prev = document.querySelector('[data-testid="wm-live-preview"]');
    if (!page || !prev || prev.width === 0 || page.width === 0) return { ready: false, diff: 0, size: '' };
    const w = Math.min(page.width, prev.width), h = Math.min(page.height, prev.height);
    const a = page.getContext('2d').getImageData(0, 0, w, h).data, b = prev.getContext('2d').getImageData(0, 0, w, h).data;
    let diff = 0, ink = 0;
    for (let i = 0; i < a.length; i += 4) {
      if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > 30) diff++;
      if (b[i] + b[i + 1] + b[i + 2] < 600) ink++;
    }
    return { ready: true, diff, ink, size: page.width + 'x' + page.height + ' / ' + prev.width + 'x' + prev.height };
  })()`) as Promise<{ ready: boolean; diff: number; ink?: number; size: string }>;

/** Clicks the watermark at a letter; if body text is on top there, chooses the watermark from the list under the pointer. */
async function pickMark(r: Running, at: { x: number; y: number }): Promise<void> {
  await r.window.mouse.click(at.x, at.y);
  await until(r, async () => (await selectedPolys(r).count()) > 0 || (await r.window.getByTestId('wm-stack').count()) > 0, 'a selection');
  if (!/CONFIDENTIAL/.test(await selectedText(r))) {
    const stack = r.window.getByTestId('wm-stack');
    await stack.waitFor({ timeout: 5_000 });
    await stack.getByRole('button', { name: /CONFIDENTIAL/ }).first().click();
  }
  await until(r, async () => /CONFIDENTIAL/.test(await selectedText(r)), 'CONFIDENTIAL to be the selection');
}

describe('real Electron on Windows: remove the Merged2.pdf watermark by clicking it (a temporary copy)', { ...suite, ...(merged2Skip && !skipReason ? { skip: merged2Skip } : {}) }, () => {
  let dir: string;
  let originalHash = '';
  let run: Running | undefined;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-win-wmpick-'));
    originalHash = sha(merged2);
  });
  after(async () => {
    await closeApp(run);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    assert.equal(sha(merged2), originalHash, 'the original Merged2.pdf was not changed');
  });

  for (const scale of [1, 1.5]) {
    it(`display scale ${scale}: hover outline turned with the text, click selects, live preview, remove matching in document, undo/redo, save, reopen`, async () => {
      const file = path.join(dir, `m2-pick-${scale}.pdf`);
      fs.copyFileSync(merged2, file);
      const bodyBefore = [1, 2, 3, 4, 5].map((p) => textOf(file, p));
      const issues: string[] = [];
      assert.deepEqual(markPages(file), [1, 2, 3, 4, 5], 'pypdf finds the watermark on every page of the copy');
      // pdftotext breaks the turned watermark into scattered letters; its letters are all there before removal
      assert.ok(bodyBefore.every((t) => [...'CONFIDENTIAL'].every((c) => t.includes(c))), 'the copy has text to remove on every page');
      const rawBefore = path.join(dir, `raw-before-${scale}.pdf`);
      spawnSync(qpdf as string, ['--stream-data=uncompress', '--decode-level=all', file, rawBefore]);
      assert.ok(holdsMark(fs.readFileSync(rawBefore)), 'the decompressed copy holds the watermark drawing before removal');
      run = await launch(scale);
      try {
        await capture(run, `wm-pick-${scale}`, async () => {
          const r = run as Running;
          await openFile(r, file, 1);
          await button(r.window, 'Fit page').click();
          await r.window.waitForSelector(`${pageSel(1)} canvas`, { timeout: 30_000 });
          await r.window.waitForTimeout(500);

          await button(r.window, 'Remove watermark').click();
          await panel(r).waitFor({ timeout: 10_000 });
          await until(r, async () => (await layers(r).count()) > 0, 'the selection layer');
          assert.equal(await r.window.getByTestId('remove-watermark-dialog').count(), 0, 'no dialog opens');
          assert.ok(!(await r.window.locator('body').innerText()).includes('Looking for watermarks'), 'nothing is searched');
          assert.equal(await button(r.window, 'Find watermarks automatically…').count(), 1, 'the automatic search is offered as an option');

          // the "D" of CONFIDENTIAL (the sixth letter), halfway up the capitals
          const [px, py] = onMark(-40, 25);
          const p = await screenAt(r, px, py);
          await r.window.mouse.move(p.x - 20, p.y - 20);
          await r.window.mouse.move(p.x, p.y, { steps: 4 });
          await until(r, async () => (await hoverPolys(r).count()) >= 1, 'a hover outline');
          const outlines = await hoverPolys(r).evaluateAll((els) => els.map((e) => e.getAttribute('points') ?? ''));
          const turned = outlines.some((o) => {
            const pts = o.trim().split(/\s+/).map((s) => s.split(',').map(Number) as [number, number]);
            return pts.length === 4 && Math.abs(pts[0]![0] - pts[1]![0]) > 5 && Math.abs(pts[0]![1] - pts[1]![1]) > 5;
          });

          await pickMark(r, p);
          const listed = await selectedText(r);
          assert.match(listed, /turned 45°/, `the selection is described as turned: ${listed}`);
          // the outline under the pointer was the watermark's, turned with it, unless body text was on top there
          const hoveredBody = !turned;
          if (hoveredBody) assert.ok((await r.window.getByTestId('wm-stack').count()) > 0, `the outline was not turned (${JSON.stringify(outlines)}), so body text must have been on top there`);
          const sel = await selectedPolys(r).evaluateAll((els) => els.map((e) => e.getAttribute('points') ?? ''));
          assert.ok(sel.some((o) => {
            const pts = o.trim().split(/\s+/).map((s) => s.split(',').map(Number) as [number, number]);
            return pts.length === 4 && Math.abs(pts[0]![0] - pts[1]![0]) > 5 && Math.abs(pts[0]![1] - pts[1]![1]) > 5;
          }), `the selection outline is turned with the text: ${JSON.stringify(sel)}`);

          await r.window.getByTestId('wm-live-preview').waitFor({ state: 'attached', timeout: 20_000 });
          let pv = await previewDiff(r);
          const deadline = Date.now() + 20_000;
          while (Date.now() < deadline && !(pv.ready && pv.diff > 500)) {
            await r.window.waitForTimeout(250);
            pv = await previewDiff(r);
          }
          assert.ok(pv.ready && pv.diff > 500 && (pv.ink ?? 0) > 1000, `the live preview is drawn (with the body text) and differs from the page: ${JSON.stringify(pv)}`);
          await waitDirty(r.window, false);

          // Merged2 draws the mark six times: twice on page 1, once on each other page (page 2 is stored turned 180° with the
          // mark turned back, so it looks the same). All six are the same watermark. A wrong count is recorded and the test goes on,
          // so one run shows what the removal then leaves behind; it fails at the end.
          const counted = await until(r, async () => /Matching in the whole document \(\d+ on \d+ pages?\)/.test(await panel(r).innerText()), 'the document-wide count', 30_000)
            .then(async () => /Matching in the whole document \((\d+ on \d+ pages?)\)/.exec(await panel(r).innerText())![1]!);
          if (counted !== '6 on 5 pages') issues.push(`Matching in the whole document found ${counted}, not 6 on 5 pages`);
          await panel(r).getByRole('radio', { name: /Matching in the whole document/ }).check();
          await button(r.window, 'Remove matching in document').click();
          await waitDirty(r.window, true);
          await until(r, async () => (await selectedPolys(r).count()) === 0, 'the selection to clear');

          await button(r.window, 'Undo').click();
          await waitDirty(r.window, false);
          await button(r.window, 'Redo').click();
          await waitDirty(r.window, true);
          await button(r.window, 'Save').click();
          await waitDirty(r.window, false);
          assert.deepEqual(r.problems, []);
        });
      } finally {
        await closeApp(run);
        run = undefined;
      }

      qpdfCheck(file);
      const left = markPages(file);
      if (left.length > 0) issues.push(`the watermark is still drawn on page(s) ${left.join(', ')} of the saved file`);
      assert.deepEqual(issues, [], 'what the removal left');
      const raw = path.join(dir, `raw-${scale}.pdf`);
      const q = spawnSync(qpdf as string, ['--stream-data=uncompress', '--decode-level=all', file, raw], { encoding: 'utf8' });
      assert.ok(q.status === 0 || q.status === 3, q.stderr);
      assert.ok(!holdsMark(fs.readFileSync(raw)), 'the watermark drawing is gone from the file, not covered over');
      const words = (t: string): string => t.split(/\s+/).filter((w) => w.length > 3 && !/^CONFIDENTIAL$/i.test(w)).join('');
      for (let n = 1; n <= 5; n++) {
        const t = textOf(file, n);
        assert.ok(!/CONFIDENTIAL/i.test(t), `page ${n}: no CONFIDENTIAL left`);
        assert.equal(words(t), words(bodyBefore[n - 1]!).replace(/CONFIDENTIAL/gi, ''), `page ${n}: every body word is still there, in order`);
      }

      run = await launch(scale);
      try {
        await capture(run, `wm-pick-${scale}-reopen`, async () => {
          const r = run as Running;
          await openFile(r, file, 1);
          await button(r.window, 'Fit page').click();
          await r.window.waitForSelector(`${pageSel(1)} canvas`, { timeout: 30_000 });
          await r.window.waitForTimeout(500);
          await button(r.window, 'Remove watermark').click();
          await panel(r).waitFor({ timeout: 10_000 });
          await until(r, async () => (await layers(r).count()) > 0, 'the selection layer');
          const [px, py] = onMark(-40, 25);
          const p = await screenAt(r, px, py);
          await r.window.mouse.click(p.x, p.y);
          await r.window.waitForTimeout(500);
          assert.ok(!/CONFIDENTIAL/.test(await selectedText(r)), 'nothing called CONFIDENTIAL is selected');
          const stack = r.window.getByTestId('wm-stack');
          if ((await stack.count()) > 0) assert.ok(!/CONFIDENTIAL/.test(await stack.innerText()), 'nor offered under the pointer');
          assert.deepEqual(r.problems, []);
        });
      } finally {
        await closeApp(run);
        run = undefined;
      }
    });
  }
});
