/**
 * Real Electron on Windows: PDF/A preparation. The dialog lists findings, prepares what it safely can, removes forbidden actions and
 * JavaScript, adds the sRGB output intent; every step is undoable; the result is written with Save As through the REAL Windows
 * "Save PDF as" dialog to a folder and name with non-Latin letters, and the original file is left byte for byte as it was.
 * qpdf, pikepdf, pdfinfo and poppler check the saved copy: file identifier, output intent, no Launch/JavaScript, no PDF/A
 * identification (the app never claims conformance), same text, same look.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { pdfaDefective } from '../support/pdfa-fixtures';
import { runPython } from '../support/page-render';
import { answerDialog, button, capture, closeApp, launch, openFile, qpdfCheck, sha, suite, textOf, waitDirty, type Running } from './windows-support';

describe('real Electron on Windows: PDF/A preparation', suite, () => {
  let dir = '';
  let run: Running | undefined;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw archiv Å '));
  });
  after(async () => {
    await closeApp(run);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('prepares in undoable steps, saves a copy through the Windows dialog, leaves the original alone, and claims no conformance', async () => {
    const src = await pdfaDefective({ javascript: true, launch: true, field: true });
    const file = path.join(dir, 'Jahresbericht.pdf');
    fs.writeFileSync(file, src);
    const original = sha(file);
    fs.mkdirSync(path.join(dir, 'Archiv ü'));
    const copy = path.join(dir, 'Archiv ü', 'Jahresbericht – Archiv.pdf');

    run = await launch(1);
    const pid = run.app.process().pid as number;
    await capture(run, 'pdfa', async () => {
      const r = run as Running;
      await openFile(r, file, 1);
      if ((await r.window.getByTestId('comment-bar').count()) === 0) await button(r.window, 'Comment').click();
      await button(r.window, 'PDF/A…').click();
      const dialog = r.window.getByTestId('pdfa-dialog');
      const finding = (code: string) => dialog.locator(`[data-testid="pdfa-finding"][data-code="${code}"]`).first();
      const gone = (code: string) => r.window.waitForFunction((c) => document.querySelectorAll(`[data-testid="pdfa-finding"][data-code="${c}"]`).length === 0, code, { timeout: 30_000 });
      await finding('no-xmp').waitFor({ timeout: 30_000 });
      assert.equal(await finding('font-not-embedded').getAttribute('data-severity'), 'error');
      assert.match(await dialog.getByTestId('pdfa-statement').innerText(), /never says a file is PDF\/A/);
      await dialog.getByRole('button', { name: 'Prepare what can be prepared safely' }).click();
      await gone('no-xmp');
      await gone('no-file-id');
      await finding('forbidden-action').getByRole('button', { name: 'Remove forbidden actions' }).click();
      await gone('forbidden-action');
      await gone('javascript');
      await finding('device-colour-no-intent').getByRole('button', { name: 'Add sRGB output intent' }).click();
      await gone('device-colour-no-intent');
      assert.equal(await dialog.locator('[data-testid="pdfa-finding"][data-code="font-not-embedded"]').count(), 1, 'what cannot be fixed stays reported');
      await dialog.getByRole('button', { name: 'Close' }).click();
      await waitDirty(r.window, true);
      // undo everything, then redo everything, with the keyboard
      for (let i = 0; i < 6; i++) await r.window.keyboard.press('Control+z');
      await waitDirty(r.window, false);
      for (let i = 0; i < 6; i++) await r.window.keyboard.press('Control+y');
      await waitDirty(r.window, true);

      const saving = answerDialog(pid, 'Save PDF as', { fileName: copy, timeoutMs: 60_000 });
      await button(r.window, 'Save As…').click();
      const rep = await saving;
      assert.equal(rep.code, 0, `the Windows "Save PDF as" dialog was answered: ${JSON.stringify(rep)}`);
      await waitDirty(r.window, false);
    });
    await closeApp(run);
    run = undefined;

    assert.equal(sha(file), original, 'the original is unchanged');
    assert.ok(fs.existsSync(copy), 'the copy is where the Windows dialog put it');
    qpdfCheck(copy);
    const r = runPython("import pikepdf,sys\npdf=pikepdf.open(sys.argv[1])\nraw=open(sys.argv[1],'rb').read()\nprint(int('/ID' in pdf.trailer), [str(o.S) for o in pdf.Root.get('/OutputIntents',[])], int(b'pdfaid' in raw), int(b'/Launch' in raw), int(b'/JavaScript' in raw))", copy);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), "1 ['/GTS_PDFA1'] 0 0 0");
    assert.match(spawnSync('pdfinfo', ['-meta', copy], { encoding: 'utf8' }).stdout, /Quarterly report/);
    assert.equal(textOf(copy, 1), textOf(file, 1), 'the text is unchanged');
    const render = (pdf: string, stem: string): Buffer => {
      assert.equal(spawnSync('pdftoppm', ['-r', '60', '-gray', '-singlefile', pdf, path.join(dir, stem)]).status, 0);
      return fs.readFileSync(path.join(dir, `${stem}.pgm`));
    };
    assert.ok(render(copy, 'copy').equals(render(file, 'orig')), 'the page looks the same');
  });
});
