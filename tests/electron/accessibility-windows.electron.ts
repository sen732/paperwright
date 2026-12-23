/**
 * Real Electron on Windows, at 150% display scale: the Accessibility dialog used with the keyboard only, as a keyboard or screen
 * reader user would. Alternative text and a field label are typed with non-Latin letters, the heading level and the language are
 * set, and the document is saved with Ctrl+S. pikepdf and pdfinfo read the saved file independently; the text and the pages are
 * unchanged; a restarted app no longer reports the fixed problems.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { Page } from 'playwright';
import { taggedDoc } from '../support/accessibility-fixtures';
import { runPython } from '../support/page-render';
import { button, capture, closeApp, launch, openFile, qpdfCheck, suite, textOf, waitDirty, type Running } from './windows-support';

const READ = `
import pikepdf, sys, json
pdf = pikepdf.open(sys.argv[1])
def find(key):
    n, g = key.split()
    return pdf.get_object((int(n), int(g)))
print(json.dumps({'tu': [str(x.get('/TU')) for x in pdf.Root.AcroForm.Fields], 'alt': str(find(sys.argv[2]).get('/Alt')),
  'h2': str(find(sys.argv[3]).S), 'lang': str(pdf.Root.get('/Lang'))}, ensure_ascii=False))
`;

/** Tab until the focused control's accessible name or text matches. */
async function tabTo(page: Page, name: RegExp, max = 80): Promise<void> {
  const seen: string[] = [];
  for (let i = 0; i < max; i++) {
    await page.keyboard.press('Tab');
    const now = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      return `${el?.getAttribute('aria-label') ?? ''}|${(el?.innerText ?? '').trim().slice(0, 50)}`;
    });
    seen.push(now);
    if (name.test(now)) return;
  }
  assert.fail(`Tab never reached ${name}; went through ${JSON.stringify([...new Set(seen)].slice(0, 40))}`);
}

describe('real Electron on Windows: accessibility fixes by keyboard', suite, () => {
  let dir = '';
  let run: Running | undefined;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw zugänglich '));
  });
  after(async () => {
    await closeApp(run);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('alternative text, heading level, field label and language set from the keyboard; saved and read independently', async () => {
    const f = await taggedDoc({ figureAlt: null, headingSkip: true, lang: null, field: null });
    const file = path.join(dir, 'Bericht für alle.pdf');
    fs.writeFileSync(file, f.bytes);
    const before0 = path.join(dir, 'before.pdf');
    fs.writeFileSync(before0, f.bytes);
    const alt = 'Säulendiagramm: Umsätze – 売上は毎四半期増加';
    const label = 'Vollständiger Name (氏名)';

    run = await launch(1.5);
    await capture(run, 'accessibility-keyboard', async () => {
      const r = run as Running;
      await r.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1100, 800));
      await openFile(r, file, 1);
      if ((await r.window.getByTestId('comment-bar').count()) === 0) await button(r.window, 'Comment').click();
      await button(r.window, 'Accessibility…').click();
      const dialog = r.window.getByTestId('accessibility-dialog');
      const issue = (code: string) => dialog.locator(`[data-testid="a11y-issue"][data-code="${code}"]`);
      await issue('figure-no-alt').waitFor({ timeout: 30_000 });
      await issue('field-no-label').waitFor({ timeout: 30_000 });
      assert.ok(await dialog.evaluate((d) => d.contains(document.activeElement)), 'focus starts inside the dialog');

      await tabTo(r.window, /^Alternative text\|/);
      await r.window.keyboard.type(alt);
      await tabTo(r.window, /\|Set text$/, 5);
      await r.window.keyboard.press('Enter');
      await issue('figure-no-alt').waitFor({ state: 'detached', timeout: 15_000 });

      await tabTo(r.window, /\|H2$/);
      await r.window.keyboard.press('Space');
      await issue('heading-skip').waitFor({ state: 'detached', timeout: 15_000 });

      await tabTo(r.window, /^Field label\|/);
      await r.window.keyboard.type(label);
      await tabTo(r.window, /\|Set label$/, 5);
      await r.window.keyboard.press('Enter');
      await issue('field-no-label').waitFor({ state: 'detached', timeout: 15_000 });

      await tabTo(r.window, /^Document language\|/);
      await r.window.keyboard.type('de-DE');
      await tabTo(r.window, /\|Save settings$/, 10);
      await r.window.keyboard.press('Enter');
      await issue('no-language').waitFor({ state: 'detached', timeout: 15_000 });

      await r.window.keyboard.press('Escape');
      await dialog.waitFor({ state: 'detached', timeout: 15_000 });
      await waitDirty(r.window, true);
      await r.window.keyboard.press('Control+s');
      await waitDirty(r.window, false);
    });
    await closeApp(run);
    run = undefined;

    qpdfCheck(file);
    const read = runPython(READ, file, f.keys.figure as string, f.keys.h2 as string);
    assert.equal(read.status, 0, read.stderr);
    assert.deepEqual(JSON.parse(read.stdout), { tu: [label], alt, h2: '/H2', lang: 'de-DE' });
    assert.match(spawnSync('pdfinfo', [file], { encoding: 'utf8' }).stdout, /Tagged:\s+yes/);
    for (const p of [1, 2]) assert.equal(textOf(file, p), textOf(before0, p), `page ${p} text unchanged`);
    const render = (pdf: string, stem: string): Buffer => {
      assert.equal(spawnSync('pdftoppm', ['-r', '50', '-gray', '-singlefile', pdf, path.join(dir, stem)]).status, 0);
      return fs.readFileSync(path.join(dir, `${stem}.pgm`));
    };
    assert.ok(render(file, 'after').equals(render(before0, 'before')), 'page 1 draws the same');

    run = await launch(1.5);
    await capture(run, 'accessibility-reopen', async () => {
      const r = run as Running;
      await openFile(r, file, 1);
      if ((await r.window.getByTestId('comment-bar').count()) === 0) await button(r.window, 'Comment').click();
      await button(r.window, 'Accessibility…').click();
      const dialog = r.window.getByTestId('accessibility-dialog');
      await dialog.getByTestId('a11y-summary').waitFor({ timeout: 30_000 });
      for (const code of ['figure-no-alt', 'heading-skip', 'no-language', 'field-no-label']) assert.equal(await dialog.locator(`[data-code="${code}"]`).count(), 0, code);
      assert.match(await dialog.getByTestId('a11y-statement').innerText(), /not a PDF\/UA/);
    });
    await closeApp(run);
    run = undefined;
  });
});
