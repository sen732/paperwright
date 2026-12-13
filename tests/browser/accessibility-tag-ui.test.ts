/**
 * Tagging an untagged document from the application: one click builds tags, links and fields are tagged, the picture is given
 * alternative text, every change is one undoable edit, and the saved file (read by pikepdf, qpdf, pdfinfo, poppler) has the
 * structure while looking exactly as before.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { assertValidPdf } from '../support/edit-assertions';
import { differingPixels, renderPages, runPython } from '../support/page-render';
import { PIKE, type Pike } from '../support/pike-tags';
import { extractedText } from '../support/recovery';
import { untaggedDoc } from '../support/untagged-fixtures';
import { button, expectDirty, onDisk, openEditorApp, openOnDisk, useHarness, writeDoc } from './editor-app';
import { startHarness, waitForPageRendered, type Harness } from './harness';

let harness: Harness;
before(async () => {
  harness = await startHarness();
  useHarness(harness);
});
after(async () => harness?.close());

describe('Tagging, in the application', () => {
  it('tags an untagged document, gives the picture its text, and the saved file is tagged and looks the same', async () => {
    const src = await untaggedDoc({ link: true, field: true });
    const file = writeDoc('untagged.pdf', src);
    const first = await openEditorApp();
    try {
      const { app, page, bridge } = first;
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      if ((await page.getByTestId('comment-bar').count()) === 0) await button(page, 'Comment').click();
      await button(page, 'Accessibility…').click();
      const dialog = page.getByTestId('accessibility-dialog');
      const issue = (code: string) => dialog.locator(`[data-testid="a11y-issue"][data-code="${code}"]`);
      await issue('not-tagged').waitFor();
      assert.match(await dialog.getByTestId('a11y-summary').innerText(), /Not tagged/);
      await dialog.getByLabel('Guess headings from type size').check();
      await dialog.getByRole('button', { name: 'Tag the document' }).click();
      await issue('not-tagged').waitFor({ state: 'detached' });
      assert.match(await dialog.getByTestId('a11y-summary').innerText(), /^Tagged/);
      await expectDirty(page, true);
      assert.ok((await dialog.locator('[data-testid="a11y-tag"][data-role="H1"]').count()) === 1, 'the large title became a heading');
      assert.equal(await dialog.locator('[data-testid="a11y-tag"][data-role="Link"]').count(), 1);
      await issue('figure-no-alt').waitFor();
      await issue('figure-no-alt').getByLabel('Alternative text').fill('A small test picture');
      await issue('figure-no-alt').getByRole('button', { name: 'Set text' }).click();
      await issue('figure-no-alt').waitFor({ state: 'detached' });
      await dialog.getByRole('button', { name: 'Close' }).click();

      await button(page, 'Undo').click();
      await button(page, 'Undo').click();
      await expectDirty(page, false);
      await button(page, 'Redo').click();
      await button(page, 'Redo').click();
      await expectDirty(page, true);
      await button(page, 'Save').click();
      await expectDirty(page, false);

      const saved = await onDisk(file);
      await assertValidPdf(saved, 1, 'tagged');
      const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pw-tagui-')), 'o.pdf');
      fs.writeFileSync(tmp, saved);
      assert.equal(spawnSync('qpdf', ['--check', tmp]).status, 0);
      const r = runPython(PIKE, tmp);
      assert.equal(r.status, 0, r.stderr);
      const p = JSON.parse(r.stdout) as Pike;
      assert.deepEqual(p.bad, []);
      assert.equal(p.roles.H1, 1);
      assert.equal(p.roles.Figure, 1);
      assert.equal(p.roles.Link, 1);
      assert.equal(p.roles.Form, 1);
      assert.ok(Object.values(p.alt).includes('A small test picture'));
      assert.match(spawnSync('pdfinfo', [tmp], { encoding: 'utf8' }).stdout, /Tagged:\s+yes/);
      assert.equal(extractedText(saved), extractedText(src));
      const a = renderPages(src, 60);
      const b = renderPages(saved, 60);
      assert.equal(differingPixels(a[0] as Buffer, b[0] as Buffer), 0, 'the page looks exactly as before');
      assert.deepEqual(app.problems, []);
    } finally {
      await first.app.close();
    }
  });
});
