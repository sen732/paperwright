/**
 * Real Electron on Windows, keyboard only: every "Choose a file…" control in a dialog or panel can be reached with Tab and opened
 * with Enter or Space, and the REAL Windows open dialog then comes up (Colour to CMYK profile, Preflight output intent profile,
 * Insert picture, Import comments). Found on Windows: these were hidden file inputs inside a plain label, which a mouse can click
 * but Tab skips, so a keyboard user could not choose a profile, a picture or a comments file at all.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { Page } from 'playwright';
import { rgbDoc } from '../support/colour-fixtures';
import { runPython } from '../support/page-render';
import { answerDialog, button, capture, closeApp, launch, openFile, suite, type Running } from './windows-support';
import { toolbarControl } from '../support/toolbar';

const RSWOP = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'spool', 'drivers', 'color', 'RSWOP.icm');

/** Presses Tab until the focused element's text matches, at most `max` times; returns how many presses it took. */
async function tabTo(page: Page, text: RegExp, max = 60): Promise<number> {
  const seen: string[] = [];
  for (let i = 1; i <= max; i++) {
    await page.keyboard.press('Tab');
    const now = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      return el ? `${el.tagName}:${(el.innerText || el.getAttribute('aria-label') || '').trim().slice(0, 60)}` : '';
    });
    seen.push(now);
    if (text.test(now)) return i;
  }
  assert.fail(`Tab never reached ${text}; focus went through: ${JSON.stringify([...new Set(seen)])}`);
}

describe('real Electron on Windows: file pickers by keyboard', suite, () => {
  let dir = '';
  let run: Running | undefined;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw tastatur '));
  });
  after(async () => {
    await closeApp(run);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('Tab reaches each file picker, Enter or Space opens the Windows dialog, and the chosen file is used', async () => {
    const file = path.join(dir, 'Tastatur.pdf');
    fs.writeFileSync(file, await rgbDoc({}));
    run = await launch(1);
    const pid = run.app.process().pid as number;
    await capture(run, 'keyboard-files', async () => {
      const r = run as Running;
      await openFile(r, file, 1);
      if ((await r.window.getByTestId('comment-bar').count()) === 0) await button(r.window, 'Comment').click();

      // Colour to CMYK: Enter on the profile picker, the profile chosen in the Windows dialog is used
      await button(r.window, 'Colour to CMYK…').click();
      const colour = r.window.getByTestId('colour-dialog');
      await colour.waitFor({ timeout: 15_000 });
      await tabTo(r.window, /Choose a CMYK ICC profile/);
      const choosing = answerDialog(pid, 'Open', { fileName: RSWOP, timeoutMs: 30_000 });
      await r.window.keyboard.press('Enter');
      const rep = await choosing;
      assert.equal(rep.code, 0, `Enter opened the Windows open dialog: ${JSON.stringify(rep)}`);
      await colour.getByTestId('colour-summary').waitFor({ timeout: 30_000 });
      assert.match(await colour.innerText(), /Profile: RSWOP\.icm/);
      await r.window.keyboard.press('Escape');
      await colour.waitFor({ state: 'detached', timeout: 15_000 });

      // Preflight: open the output intent section and choose its profile with Space
      await button(r.window, 'Preflight…').click();
      const preflight = r.window.getByTestId('preflight-dialog');
      await preflight.waitFor({ timeout: 15_000 });
      await preflight.getByTestId('pf-intent').waitFor({ timeout: 30_000 });
      await tabTo(r.window, /Output intent \(printing condition\)/);
      await r.window.keyboard.press('Enter');
      await tabTo(r.window, /Choose an ICC profile/, 10);
      const intent = answerDialog(pid, 'Open', { fileName: RSWOP, timeoutMs: 30_000 });
      await r.window.keyboard.press('Space');
      const rep2 = await intent;
      assert.equal(rep2.code, 0, `Space opened the Windows open dialog: ${JSON.stringify(rep2)}`);
      await r.window.waitForFunction(() => ((document.querySelector('[aria-label="Output condition identifier"]') as HTMLInputElement | null)?.value ?? '') === 'RSWOP', undefined, { timeout: 15_000 });
      await r.window.keyboard.press('Escape');
      await preflight.waitFor({ state: 'detached', timeout: 15_000 });

      // Add picture: the picture chosen by keyboard in the Windows dialog is read
      const png = path.join(dir, 'Bild ä.png');
      const made = runPython('import sys\nfrom PIL import Image\nImage.new("RGB", (40, 30), (200, 30, 30)).save(sys.argv[1])', png);
      assert.equal(made.status, 0, made.stderr);
      await button(r.window, 'Add picture…').click();
      const picture = r.window.getByTestId('add-picture-dialog');
      await picture.waitFor({ timeout: 15_000 });
      // the dialog's marked button is disabled until a picture is chosen: focus still starts inside, on the chooser
      assert.match(await r.window.evaluate(() => (document.activeElement?.closest('[data-testid="add-picture-dialog"]') ? (document.activeElement as HTMLElement).innerText : 'outside: ' + document.activeElement?.tagName)), /Choose a PNG or JPEG picture/);
      const choosingPicture = answerDialog(pid, 'Open', { fileName: png, timeoutMs: 30_000 });
      await r.window.keyboard.press('Enter');
      const rep4 = await choosingPicture;
      assert.equal(rep4.code, 0, `Enter opened the Windows open dialog for a picture: ${JSON.stringify(rep4)}`);
      await picture.getByText('Picture: Bild ä.png (40 × 30)').waitFor({ timeout: 15_000 });
      // Tab still goes round the whole dialog: from the last control back to the first
      const order: string[] = [];
      for (let i = 0; i < 40; i++) {
        await r.window.keyboard.press('Tab');
        order.push(await r.window.evaluate(() => (document.activeElement as HTMLElement | null)?.innerText?.trim() ?? ''));
      }
      assert.ok(order.filter((t) => /Choose a PNG|Picture: /.test(t)).length >= 2, `Tab wraps round and comes back to the picker: ${JSON.stringify([...new Set(order)])}`);
      await r.window.keyboard.press('Escape');
      await picture.waitFor({ state: 'detached', timeout: 15_000 });

      // Import comments in the Comments panel: reachable and opens the dialog (cancelled: nothing changes)
      await toolbarControl(r.window, r.window.locator('button[title="Show the list of comments"]')).click();
      await tabTo(r.window, /Import comments/);
      const cancelling = answerDialog(pid, 'Open', { button: 'Cancel', timeoutMs: 30_000 });
      await r.window.keyboard.press('Enter');
      const rep3 = await cancelling;
      assert.equal(rep3.code, 0, `Enter opened the Windows open dialog for comments: ${JSON.stringify(rep3)}`);
      assert.equal(await r.window.getByTestId('dirty-indicator').count(), 0, 'cancelling changes nothing');
    });
    await closeApp(run);
    run = undefined;
  });
});
