/**
 * PDF/A, in the application: the dialog lists findings with severity; preparation steps are undoable edits; the saved file (read by
 * pikepdf, qpdf, pdfinfo) has the file identifier, the agreeing XMP and the output intent, looks the same, and carries no PDF/A
 * identification: the dialog says it is not a conformance result.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { assertValidPdf } from '../support/edit-assertions';
import { differingPixels, renderPages, runPython } from '../support/page-render';
import { pdfaDefective } from '../support/pdfa-fixtures';
import { extractedText } from '../support/recovery';
import { button, expectDirty, onDisk, openEditorApp, openOnDisk, useHarness, writeDoc } from './editor-app';
import { startHarness, waitForPageRendered, type Harness } from './harness';

let harness: Harness;
before(async () => {
  harness = await startHarness();
  useHarness(harness);
});
after(async () => harness?.close());

describe('PDF/A, in the application', () => {
  it('lists the findings, prepares the file in undoable steps, and the saved file has no PDF/A identification', async () => {
    const src = await pdfaDefective({ javascript: true, launch: true, field: true });
    const file = writeDoc('pdfa.pdf', src);
    const first = await openEditorApp();
    try {
      const { app, page, bridge } = first;
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      if ((await page.getByTestId('comment-bar').count()) === 0) await button(page, 'Comment').click();
      await button(page, 'PDF/A…').click();
      const dialog = page.getByTestId('pdfa-dialog');
      const finding = (code: string) => dialog.locator(`[data-testid="pdfa-finding"][data-code="${code}"]`).first();
      const gone = (code: string) => page.waitForFunction((c) => document.querySelectorAll(`[data-testid="pdfa-finding"][data-code="${c}"]`).length === 0, code);
      await finding('no-xmp').waitFor();
      assert.equal(await finding('font-not-embedded').getAttribute('data-severity'), 'error');
      assert.match(await dialog.getByTestId('pdfa-statement').innerText(), /never says a file is PDF\/A/);
      await expectDirty(page, false);

      await dialog.getByRole('button', { name: 'Prepare what can be prepared safely' }).click();
      await gone('no-xmp');
      await gone('no-file-id');
      await gone('annotation-print-flag');
      await finding('forbidden-action').waitFor();
      await finding('forbidden-action').getByRole('button', { name: 'Remove forbidden actions' }).click();
      await gone('forbidden-action');
      await gone('javascript');
      await finding('device-colour-no-intent').getByRole('button', { name: 'Add sRGB output intent' }).click();
      await gone('device-colour-no-intent');
      // what Paperwright cannot do stays reported
      assert.ok((await finding('font-not-embedded').count()) === 1);
      await dialog.getByRole('button', { name: 'Close' }).click();
      await expectDirty(page, true);

      // each step is one undo
      // (a click while the step before is still being shown does nothing, so what counts is the number of clicks until nothing is left)
      const all = async (name: 'Undo' | 'Redo', back: 'Undo' | 'Redo'): Promise<number> => {
        for (let clicks = 0; ; clicks++) {
          await page.waitForFunction((names) => [...document.querySelectorAll('button')].some((b) => !b.disabled && names.includes(b.textContent ?? '')), [name, back]);
          if (await button(page, name).isDisabled()) return clicks;
          assert.ok(clicks < 20, `${name} never ends`);
          await button(page, name).click();
          await page.waitForTimeout(150);
        }
      };
      assert.ok((await all('Undo', 'Redo')) >= 5, 'metadata, identifier, annotation flags, actions and output intent');
      await expectDirty(page, false);
      assert.ok((await all('Redo', 'Undo')) >= 5);
      await expectDirty(page, true);
      await button(page, 'Save').click();
      await expectDirty(page, false);

      const saved = await onDisk(file);
      await assertValidPdf(saved, 1, 'pdfa');
      const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pw-pdfaui-')), 'o.pdf');
      fs.writeFileSync(tmp, saved);
      assert.equal(spawnSync('qpdf', ['--check', tmp]).status, 0);
      const r = runPython("import pikepdf,sys\npdf=pikepdf.open(sys.argv[1])\nraw=open(sys.argv[1],'rb').read()\nprint(int('/ID' in pdf.trailer), [str(o.S) for o in pdf.Root.get('/OutputIntents',[])], int(b'pdfaid' in raw), int(b'/Launch' in raw), int(b'/JavaScript' in raw))", tmp);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout.trim(), "1 ['/GTS_PDFA1'] 0 0 0");
      assert.match(spawnSync('pdfinfo', ['-meta', tmp], { encoding: 'utf8' }).stdout, /Quarterly report/);
      assert.equal(extractedText(saved), extractedText(src));
      assert.equal(differingPixels(renderPages(src, 60)[0] as Buffer, renderPages(saved, 60)[0] as Buffer), 0, 'the page looks the same');
      assert.deepEqual(app.problems, []);
    } finally {
      await first.app.close();
    }
  });
});
