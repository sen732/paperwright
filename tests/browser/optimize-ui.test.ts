/**
 * Optimize…, in the application: choosing a preset shows the new size before anything changes; Optimize applies it as one undoable
 * step; the saved file is smaller, valid (qpdf), and the page still looks right.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { assertValidPdf } from '../support/edit-assertions';
import { withPictures } from '../support/optimize-fixtures';
import { differingPixels, renderPages } from '../support/page-render';
import { extractedText } from '../support/recovery';
import { button, expectDirty, onDisk, openEditorApp, openOnDisk, useHarness, writeDoc } from './editor-app';
import { startHarness, waitForPageRendered, type Harness } from './harness';

let harness: Harness;
before(async () => {
  harness = await startHarness();
  useHarness(harness);
});
after(async () => harness?.close());

describe('Optimize file size, in the application', () => {
  it('shows the size for each preset, applies one as an undoable step, saves a smaller valid file', async () => {
    const src = await withPictures({ copies: 3, size: 1200 });
    const file = writeDoc('optimize.pdf', src);
    const { app, page, bridge } = await openEditorApp();
    try {
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      if ((await page.getByTestId('comment-bar').count()) === 0) await button(page, 'Comment').click();
      await button(page, 'Optimize…').click();
      const dialog = page.getByTestId('optimize-dialog');
      const result = dialog.getByTestId('optimize-result');
      await result.getByText(/smaller/).waitFor();
      const lossless = await result.innerText();
      const losslessText = await result.textContent();
      await dialog.getByLabel('Standard (150 dpi)').check();
      await result.getByText(/smaller/).waitFor();
      // The new preset's size is worked out anew: wait for that result, not the previous preset's that is still shown at first.
      await page.waitForFunction((before) => {
        const t = document.querySelector('[data-testid="optimize-result"]')?.textContent ?? '';
        return /\d+ % smaller/.test(t) && !/Working out/.test(t) && t !== before;
      }, losslessText);
      await result.getByText(/reduced to 150 dpi/).waitFor();
      const standard = await result.innerText();
      const pct = (t: string): number => Number(/(\d+) % smaller/.exec(t)?.[1]);
      assert.ok(pct(standard) > pct(lossless), `${lossless} / ${standard}`);
      assert.match(standard, /reduced to 150 dpi/);
      await expectDirty(page, false);
      await dialog.getByRole('button', { name: 'Optimize', exact: true }).click();
      await expectDirty(page, true);
      await button(page, 'Undo').click();
      await expectDirty(page, false);
      await button(page, 'Redo').click();
      await expectDirty(page, true);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const saved = await onDisk(file);
      await assertValidPdf(saved, 1, 'optimized');
      assert.ok(saved.length < src.length / 4, `${src.length} -> ${saved.length}`);
      const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pw-optui-')), 'o.pdf');
      fs.writeFileSync(f, saved);
      assert.equal(spawnSync('qpdf', ['--check', f], { encoding: 'utf8' }).status, 0);
      assert.equal(extractedText(saved), extractedText(src));
      const a = renderPages(src, 60)[0]!;
      assert.ok(differingPixels(a, renderPages(saved, 60)[0]!, 40) < a.length * 0.03, 'the page still looks the same');
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});
