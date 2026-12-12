/**
 * Accessibility, in the application: the report lists problems with severity and place; picture text, a heading level, the
 * language and the reading order are fixed from the dialog; every change is one undoable edit; the saved file, read by pikepdf and
 * pdfinfo, has the changes and the same text and look; a reopened file no longer shows the fixed problems.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { assertValidPdf } from '../support/edit-assertions';
import { taggedDoc } from '../support/accessibility-fixtures';
import { differingPixels, renderPages, runPython } from '../support/page-render';
import { extractedText } from '../support/recovery';
import { button, expectDirty, onDisk, openEditorApp, openOnDisk, useHarness, writeDoc } from './editor-app';
import { startHarness, waitForPageRendered, type Harness } from './harness';

let harness: Harness;
before(async () => {
  harness = await startHarness();
  useHarness(harness);
});
after(async () => harness?.close());

const READ = `
import pikepdf, sys, json
pdf = pikepdf.open(sys.argv[1])
fig, h2, doc = sys.argv[2], sys.argv[3], sys.argv[4]
def find(key):
    n, g = key.split()
    return pdf.get_object((int(n), int(g)))
d = find(doc)
kids = [f'{k.objgen[0]} {k.objgen[1]}' for k in d.K]
fields = [str(x.get('/TU')) for x in pdf.Root.AcroForm.Fields]
print(json.dumps({'tu': fields, 'alt': str(find(fig).get('/Alt')), 'h2': str(find(h2).S), 'lang': str(pdf.Root.get('/Lang')), 'kids': kids}))
`;

describe('Accessibility, in the application', () => {
  it('lists problems, fixes them from the dialog as undoable edits, and the saved file carries the fixes', async () => {
    const f = await taggedDoc({ figureAlt: null, headingSkip: true, lang: null, field: null });
    const file = writeDoc('access.pdf', f.bytes);
    const first = await openEditorApp();
    try {
      const { app, page, bridge } = first;
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      if ((await page.getByTestId('comment-bar').count()) === 0) await button(page, 'Comment').click();
      await button(page, 'Accessibility…').click();
      const dialog = page.getByTestId('accessibility-dialog');
      const issue = (code: string) => dialog.locator(`[data-testid="a11y-issue"][data-code="${code}"]`);
      await issue('figure-no-alt').waitFor();
      assert.equal(await issue('figure-no-alt').getAttribute('data-severity'), 'error');
      assert.match(await issue('figure-no-alt').innerText(), /page 1/);
      await issue('heading-skip').waitFor();
      await issue('no-language').waitFor();
      assert.match(await dialog.getByTestId('a11y-statement').innerText(), /not a PDF\/UA/);
      assert.match(await dialog.innerText(), /Needs a person to check/);
      await expectDirty(page, false);

      // alternative text
      await issue('figure-no-alt').getByLabel('Alternative text').fill('Bar chart: sales rose in every quarter');
      await issue('figure-no-alt').getByRole('button', { name: 'Set text' }).click();
      await issue('figure-no-alt').waitFor({ state: 'detached' });
      // the skipped heading level
      await issue('heading-skip').getByRole('button', { name: 'H2', exact: true }).click();
      await issue('heading-skip').waitFor({ state: 'detached' });
      // a form field without a label
      await issue('field-no-label').waitFor();
      await issue('field-no-label').getByLabel('Field label').fill('Your full name');
      await issue('field-no-label').getByRole('button', { name: 'Set label' }).click();
      await issue('field-no-label').waitFor({ state: 'detached' });
      // the language
      await dialog.getByLabel('Document language').fill('en-US');
      await dialog.getByRole('button', { name: 'Save settings' }).click();
      await issue('no-language').waitFor({ state: 'detached' });
      // reading order: moving a paragraph above the heading is detected as a problem, and moving the heading up undoes it
      await dialog.getByRole('button', { name: 'Move P up' }).first().click();
      await issue('reading-order-suspect').waitFor();
      await dialog.getByRole('button', { name: 'Move H1 up' }).first().click();
      await issue('reading-order-suspect').waitFor({ state: 'detached' });

      await dialog.getByRole('button', { name: 'Close' }).click();
      await expectDirty(page, true);
      for (let i = 0; i < 6; i++) await button(page, 'Undo').click();
      await expectDirty(page, false);
      for (let i = 0; i < 6; i++) await button(page, 'Redo').click();
      await expectDirty(page, true);
      await button(page, 'Save').click();
      await expectDirty(page, false);

      const saved = await onDisk(file);
      await assertValidPdf(saved, 2, 'accessibility');
      const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pw-a11yui-')), 'o.pdf');
      fs.writeFileSync(tmp, saved);
      const read = runPython(READ, tmp, f.keys.figure as string, f.keys.h2 as string, f.keys.document as string);
      assert.equal(read.status, 0, read.stderr);
      const got = JSON.parse(read.stdout) as { alt: string; h2: string; lang: string; kids: string[]; tu: string[] };
      assert.equal(got.alt, 'Bar chart: sales rose in every quarter');
      assert.equal(got.h2, '/H2');
      assert.equal(got.lang, 'en-US');
      assert.deepEqual(got.tu, ['Your full name']);
      assert.equal(got.kids[0], f.keys.h1, 'heading first again');
      assert.match(spawnSync('pdfinfo', [tmp], { encoding: 'utf8' }).stdout, /Tagged:\s+yes/);
      assert.equal(extractedText(saved), extractedText(f.bytes));
      const a = renderPages(f.bytes, 60);
      const b = renderPages(saved, 60);
      a.forEach((x, i) => assert.equal(differingPixels(x, b[i]!), 0, `page ${i + 1} looks the same`));
      assert.deepEqual(app.problems, []);
    } finally {
      await first.app.close();
    }
    // a fresh application: the fixed problems are gone, the report still says what it is not
    const second = await openEditorApp();
    try {
      const { app, page, bridge } = second;
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      if ((await page.getByTestId('comment-bar').count()) === 0) await button(page, 'Comment').click();
      await button(page, 'Accessibility…').click();
      const dialog = page.getByTestId('accessibility-dialog');
      await dialog.getByTestId('a11y-summary').waitFor();
      for (const code of ['figure-no-alt', 'heading-skip', 'no-language', 'field-no-label']) assert.equal(await dialog.locator(`[data-code="${code}"]`).count(), 0, code);
      assert.match(await dialog.getByTestId('a11y-statement').innerText(), /not a PDF\/UA/);
      assert.deepEqual(app.problems, []);
    } finally {
      await second.app.close();
    }
  });
});
