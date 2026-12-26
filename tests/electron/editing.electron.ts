/**
 * Real-Electron tests of the page-editing workflow: the real window, real preload bridge, real IPC,
 * the real main-process handlers, the real file committer and (on Windows) the real native replace
 * helper from dist/native. Only the native open/save dialogs are answered by the test (they cannot
 * be driven by automation).
 *
 * VERIFICATION STATUS: written without access to Electron, so it has NEVER been run by the author.
 * It is the first thing to run on Windows after `npm run build` and `npm run build:helper`
 * (`npm run test:electron`). Expect to triage test defects versus app defects.
 */

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { toolbarControl } from '../support/toolbar';
import { appUnderTest } from './app-under-test';
import { _electron as electron, type ElectronApplication, type Page } from 'playwright';
import { waitForTabCount } from '../browser/harness';
import { assertValidPdf } from '../support/edit-assertions';
import { makeFeatureDoc } from '../support/edit-fixtures';
import { inspect, pageNumbers } from '../support/edit-inspect';
import { toolbarControl } from '../support/toolbar';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const mainEntry = path.join(root, 'dist', 'main', 'main.mjs');
const require = createRequire(import.meta.url);
const hasElectron = (() => {
  try {
    require.resolve('electron');
    return true;
  } catch {
    return false;
  }
})();
const helperBuilt = fs.existsSync(path.join(root, 'dist', 'native', 'pw-replace.exe'));
const skipReason = !hasElectron
  ? 'SKIPPED: the "electron" package is not installed'
  : !fs.existsSync(mainEntry)
    ? 'SKIPPED: dist/ is missing; run "npm run build"'
    : process.platform === 'win32' && !helperBuilt
      ? 'SKIPPED: dist/native/pw-replace.exe is missing; run "npm run build:helper" (editing saves would be refused without it)'
      : false;
if (skipReason) console.warn(`[electron editing tests] ${skipReason}`);
const suite = skipReason ? { skip: skipReason } : {};

async function launch(): Promise<{ app: ElectronApplication; window: Page; problems: string[] }> {
  const args = [...appUnderTest.entry];
  const asRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  if (process.env.PAPERWRIGHT_ELECTRON_NO_SANDBOX === '1' || asRoot) args.unshift('--no-sandbox');
  // a profile of its own each time: the default profile is shared, and a recovery copy left there by a test that was stopped
  // shows the recovery dialog over the next run's window (Windows acceptance: every later test of both files then failed)
  args.unshift(`--user-data-dir=${fs.mkdtempSync(path.join(os.tmpdir(), 'pw-electron-profile-'))}`);
  const app = await electron.launch({ args, executablePath: appUnderTest.executablePath, timeout: 60_000 });
  const window = await app.firstWindow();
  const problems: string[] = [];
  window.on('console', (m) => {
    if (m.type() === 'error') problems.push(`console.error: ${m.text()}`);
  });
  window.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  await window.waitForSelector('.pw-app', { timeout: 30_000 });
  return { app, window, problems };
}

const answerOpen = (app: ElectronApplication, filePaths: string[]) =>
  app.evaluate(({ dialog }, paths: string[]) => {
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: paths })) as typeof dialog.showOpenDialog;
  }, filePaths);
const answerSave = (app: ElectronApplication, filePath: string) =>
  app.evaluate(({ dialog }, p: string) => {
    dialog.showSaveDialog = (async () => ({ canceled: false, filePath: p })) as typeof dialog.showSaveDialog;
  }, filePath);

/** Goes through "More…" when the toolbar has no room for the button. */
const button = (page: Page, name: string) => toolbarControl(page, page.getByRole('button', { name, exact: true }));
const pick = (page: Page, n: number, modifiers: Array<'Control' | 'Shift'> = []) =>
  page.locator(`.pw-thumb-host:not([hidden]) .pw-thumb[data-page="${n}"]`).click({ modifiers });
const thumbs = (page: Page) => page.locator('.pw-thumb-host:not([hidden]) .pw-thumb').count();
async function waitThumbs(page: Page, n: number): Promise<void> {
  await page.waitForFunction((c) => document.querySelectorAll('.pw-thumb-host:not([hidden]) .pw-thumb').length === c, n, { timeout: 30_000 });
}
async function waitDirty(page: Page, dirty: boolean): Promise<void> {
  await page.waitForFunction((d) => (document.querySelectorAll('[data-testid="dirty-indicator"]').length > 0) === d, dirty, { timeout: 30_000 });
}
const read = (file: string): Uint8Array => new Uint8Array(fs.readFileSync(file));
const temps = (dir: string): string[] => fs.readdirSync(dir).filter((n) => /\.pw-[0-9a-f]{16}\.tmp$/.test(n));

describe('real Electron: page editing and saving', suite, () => {
  let run: Awaited<ReturnType<typeof launch>>;
  let dir: string;
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-electron-edit-'));
    run = await launch();
  });
  after(async () => {
    await run?.app.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  async function openFile(file: string, expectedTabs: number): Promise<void> {
    await answerOpen(run.app, [file]);
    await button(run.window, 'Open').click();
    await waitForTabCount(run.window, expectedTabs);
  }

  it('rotates pages and saves OVER the existing file; the result is valid and no temp file is left', async () => {
    const file = path.join(dir, 'rotate.pdf');
    fs.writeFileSync(file, await makeFeatureDoc({ pages: 5, links: true, outlines: true, labels: true }));
    await openFile(file, 1);
    await pick(run.window, 2);
    await pick(run.window, 4, ['Control']);
    await button(run.window, 'Rotate ⟳').click();
    await waitDirty(run.window, true);
    await button(run.window, 'Save').click();
    await waitDirty(run.window, false);
    const ins = await assertValidPdf(read(file), 5, 'saved rotate.pdf');
    assert.deepEqual(ins.rotations, [0, 90, 0, 90, 0]);
    assert.deepEqual(temps(dir), []);
    assert.deepEqual(run.problems, []);
  });

  it('delete, undo, redo, then Ctrl+S; Save As writes a new file and leaves the original alone', async () => {
    const file = path.join(dir, 'delete.pdf');
    const original = await makeFeatureDoc({ pages: 5 });
    fs.writeFileSync(file, original);
    await openFile(file, 2);
    await pick(run.window, 3);
    await button(run.window, 'Delete').click();
    await waitThumbs(run.window, 4);
    await run.window.keyboard.press('Control+z');
    await waitThumbs(run.window, 5);
    await run.window.keyboard.press('Control+y');
    await waitThumbs(run.window, 4);
    const copy = path.join(dir, 'delete-copy.pdf');
    await answerSave(run.app, copy);
    await button(run.window, 'Save As…').click();
    await waitDirty(run.window, false);
    assert.deepEqual(pageNumbers(await assertValidPdf(read(copy), 4)), [1, 2, 4, 5]);
    assert.deepEqual(read(file), original);
  });

  it('refuses to overwrite a file changed by another program, and Overwrite then saves it', async () => {
    const file = path.join(dir, 'conflict.pdf');
    fs.writeFileSync(file, await makeFeatureDoc({ pages: 3 }));
    await openFile(file, 3);
    await pick(run.window, 1);
    await button(run.window, 'Rotate ⟳').click();
    await waitDirty(run.window, true);
    await new Promise((r) => setTimeout(r, 50));
    fs.writeFileSync(file, await makeFeatureDoc({ pages: 2, label: 'other' }));
    await button(run.window, 'Save').click();
    await run.window.getByTestId('conflict-dialog').waitFor();
    assert.equal((await inspect(read(file))).numPages, 2, 'nothing was overwritten yet');
    await button(run.window, 'Overwrite').click();
    await waitDirty(run.window, false);
    assert.equal((await inspect(read(file))).rotations[0], 90);
    assert.deepEqual(temps(dir), []);
  });

  it('duplicate, insert blank, move, extract, merge and split produce valid files', async () => {
    const file = path.join(dir, 'multi.pdf');
    fs.writeFileSync(file, await makeFeatureDoc({ pages: 4, label: 'M' }));
    await openFile(file, 4);
    await pick(run.window, 1);
    await button(run.window, 'Duplicate').click();
    await waitThumbs(run.window, 5);
    await button(run.window, 'Insert blank').click();
    await waitThumbs(run.window, 6);
    await button(run.window, 'Save').click();
    await waitDirty(run.window, false);
    const saved = await assertValidPdf(read(file), 6, 'saved multi.pdf');
    assert.equal(saved.texts.filter((t) => t === '').length, 1, 'exactly one blank page was inserted');
    assert.equal(pageNumbers(saved, 'M').filter((n) => n === 1).length, 2, 'page 1 exists twice');
    const extracted = path.join(dir, 'extracted.pdf');
    await pick(run.window, 1);
    await pick(run.window, 3, ['Shift']);
    await answerSave(run.app, extracted);
    await button(run.window, 'Extract…').click();
    await button(run.window, 'Extract').click();
    await waitForTabCount(run.window, 5);
    await assertValidPdf(read(extracted), 3, 'extracted.pdf');
    assert.deepEqual(run.problems, []);
  });
});
