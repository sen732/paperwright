/**
 * Measuring in the application: real pointer clicks on the page draw a distance, calibrate the scale to a known length, and
 * measure a distance, a perimeter and an area; the values are checked by hand and, after saving, by pikepdf with its own arithmetic.
 * Undo/redo, delete, CSV export and reopening are covered.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import type { Page } from 'playwright';
import { runPython } from '../support/page-render';
import { button, expectDirty, onDisk, openEditorApp, openOnDisk, useHarness, writeDoc } from './editor-app';
import { startHarness, waitForPageRendered, type Harness } from './harness';

let harness: Harness;
before(async () => {
  harness = await startHarness();
  useHarness(harness);
});
after(async () => harness?.close());

async function pagePoint(page: Page, x: number, y: number): Promise<{ x: number; y: number }> {
  const box = await page.locator('.pw-page[data-page="1"]').first().boundingBox();
  assert.ok(box);
  const s = box.width / 612;
  return { x: box.x + x * s, y: box.y + y * s };
}
async function click(page: Page, x: number, y: number, count = 1): Promise<void> {
  // the layer over the page is rebuilt after every edit; wait until it is there
  await page.locator('.pw-page[data-page="1"] .pw-measurelayer:not(.is-busy)').waitFor();
  const p = await pagePoint(page, x, y);
  await page.mouse.click(p.x, p.y, { clickCount: count });
}
async function openBar(page: Page): Promise<void> {
  if ((await page.getByTestId('comment-bar').count()) === 0) await button(page, 'Comment').click();
}
/** A written value is within 1.5% of what the drawn points should give (the pointer lands on whole pixels). */
function near(text: string | undefined, value: number, unit: string): void {
  const m = /^([\d.]+) (.+)$/.exec(text ?? '');
  assert.ok(m, `"${text}" is not a value`);
  assert.equal(m[2], unit);
  assert.ok(Math.abs(Number(m[1]) - value) / value < 0.015, `${text} is not close to ${value} ${unit}`);
}
const rows = (page: Page): Promise<string[]> => page.getByTestId('measure-value').allInnerTexts();

describe('measuring, in the application', () => {
  it('distance, calibration, perimeter and area with the real pointer; undo/redo; save; independent reading; reopen', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-measureui-'));
    const doc = await PDFDocument.create({ updateMetadata: false });
    doc.addPage([612, 792]);
    const file = writeDoc('measure-ui.pdf', new Uint8Array(await doc.save()));
    const { app, page, bridge } = await openEditorApp();
    try {
      await page.setViewportSize({ width: 1500, height: 1300 });
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await openBar(page);
      await button(page, 'Measure').click();
      const panel = page.getByTestId('measure-panel');
      await panel.waitFor();
      await panel.getByTestId('measure-empty').waitFor();

      // distance at the printed size: 300 pt = 4.17 in (live value while moving)
      await click(page, 100, 60);
      const move = await pagePoint(page, 400, 60);
      await page.mouse.move(move.x, move.y);
      await page.waitForFunction(() => /^4\.1\d in/.test(document.querySelector('[data-testid="measure-live"]')?.textContent ?? ''));
      await click(page, 400, 60);
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="measure-row"]').length === 1);
      near((await rows(page))[0], 4.1667, 'in');
      await expectDirty(page, true);

      // calibrate: a 200 pt line that is really 10 ft
      await panel.getByTestId('measure-tool-calibrate').click();
      await click(page, 100, 100);
      await click(page, 300, 100);
      await panel.getByTestId('measure-calibrate-form').waitFor();
      await panel.getByTestId('measure-real').fill('10');
      await panel.getByTestId('measure-real-unit').selectOption('ft');
      await panel.getByTestId('measure-apply').click();
      assert.match(await panel.getByTestId('measure-scale').innerText(), /calibrated, 1 in on the page = 3\.[56]\d* ft/);

      // distance 300 pt -> 15.00 ft
      await click(page, 100, 140);
      await click(page, 400, 140);
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="measure-row"]').length === 2);
      // perimeter: 100 + 100 pt -> 10.00 ft, finished by a double-click
      await panel.getByTestId('measure-tool-perimeter').click();
      await click(page, 100, 180);
      await click(page, 200, 180);
      await click(page, 200, 280, 2);
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="measure-row"]').length === 3);
      // area: 100 x 100 pt -> 25.00 sq ft, finished by Enter
      await panel.getByTestId('measure-tool-area').click();
      for (const [x, y] of [[300, 100], [400, 100], [400, 200], [300, 200]] as const) await click(page, x, y);
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="measure-row"]').length === 4);
      const all = await rows(page);
      near(all[0], 4.1667, 'in');
      near(all[1], 15, 'ft');
      near(all[2], 10, 'ft');
      near(all[3], 25, 'sq ft');

      // undo takes the area back, redo restores it
      await button(page, 'Undo').click();
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="measure-row"]').length === 3);
      await button(page, 'Redo').click();
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="measure-row"]').length === 4);

      // a crossing shape is refused with the reason; nothing is added
      await panel.getByTestId('measure-tool-area').click();
      for (const [x, y] of [[420, 60], [520, 160], [520, 60], [420, 160]] as const) await click(page, x, y);
      await page.keyboard.press('Enter');
      await page.getByTestId('measure-hint').getByText(/cross each other/).waitFor();
      assert.equal((await rows(page)).length, 4);

      // CSV export
      const csv = path.join(dir, 'measurements.csv');
      bridge.nextSave = csv;
      await panel.getByTestId('measure-export').click();
      await page.getByTestId('measure-hint').getByText(/Saved/).waitFor();
      const text = fs.readFileSync(csv, 'utf8');
      assert.match(text, /^Page,Type,Value,Unit,Written/);
      assert.match(text, /1,area,[\d.]+,sq ft,[\d.]+ sq ft/);

      // save; an independent reader recomputes every written number
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const saved = await onDisk(file);
      const f = path.join(dir, 'saved.pdf');
      fs.writeFileSync(f, saved);
      assert.equal(spawnSync('qpdf', ['--check', f]).status, 0);
      const py = runPython(
        `
import pikepdf, sys, json, math
pdf = pikepdf.open(sys.argv[1]); out = []
for a in pdf.pages[0].Annots:
    m = a.Measure; X = float(m.X[0].C)
    v = [float(x) for x in (a.L if str(a.Subtype) == '/Line' else a.Vertices)]; pts = list(zip(v[0::2], v[1::2]))
    if str(a.Subtype) == '/Polygon':
        s = sum(pts[i][0]*pts[(i+1)%len(pts)][1] - pts[(i+1)%len(pts)][0]*pts[i][1] for i in range(len(pts)))
        val = abs(s)/2 * X * X; u = str(m.A[0].U)
    else:
        val = sum(math.dist(pts[i], pts[i+1]) for i in range(len(pts)-1)) * X; u = str(m.D[0].U)
    out.append(f'{val:.2f} {u}')
print(json.dumps(out))
`,
        f,
      );
      assert.equal(py.status, 0, py.stderr);
      assert.deepEqual(JSON.parse(py.stdout), all, 'the numbers written in the file equal an independent recomputation from the stored points');
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }

    // a fresh start lists the same measurements, all consistent; one can be deleted (one undoable edit)
    const second = await openEditorApp();
    try {
      await second.page.setViewportSize({ width: 1500, height: 1300 });
      await openOnDisk(second.page, second.bridge, [file], 1);
      await waitForPageRendered(second.page, 1);
      await openBar(second.page);
      await button(second.page, 'Measure').click();
      await second.page.waitForFunction(() => document.querySelectorAll('[data-testid="measure-row"]').length === 4);
      assert.equal(await second.page.getByTestId('measure-mismatch').count(), 0);
      await second.page.getByTestId('measure-delete').nth(1).click();
      await second.page.waitForFunction(() => document.querySelectorAll('[data-testid="measure-row"]').length === 3);
      const left = await rows(second.page);
      near(left[0], 4.1667, 'in');
      near(left[1], 10, 'ft');
      near(left[2], 25, 'sq ft');
      await button(second.page, 'Undo').click();
      await second.page.waitForFunction(() => document.querySelectorAll('[data-testid="measure-row"]').length === 4);
      assert.deepEqual(second.app.problems, []);
    } finally {
      await second.app.close();
    }
  });
});
