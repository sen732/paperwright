/**
 * The functions added on 2026-12-27 that need the main process, in the real program: the installed typefaces, the folder search
 * index and the print preview. Only the system's folder dialog is answered by the test. Printing itself is not tried here.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { makeMultiPagePdf, makeTextPdf } from '../support/fixtures';
import type { PaperwrightApi } from '../../src/shared/ipc';
import { button, closeApp, launch, openFile, suite, type Running } from './windows-support';

describe('real Electron: typefaces, folder index, print preview', suite, () => {
  let run: Running;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-new-'));
  const folder = path.join(dir, 'Papers');
  before(async () => {
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'one.pdf'), await makeTextPdf(['Papaya harvest']));
    fs.writeFileSync(path.join(dir, 'open.pdf'), await makeMultiPagePdf(3));
    run = await launch();
    await openFile(run, path.join(dir, 'open.pdf'), 1);
  });
  after(async () => {
    await closeApp(run);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('lists the typefaces of this computer and reads one of them', async () => {
    const got = await run.window.evaluate(async () => {
      const api = (window as unknown as { paperwright: PaperwrightApi }).paperwright;
      const fonts = await api.listFonts();
      const id = Object.values(fonts[0]?.ids ?? {})[0];
      const bytes = id ? await api.readFont(id) : null;
      return { families: fonts.length, size: bytes?.length ?? 0, unknown: await api.readFont('font-999999').catch(() => 'refused') };
    });
    assert.ok(got.families > 0, 'this computer has typefaces');
    assert.ok(got.size > 1000);
    assert.equal(got.unknown, null);
  });

  it('indexes a folder and finds words in a file that is not open', async () => {
    await run.app.evaluate(({ dialog }, chosen) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [chosen] })) as typeof dialog.showOpenDialog;
    }, folder);
    const page = run.window;
    await page.keyboard.press('Control+f');
    const index = page.getByTestId('search-index');
    await index.locator('summary').click();
    await page.getByTestId('index-add').click();
    await page.getByTestId('index-folder').getByText('Papers: 1 file').waitFor({ timeout: 30_000 });
    await page.getByTestId('search-input').fill('papaya');
    await page.keyboard.press('Enter');
    await page.getByTestId('search-doc').filter({ hasText: 'one.pdf' }).getByTestId('search-hit').click();
    await page.waitForFunction(() => document.querySelector('.pw-tab.is-active')?.textContent?.includes('one.pdf'));
  });

  it('shows the print preview', async () => {
    const page = run.window;
    await button(page, 'Print…').click();
    const dialog = page.getByTestId('print-dialog');
    await dialog.getByTestId('print-preview').locator('canvas').first().waitFor({ timeout: 30_000 });
    assert.match(await dialog.getByTestId('print-sheets').innerText(), /1/);
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    assert.deepEqual(run.problems, []);
  });
});
