/**
 * Preflight and print production, in the application: findings with severity and page, profile-dependent severity, trim/bleed,
 * printer marks, output intent from a real ICC profile, trapped flag; every change is one undoable edit; the saved file, read
 * by pikepdf, qpdf and poppler, has the boxes, the profile (byte for byte) and the marks, and says nothing about PDF/X.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { assertValidPdf } from '../support/edit-assertions';
import { fograProfile, printDoc } from '../support/print-fixtures';
import { runPython } from '../support/page-render';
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
import pikepdf, sys, json, hashlib
pdf = pikepdf.open(sys.argv[1])
p = pdf.pages[0]
def box(k):
    v = p.get(k)
    return [round(float(x), 2) for x in v] if v is not None else None
oi = pdf.Root.get('/OutputIntents')
print(json.dumps({'media': box('/MediaBox'), 'trim': box('/TrimBox'), 'bleed': box('/BleedBox'),
  'intent': str(oi[0].S) if oi else None, 'sha': hashlib.sha256(oi[0].DestOutputProfile.read_bytes()).hexdigest() if oi else None,
  'trapped': str(pdf.docinfo.get('/Trapped')), 'pdfx': str(pdf.docinfo.get('/GTS_PDFXVersion')),
  'reg': '/PWReg' in p.Resources.get('/ColorSpace', {})}))
`;

describe('Preflight, in the application', () => {
  it('reports findings per profile, prepares the file for print as undoable edits, and the saved file carries them', async () => {
    const fogra = fograProfile();
    assert.ok(fogra, 'the TeX Live colour profiles are installed');
    const profilePath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pw-icc-')), 'FOGRA39L_coated.icc');
    fs.writeFileSync(profilePath, fogra);
    const src = await printDoc({ rgb: true, lowResImage: true, transparency: true, title: null });
    const file = writeDoc('preflight.pdf', src);
    const first = await openEditorApp();
    try {
      const { app, page, bridge } = first;
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      if ((await page.getByTestId('comment-bar').count()) === 0) await button(page, 'Comment').click();
      await button(page, 'Preflight…').click();
      const dialog = page.getByTestId('preflight-dialog');
      const finding = (code: string) => dialog.locator(`[data-testid="pf-finding"][data-code="${code}"]`);
      await finding('no-trim-box').waitFor();
      assert.equal(await finding('rgb-colour').first().getAttribute('data-severity'), 'warning');
      assert.equal(await finding('font-not-embedded').getAttribute('data-severity'), 'error');
      assert.equal(await finding('image-resolution-low').first().getAttribute('data-severity'), 'error');
      assert.match(await finding('image-resolution-low').first().innerText(), /page 1/);
      assert.match(await dialog.getByTestId('pf-statement').innerText(), /not a PDF\/X or PDF\/A conformance result/);
      await dialog.getByLabel('Preflight profile').selectOption('pdfx1a');
      await page.waitForFunction(() => document.querySelector('[data-testid="pf-finding"][data-code="rgb-colour"]')?.getAttribute('data-severity') === 'error');
      assert.equal(await finding('transparency').getAttribute('data-severity'), 'error');
      assert.equal(await finding('no-pdfx-identification').getAttribute('data-severity'), 'warning');
      // one step prepares what changes nothing visible; the rest is named with its tool; and it can be undone
      assert.equal(await dialog.getByLabel('Document title').inputValue(), 'preflight');
      await dialog.getByRole('button', { name: 'Prepare for PDF/X' }).click();
      await dialog.getByTestId('pf-prepare').waitFor({ state: 'detached' });
      for (const code of ['no-title', 'trapped-unset', 'no-trim-box', 'no-file-id']) assert.equal(await finding(code).count(), 0, code);
      assert.equal(await finding('no-pdfx-identification').count(), 1, 'the identification is never written');
      assert.match(await finding('rgb-colour').first().innerText(), /Colour to CMYK/);
      await dialog.getByRole('button', { name: 'Close' }).click();
      await expectDirty(page, true);
      await button(page, 'Undo').click();
      await expectDirty(page, false);
      await button(page, 'Preflight…').click();
      await dialog.getByLabel('Preflight profile').selectOption('pdfx1a');
      await finding('no-title').waitFor();
      await dialog.getByLabel('Preflight profile').selectOption('print');
      await page.waitForFunction(() => document.querySelector('[data-testid="pf-finding"][data-code="rgb-colour"]')?.getAttribute('data-severity') === 'warning');
      await expectDirty(page, false);

      // trim, then bleed (the page is made larger), then marks
      await dialog.getByTestId('pf-bleed').locator('summary').click();
      await dialog.getByRole('button', { name: 'Set trim box' }).click();
      await finding('no-trim-box').waitFor({ state: 'detached' });
      await finding('no-bleed-box').waitFor();
      await dialog.getByLabel('Bleed', { exact: true }).fill('3');
      await dialog.getByRole('button', { name: 'Define bleed' }).click();
      await finding('no-bleed-box').waitFor({ state: 'detached' });
      assert.equal(await finding('bleed-small').count(), 0, 'a 3 mm bleed is enough');
      await dialog.getByTestId('pf-marks').locator('summary').click();
      await dialog.getByRole('button', { name: 'Add marks' }).click();
      await page.waitForFunction(() => /Printer marks added/.test(document.querySelector('[data-testid="pf-message"]')?.textContent ?? ''));

      // output intent from a real profile
      await dialog.getByTestId('pf-intent').locator('summary').click();
      await dialog.getByLabel('ICC profile').setInputFiles(profilePath);
      await page.waitForFunction(() => (document.querySelector('[aria-label="Output condition identifier"]') as HTMLInputElement | null)?.value === 'FOGRA39L_coated');
      await finding('no-output-intent').waitFor();
      await dialog.getByRole('button', { name: 'Record output intent' }).click();
      await finding('no-output-intent').waitFor({ state: 'detached' });
      await dialog.getByTestId('pf-trapped').locator('summary').click();
      await dialog.getByRole('button', { name: 'Set', exact: true }).click();
      await page.waitForFunction(() => /Trapped flag set/.test(document.querySelector('[data-testid="pf-message"]')?.textContent ?? ''));
      await dialog.getByTestId('pf-colour').locator('summary').click();
      await dialog.getByText(/ICC profile \(output-intent\): FOGRA39L Coated/).waitFor();

      await dialog.getByRole('button', { name: 'Close' }).click();
      await expectDirty(page, true);
      for (let i = 0; i < 5; i++) await button(page, 'Undo').click();
      await expectDirty(page, false);
      for (let i = 0; i < 5; i++) await button(page, 'Redo').click();
      await expectDirty(page, true);
      await button(page, 'Save').click();
      await expectDirty(page, false);

      const saved = await onDisk(file);
      await assertValidPdf(saved, 1, 'preflight');
      const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pw-pfui-')), 'o.pdf');
      fs.writeFileSync(tmp, saved);
      assert.equal(spawnSync('qpdf', ['--check', tmp]).status, 0);
      const read = runPython(READ, tmp);
      assert.equal(read.status, 0, read.stderr);
      const got = JSON.parse(read.stdout) as { media: number[]; trim: number[]; bleed: number[]; intent: string; sha: string; trapped: string; pdfx: string; reg: boolean };
      assert.deepEqual(got.trim, [0, 0, 612, 792]);
      assert.ok(Math.abs((got.bleed[0] as number) + 8.5) < 0.01 && Math.abs((got.bleed[2] as number) - 620.5) < 0.01, `bleed ${JSON.stringify(got.bleed)}`);
      assert.ok((got.media[0] as number) < -8.5, 'the page was enlarged for the marks');
      assert.equal(got.intent, '/GTS_PDFX');
      assert.equal(got.sha, createHash('sha256').update(fogra).digest('hex'));
      assert.equal(got.trapped, '/False');
      assert.equal(got.pdfx, 'None', 'no PDF/X identification was written');
      assert.equal(got.reg, true);
      assert.equal(extractedText(saved), extractedText(src));
      assert.equal(spawnSync('pdftoppm', ['-r', '30', '-png', tmp, path.join(path.dirname(tmp), 'r')]).status, 0);
      assert.deepEqual(app.problems, []);
    } finally {
      await first.app.close();
    }
    // a fresh application: the fixed findings are gone, the others remain, the statement is still there
    const second = await openEditorApp();
    try {
      const { app, page, bridge } = second;
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      if ((await page.getByTestId('comment-bar').count()) === 0) await button(page, 'Comment').click();
      await button(page, 'Preflight…').click();
      const dialog = page.getByTestId('preflight-dialog');
      await dialog.getByTestId('pf-summary').waitFor();
      for (const code of ['no-trim-box', 'no-output-intent', 'no-bleed-box']) assert.equal(await dialog.locator(`[data-code="${code}"]`).count(), 0, code);
      assert.ok((await dialog.locator('[data-code="font-not-embedded"]').count()) > 0, 'what Paperwright cannot fix is still reported');
      assert.match(await dialog.getByTestId('pf-statement').innerText(), /not a PDF\/X or PDF\/A conformance result/);
      assert.deepEqual(app.problems, []);
    } finally {
      await second.app.close();
    }
  });
});
