/**
 * Real Electron on Windows: print colour with the CMYK profile Windows itself ships (RSWOP.icm in the system colour store; the
 * FOGRA39L profile the browser tests use comes with TeX Live, which this PC does not have). The profile is chosen in the REAL Windows
 * open dialog that the page's file input brings up.
 * - Colour to CMYK: summary, conversion as one undoable edit, Ctrl+S; the saved file has no RGB operators left, its pictures and
 *   group are DeviceCMYK, the blue text is the CMYK littleCMS (Pillow) computes with the same profile, the page looks the same and
 *   the text is unchanged; reopened, nothing is left to convert.
 * - Preflight: the output intent recorded from the same profile is embedded byte for byte.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { lcmsCmyk, rgbDoc } from '../support/colour-fixtures';
import { printDoc } from '../support/print-fixtures';
import { runPython } from '../support/page-render';
import { answerDialog, button, capture, closeApp, launch, openFile, qpdfCheck, sha, suite, textOf, waitDirty, type Running } from './windows-support';

const RSWOP = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'spool', 'drivers', 'color', 'RSWOP.icm');

describe('real Electron on Windows: print colour with the Windows CMYK profile', suite, () => {
  let dir = '';
  let run: Running | undefined;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw farbe Ö '));
  });
  after(async () => {
    await closeApp(run);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  async function openBar(r: Running): Promise<void> {
    if ((await r.window.getByTestId('comment-bar').count()) === 0) await button(r.window, 'Comment').click();
  }
  /** Clicks the visible button of a (hidden) file input and answers the real Windows open dialog it brings up with `file`. */
  async function chooseInDialog(r: Running, input: ReturnType<Running['window']['getByText']>, file: string): Promise<void> {
    const answering = answerDialog(r.app.process().pid as number, 'Open', { fileName: file, timeoutMs: 60_000 });
    await input.click();
    const rep = await answering;
    assert.equal(rep.code, 0, `the Windows open dialog was answered: ${JSON.stringify(rep)}`);
  }

  it('Colour to CMYK with RSWOP.icm chosen in the Windows dialog: converted, undoable, saved, checked independently', async (t) => {
    if (!fs.existsSync(RSWOP)) return t.skip('this Windows has no RSWOP.icm');
    const profile = new Uint8Array(fs.readFileSync(RSWOP));
    const src = await rgbDoc({ jpeg: true, shading: true, group: true });
    const file = path.join(dir, 'Farbe Prüfung.pdf');
    fs.writeFileSync(file, src);
    const textBefore = textOf(file, 1);

    run = await launch(1);
    await capture(run, 'colour-cmyk', async () => {
      const r = run as Running;
      await openFile(r, file, 1);
      await openBar(r);
      await button(r.window, 'Colour to CMYK…').click();
      const dialog = r.window.getByTestId('colour-dialog');
      await chooseInDialog(r, dialog.getByText('Choose a CMYK ICC profile…'), RSWOP);
      await dialog.getByTestId('colour-summary').waitFor({ timeout: 30_000 });
      const summary = await dialog.getByTestId('colour-summary').innerText();
      assert.match(summary, /Would convert \d+ colour settings?, 3 images/);
      assert.doesNotMatch(summary, /NOT COMPLETE/);
      await dialog.getByLabel('Rendering intent').selectOption('relative');
      await dialog.getByRole('button', { name: 'Convert to CMYK' }).click();
      await r.window.waitForFunction(() => /^Converted\./.test(document.querySelector('[data-testid="colour-message"]')?.textContent ?? ''), undefined, { timeout: 60_000 });
      await dialog.getByRole('button', { name: 'Close' }).click();
      await waitDirty(r.window, true);
      await button(r.window, 'Undo').click();
      await waitDirty(r.window, false);
      await button(r.window, 'Redo').click();
      await waitDirty(r.window, true);
      await r.window.keyboard.press('Control+s');
      await waitDirty(r.window, false);
    });
    await closeApp(run);
    run = undefined;

    qpdfCheck(file);
    assert.equal(textOf(file, 1), textBefore, 'the text is unchanged');
    const read = runPython(
      "import pikepdf,sys,json\npdf=pikepdf.open(sys.argv[1])\np=pdf.pages[0]\nops=list(pikepdf.parse_content_stream(p))\nnames=[str(o.operator) for o in ops]\nks=[[float(v) for v in o.operands] for o in ops if str(o.operator)=='k']\nx=p.Resources.XObject\nprint(json.dumps({'rgb':names.count('rg')+names.count('RG'),'ks':ks,'im1':str(x.Im1.ColorSpace),'jpeg':str(x.Im3.ColorSpace),'grp':str(p.Group.CS)}))",
      file,
    );
    assert.equal(read.status, 0, read.stderr);
    const got = JSON.parse(read.stdout) as { rgb: number; ks: number[][]; im1: string; jpeg: string; grp: string };
    assert.equal(got.rgb, 0, 'no RGB colour operators are left');
    assert.deepEqual([got.im1, got.jpeg, got.grp], ['/DeviceCMYK', '/DeviceCMYK', '/DeviceCMYK']);
    // the blue heading (0.1 0.2 0.6 rg) is the CMYK littleCMS gives with the same profile and intent
    const want = (lcmsCmyk([[26, 51, 153]], { profile, intent: 'relative', bpc: true, optimise: false })[0] as number[]).map((v) => v / 255);
    const near = got.ks.find((k) => k.every((v, i) => Math.abs(v - (want[i] as number)) < 1.5 / 255));
    assert.ok(near, `a fill is ${JSON.stringify(want)} (littleCMS); the file has ${JSON.stringify(got.ks)}`);
    // the page looks the same (dark/light at 40 dpi)
    const render = (pdf: string, stem: string): Buffer => {
      assert.equal(spawnSync('pdftoppm', ['-r', '40', '-gray', '-singlefile', pdf, path.join(dir, stem)]).status, 0);
      return fs.readFileSync(path.join(dir, `${stem}.pgm`));
    };
    const before0 = path.join(dir, 'before.pdf');
    fs.writeFileSync(before0, src);
    const a = render(before0, 'a');
    const b = render(file, 'b');
    let mismatched = 0;
    for (let i = 20; i < Math.min(a.length, b.length); i++) if (((a[i] as number) < 245) !== ((b[i] as number) < 245)) mismatched++;
    assert.ok(mismatched / a.length < 0.02, `${mismatched} of ${a.length} pixels changed between light and dark`);

    // reopened: nothing left to convert
    run = await launch(1);
    await capture(run, 'colour-cmyk-reopen', async () => {
      const r = run as Running;
      await openFile(r, file, 1);
      await openBar(r);
      await button(r.window, 'Colour to CMYK…').click();
      const dialog = r.window.getByTestId('colour-dialog');
      await chooseInDialog(r, dialog.getByText('Choose a CMYK ICC profile…'), RSWOP);
      await dialog.getByTestId('colour-summary').waitFor({ timeout: 30_000 });
      assert.match(await dialog.getByTestId('colour-summary').innerText(), /Would convert 0 colour settings, 0 images/);
    });
    await closeApp(run);
    run = undefined;
  });

  it('Preflight records an output intent from RSWOP.icm chosen in the Windows dialog; the saved file embeds it byte for byte', async (t) => {
    if (!fs.existsSync(RSWOP)) return t.skip('this Windows has no RSWOP.icm');
    const file = path.join(dir, 'Druck Prüfung.pdf');
    fs.writeFileSync(file, await printDoc({ rgb: true, lowResImage: true, transparency: true }));
    const original = sha(file);

    run = await launch(1.5);
    await capture(run, 'preflight-intent', async () => {
      const r = run as Running;
      await openFile(r, file, 1);
      await openBar(r);
      await button(r.window, 'Preflight…').click();
      const dialog = r.window.getByTestId('preflight-dialog');
      const finding = (code: string) => dialog.locator(`[data-testid="pf-finding"][data-code="${code}"]`);
      await finding('no-trim-box').waitFor({ timeout: 30_000 });
      await dialog.getByTestId('pf-intent').locator('summary').click();
      await chooseInDialog(r, dialog.getByText('Choose an ICC profile…'), RSWOP);
      await r.window.waitForFunction(() => ((document.querySelector('[aria-label="Output condition identifier"]') as HTMLInputElement | null)?.value ?? '') !== '', undefined, { timeout: 15_000 });
      await finding('no-output-intent').waitFor({ timeout: 15_000 });
      await dialog.getByRole('button', { name: 'Record output intent' }).click();
      await finding('no-output-intent').waitFor({ state: 'detached', timeout: 15_000 });
      await dialog.getByRole('button', { name: 'Close' }).click();
      await waitDirty(r.window, true);
      assert.equal(sha(file), original, 'nothing is written before saving');
      await r.window.keyboard.press('Control+s');
      await waitDirty(r.window, false);
    });
    await closeApp(run);
    run = undefined;

    qpdfCheck(file);
    const read = runPython("import pikepdf,sys,json,hashlib\npdf=pikepdf.open(sys.argv[1])\noi=pdf.Root.get('/OutputIntents')\nprint(json.dumps({'s':str(oi[0].S),'n':int(oi[0].DestOutputProfile.N),'sha':hashlib.sha256(oi[0].DestOutputProfile.read_bytes()).hexdigest()}))", file);
    assert.equal(read.status, 0, read.stderr);
    const got = JSON.parse(read.stdout) as { s: string; n: number; sha: string };
    assert.deepEqual(got, { s: '/GTS_PDFX', n: 4, sha: createHash('sha256').update(fs.readFileSync(RSWOP)).digest('hex') });
  });
});
