/**
 * Flatten transparency in the application: the dialog says what it found, the pictures are drawn by the application's own
 * renderer (pdf.js), the saved file has nothing transparent left (pikepdf, qpdf), looks like the original (poppler), keeps its
 * text findable, and Undo / Redo / Save / reopening work.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { assertValidPdf } from '../support/edit-assertions';
import { runPython } from '../support/page-render';
import { extractedText } from '../support/recovery';
import { PIKEPDF_TRANSPARENCY, compare, renderPage, transparencyDoc } from '../support/transparency-fixtures';
import { button, expectDirty, onDisk, openEditorApp, openOnDisk, useHarness, writeDoc } from './editor-app';
import { startHarness, waitForPageRendered, type Harness } from './harness';

let h: Harness;
before(async () => {
  h = await startHarness();
  useHarness(h);
});
after(async () => {
  await h?.close();
});

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-flat-ui-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
let n = 0;
const tmp = (bytes: Uint8Array): string => {
  const f = path.join(dir, `f${n++}.pdf`);
  fs.writeFileSync(f, bytes);
  return f;
};

describe('Flatten transparency, in the application', () => {
  it('shows what it found, flattens with the application renderer, undoes, redoes, saves; the file is clean and looks the same; reopened it has nothing to flatten', async () => {
    const src = await transparencyDoc();
    const file = writeDoc('transparency.pdf', src);
    const first = await openEditorApp();
    try {
      const { app, page, bridge } = first;
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      if ((await page.getByTestId('comment-bar').count()) === 0) await button(page, 'Comment').click();
      await button(page, 'Flatten transparency…').click();
      const dialog = page.getByTestId('transparency-dialog');
      const summary = dialog.getByTestId('transparency-summary');
      await summary.waitFor();
      await page.getByLabel('Resolution').selectOption('150');
      await page.waitForFunction(() => /at 150 dpi/.test(document.querySelector('[data-testid="transparency-summary"]')?.textContent ?? ''));
      const text = await summary.innerText();
      assert.match(text, /8 transparent objects on 2 pages|transparent objects on 2 pages/);
      assert.match(text, /Page 1: 7 objects/);
      assert.match(text, /opacity below 100 %/);
      assert.match(text, /soft mask/);
      assert.match(text, /blend mode/);
      assert.match(await dialog.innerText(), /not a PDF\/A or PDF\/X conformance step/);
      await expectDirty(page, false);

      await dialog.getByTestId('transparency-apply').click();
      await expectDirty(page, true);
      await page.getByTestId('transparency-summary').getByText(/Flattened \d+ region/).waitFor();
      await dialog.getByRole('button', { name: 'Close' }).click();
      await button(page, 'Undo').click();
      await expectDirty(page, false);
      await button(page, 'Redo').click();
      await expectDirty(page, true);
      await button(page, 'Save').click();
      await expectDirty(page, false);

      const saved = await onDisk(file);
      await assertValidPdf(saved, 3, 'flattened in the application');
      const q = spawnSync('qpdf', ['--check', tmp(saved)], { encoding: 'utf8' });
      assert.equal(q.status, 0, q.stdout + q.stderr);
      assert.equal(runPython(PIKEPDF_TRANSPARENCY, tmp(saved)).stdout.trim(), '[]', 'nothing transparent is left in any page resource');
      for (const p of [1, 2, 3]) {
        const c = compare(renderPage(src, p, 150), renderPage(saved, p, 150), 100);
        assert.ok(c.share < 0.0005 && c.mean < 3, `page ${p} looks like the original: ${(c.share * 100).toFixed(3)} % differ, mean ${c.mean.toFixed(2)}`);
      }
      assert.match(extractedText(saved, 1), /Opaque body text one/);
      assert.match(extractedText(saved, 1), /C\s?O\s?N\s?F\s?I\s?D\s?E\s?N\s?T\s?I\s?A\s?L/);
      assert.deepEqual(app.problems, []);
    } finally {
      await first.app.close();
    }
    const second = await openEditorApp();
    try {
      const { app, page, bridge } = second;
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      if ((await page.getByTestId('comment-bar').count()) === 0) await button(page, 'Comment').click();
      await button(page, 'Flatten transparency…').click();
      const dialog = page.getByTestId('transparency-dialog');
      await dialog.getByText(/No transparent painting was found in the page content/).waitFor();
      assert.equal(await dialog.getByTestId('transparency-apply').isDisabled(), true);
      assert.deepEqual(app.problems, []);
    } finally {
      await second.app.close();
    }
  });
});
