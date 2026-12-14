/**
 * Measuring in the real application on Windows with the mouse: distance, zoom change, area, and a page stored with /Rotate 90, at
 * device scale 1 in a maximized window and at device scale 1.5 in a smaller window. The CSV goes through the REAL Windows save
 * dialog (Unicode path with spaces). After Ctrl+S, pikepdf (independent of Paperwright) reads the stored points: they must be the
 * page points that were clicked, mapped into the page's own coordinates by arithmetic written here (for /Rotate 90 a point shown at
 * (u, v) from the top-left is user-space (v, u)), and the written values must equal a recomputation from those points.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { degrees, PDFDocument } from 'pdf-lib';
import { runPython } from '../support/page-render';
import { answerDialog, button, capture, closeApp, launch, openFile, pageSel, qpdfCheck, suite, waitDirty, type Running } from './windows-support';

const windowsOnly = process.platform !== 'win32' ? { skip: 'SKIPPED: drives the native Windows save dialog (Windows only)' } : suite;

type Pt = readonly [number, number];

async function openBar(r: Running): Promise<void> {
  if ((await r.window.getByTestId('comment-bar').count()) === 0) await button(r.window, 'Comment').click();
}

/** Screen point of page point (u, v) measured from the top-left of the page as shown (`shownWidth` points wide). */
async function screenPoint(r: Running, page: number, shownWidth: number, [u, v]: Pt): Promise<{ x: number; y: number }> {
  const box = await r.window.locator(pageSel(page)).boundingBox();
  assert.ok(box, `page ${page} is on screen`);
  const s = box.width / shownWidth;
  return { x: box.x + u * s, y: box.y + v * s };
}

async function clickAt(r: Running, page: number, shownWidth: number, p: Pt, count = 1): Promise<void> {
  await r.window.locator(`${pageSel(page)} .pw-measurelayer:not(.is-busy)`).waitFor({ timeout: 30_000 });
  let s = await screenPoint(r, page, shownWidth, p);
  // A point outside the document area is scrolled to with the mouse wheel over the page, as a person would.
  const area = (await r.window.evaluate(`(() => { const r = document.querySelector('${pageSel(page)}').closest('.pw-page-host')?.getBoundingClientRect() ?? { top: 0, bottom: innerHeight }; return { top: Math.max(r.top, 0), bottom: Math.min(r.bottom, innerHeight) }; })()`)) as { top: number; bottom: number };
  for (let i = 0; i < 20 && (s.y < area.top + 20 || s.y > area.bottom - 20); i++) {
    const mid = (area.top + area.bottom) / 2;
    await r.window.mouse.move(s.x, Math.min(Math.max(s.y, area.top + 30), area.bottom - 30));
    await r.window.mouse.wheel(0, s.y - mid);
    await r.window.waitForTimeout(150);
    s = await screenPoint(r, page, shownWidth, p);
  }
  await r.window.locator(`${pageSel(page)} .pw-measurelayer:not(.is-busy)`).waitFor({ timeout: 30_000 });
  s = await screenPoint(r, page, shownWidth, p);
  await r.window.mouse.click(s.x, s.y, { clickCount: count });
}

const rowCount = (r: Running, n: number): Promise<unknown> =>
  r.window.waitForFunction((c) => document.querySelectorAll('[data-testid="measure-row"]').length === c, n, { timeout: 30_000 });

function near(text: string | undefined, value: number, unit: string, label: string): void {
  const m = /^([\d.]+) (.+)$/.exec(text ?? '');
  assert.ok(m, `${label}: "${text}" is not a value`);
  assert.equal(m[2], unit, label);
  assert.ok(Math.abs(Number(m[1]) - value) / value < 0.015, `${label}: ${text} is not close to ${value} ${unit}`);
}

async function zoomLabel(r: Running): Promise<string> {
  return (await r.window.getByLabel('Zoom level').innerText()).trim();
}

const cases = [
  { scale: 1, window: 'maximized' as const },
  { scale: 1.5, window: { width: 1100, height: 800 } },
];

describe('real Electron on Windows: measuring with the mouse', windowsOnly, () => {
  let dir: string;
  let run: Running | undefined;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-win-measure Größe 测量 '));
  });
  after(async () => {
    await closeApp(run);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  for (const c of cases) {
    it(`distance, zoom, area and a /Rotate 90 page at device scale ${c.scale}, ${typeof c.window === 'string' ? c.window : `${c.window.width}x${c.window.height}`}: stored points are the clicked points`, async () => {
      const file = path.join(dir, `Pläne ${c.scale}.pdf`);
      const doc = await PDFDocument.create({ updateMetadata: false });
      doc.addPage([612, 792]);
      doc.addPage([612, 792]).setRotation(degrees(90));
      fs.writeFileSync(file, await doc.save());
      const csv = path.join(dir, `Messwerte ${c.scale} – values.csv`);
      // what is clicked (page, points shown from the top-left) and what the file must then hold (user space, origin bottom-left)
      const p1a: Pt[] = [[100, 60], [400, 60]];
      const p1b: Pt[] = [[100, 120], [100, 320]];
      const area: Pt[] = [[300, 150], [400, 150], [400, 250], [300, 250]];
      const p2: Pt[] = [[100, 100], [400, 100]];
      const user1 = (p: Pt): Pt => [p[0], 792 - p[1]];
      const user2 = (p: Pt): Pt => [p[1], p[0]]; // /Rotate 90: shown (u, v) is user (v, u)

      run = await launch(c.scale);
      const pid = run.app.process().pid as number;
      let shown: string[] = [];
      try {
        await capture(run, `measure-${c.scale}`, async () => {
          const r = run as Running;
          await r.app.evaluate(({ BrowserWindow }, w) => {
            const win = BrowserWindow.getAllWindows()[0];
            if (!win) return;
            if (w === 'maximized') win.maximize();
            else {
              win.unmaximize();
              win.setSize(w.width, w.height);
            }
          }, c.window);
          await openFile(r, file, 1);
          await openBar(r);
          await button(r.window, 'Measure').click();
          const panel = r.window.getByTestId('measure-panel');
          await panel.getByTestId('measure-empty').waitFor({ timeout: 30_000 });

          await clickAt(r, 1, 612, p1a[0]!);
          await clickAt(r, 1, 612, p1a[1]!);
          await rowCount(r, 1);
          const before = await zoomLabel(r);
          await r.window.locator('button[title^="Zoom out"]').click();
          await r.window.locator('button[title^="Zoom out"]').click();
          await r.window.waitForFunction((b) => document.querySelector('[aria-label="Zoom level"]')?.textContent?.trim() !== b, before);
          await r.window.locator(`${pageSel(1)} canvas`).waitFor();
          await r.window.locator(pageSel(1)).evaluate((el) => el.scrollIntoView({ block: 'start' }));
          await clickAt(r, 1, 612, p1b[0]!);
          await clickAt(r, 1, 612, p1b[1]!);
          await rowCount(r, 2);
          await panel.getByTestId('measure-tool-area').click();
          for (const p of area) await clickAt(r, 1, 612, p);
          await r.window.keyboard.press('Enter');
          await rowCount(r, 3);

          // the turned page: shown 792 wide. Going there straight after a measurement must stay there (regression: the edit
          // appearing put the reader back on page 1, and the clicks meant for page 2 did nothing).
          await r.window.locator(`.pw-thumb-host:not([hidden]) .pw-thumb[data-page="2"]`).click();
          await r.window.waitForTimeout(1500);
          assert.equal(await r.window.getByLabel('Page number').inputValue(), '2', 'going to page 2 straight after measuring stays on page 2');
          await r.window.locator(`${pageSel(2)} canvas`).waitFor({ timeout: 30_000 });
          await r.window.locator(pageSel(2)).evaluate((el) => el.scrollIntoView({ block: 'start' }));
          await panel.getByTestId('measure-tool-distance').click();
          await clickAt(r, 2, 792, p2[0]!);
          const scrolled = (): Promise<number> => r.window.evaluate(() => document.querySelector('.pw-page-host:not([hidden]) .pw-scroller')?.scrollTop ?? -1);
          const top0 = await scrolled();
          await clickAt(r, 2, 792, p2[1]!);
          await rowCount(r, 4);
          await r.window.waitForTimeout(1000);
          const after = await scrolled();
          // regression: every measurement scrolled the view to the top of its page
          assert.ok(Math.abs(after - top0) <= 2, `a measurement keeps the reader's place (scrollTop ${top0}, then ${after})`);
          shown = await r.window.getByTestId('measure-value').allInnerTexts();
          near(shown[0], 300 / 72, 'in', 'distance at the first zoom');
          near(shown[1], 200 / 72, 'in', 'distance after zooming out');
          near(shown[2], 10000 / 5184, 'sq in', 'area after zooming out');
          near(shown[3], 300 / 72, 'in', 'distance on the /Rotate 90 page');

          // CSV through the real Windows save dialog
          const saving = answerDialog(pid, 'Save file', { fileName: csv, timeoutMs: 30_000 });
          await panel.getByTestId('measure-export').click();
          const report = await saving;
          assert.equal(report.code, 0, `the Windows save dialog was answered: ${JSON.stringify(report)}`);
          await r.window.getByTestId('measure-hint').getByText(/Saved/).waitFor({ timeout: 30_000 });

          await r.window.keyboard.press('Control+s');
          await waitDirty(r.window, false);
          assert.deepEqual(r.problems, []);
        });
      } finally {
        await closeApp(run);
        run = undefined;
      }

      const text = fs.readFileSync(csv, 'utf8');
      assert.match(text, /^Page,Type,Value,Unit,Written/);
      assert.equal(text.trim().split(/\r?\n/).length, 5, `a header and four rows: ${text}`);
      assert.match(text, /\n2,distance,/);

      qpdfCheck(file);
      const py = runPython(
        `
import pikepdf, sys, json, math
pdf = pikepdf.open(sys.argv[1]); out = []
for n, page in enumerate(pdf.pages):
    for a in page.get('/Annots', []):
        m = a.Measure; X = float(m.X[0].C)
        v = [float(x) for x in (a.L if str(a.Subtype) == '/Line' else a.Vertices)]; pts = list(zip(v[0::2], v[1::2]))
        if str(a.Subtype) == '/Polygon':
            s = sum(pts[i][0]*pts[(i+1)%len(pts)][1] - pts[(i+1)%len(pts)][0]*pts[i][1] for i in range(len(pts)))
            val = abs(s)/2 * X * X; u = str(m.A[0].U)
        else:
            val = sum(math.dist(pts[i], pts[i+1]) for i in range(len(pts)-1)) * X; u = str(m.D[0].U)
        out.append({'page': n + 1, 'type': str(a.Subtype), 'points': pts, 'value': f'{val:.2f} {u}'})
print(json.dumps(out))
`,
        file,
      );
      assert.equal(py.status, 0, py.stderr);
      const stored = JSON.parse(py.stdout) as Array<{ page: number; type: string; points: Pt[]; value: string }>;
      assert.equal(stored.length, 4, JSON.stringify(stored));
      assert.deepEqual(stored.map((s) => s.value), shown, 'the values shown equal a recomputation from the stored points');
      const expect: Array<{ page: number; points: Pt[] }> = [
        { page: 1, points: p1a.map(user1) },
        { page: 1, points: p1b.map(user1) },
        { page: 1, points: area.map(user1) },
        { page: 2, points: p2.map(user2) },
      ];
      // the pointer lands on whole device pixels: allow 1.5 points
      for (const [i, e] of expect.entries()) {
        const s = stored[i]!;
        assert.equal(s.page, e.page);
        assert.equal(s.points.length, e.points.length, `measurement ${i + 1}: ${JSON.stringify(s)}`);
        e.points.forEach((p, k) => {
          const q = s.points[k]!;
          assert.ok(Math.hypot(q[0] - p[0], q[1] - p[1]) <= 1.5, `measurement ${i + 1} point ${k + 1}: stored ${JSON.stringify(q)}, clicked ${JSON.stringify(p)} (scale ${c.scale})`);
        });
      }

      // a restarted application reads them back, consistent
      run = await launch(c.scale);
      try {
        await capture(run, `measure-reopen-${c.scale}`, async () => {
          const r = run as Running;
          await openFile(r, file, 1);
          await openBar(r);
          await button(r.window, 'Measure').click();
          await rowCount(r, 4);
          assert.equal(await r.window.getByTestId('measure-mismatch').count(), 0);
          assert.deepEqual(r.problems, []);
        });
      } finally {
        await closeApp(run);
        run = undefined;
      }
    });
  }
});
