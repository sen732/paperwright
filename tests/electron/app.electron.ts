/**
 * Real-Electron integration tests.
 *
 * STATUS: WRITTEN BUT NEVER EXECUTED. These tests could not be run in the development
 * workspace because the `electron` package is not installed there and cannot be fetched
 * (no registry access). They are the reproducible procedure for a machine that has Electron:
 *
 *   npm install          # (or npm ci once a lockfile is committed)
 *   npm run build
 *   npm run test:electron
 *
 * They launch the built app (dist/main/main.mjs) in real Electron through Playwright's
 * Electron support. There is no mocked Electron module. When Electron is not installed every
 * test is SKIPPED with an explicit reason; a skip is never reported as a pass.
 *
 * What is NOT covered even when these pass:
 *  - The native file-open dialog cannot be driven by automation. The main process's
 *    `dialog.showOpenDialog` is answered by the test; everything after it (IPC, preload
 *    validation, file reading, rendering) is real. Verify the dialog by hand (see
 *    docs/WINDOWS-VERIFICATION.md).
 *  - A real operating-system drag from the file manager (only synthetic DOM events elsewhere).
 *  - The native clipboard.
 *  - On Linux, the OS-level sandbox flag (Electron only reports it on Windows and macOS).
 *
 * Environment notes: on Linux as root, Chromium's sandbox needs `--no-sandbox`; the test adds it
 * only when PAPERWRIGHT_ELECTRON_NO_SANDBOX=1 (or running as root) and logs that it did, since it
 * weakens the process sandbox for the test run only. A display is required (use xvfb-run on
 * headless Linux).
 */

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { appUnderTest } from './app-under-test';
import { _electron as electron, type ElectronApplication, type Page } from 'playwright';
import {
  makeMultiPagePdf,
  makeTextPdf,
  plainTextFile,
} from '../support/fixtures';
import {
  ACTIVE_HOST,
  activateTab,
  layoutMetrics,
  pageInputValue,
  waitForPageRendered,
  waitForTabCount,
  zoomLabel,
} from '../browser/harness';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const mainEntry = path.join(root, 'dist', 'main', 'main.mjs');
const preloadEntry = path.join(root, 'dist', 'preload', 'preload.cjs');
const require = createRequire(import.meta.url);

function electronAvailable(): boolean {
  try {
    require.resolve('electron');
    return true;
  } catch {
    return false;
  }
}

const hasElectron = electronAvailable();
const hasBuild = fs.existsSync(mainEntry) && fs.existsSync(preloadEntry);
const skipReason = !hasElectron
  ? 'SKIPPED: the "electron" package is not installed, so real Electron cannot be launched (npm install first)'
  : !hasBuild
    ? 'SKIPPED: dist/ is missing; run "npm run build" first'
    : false;

if (skipReason) console.warn(`[electron tests] ${skipReason}`);

const suite = skipReason ? { skip: skipReason } : {};

interface Running {
  app: ElectronApplication;
  window: Page;
  problems: string[];
}

async function launch(): Promise<Running> {
  const args = [...appUnderTest.entry];
  const asRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  if (process.env.PAPERWRIGHT_ELECTRON_NO_SANDBOX === '1' || asRoot) {
    console.warn('[electron tests] launching with --no-sandbox (test run only)');
    args.unshift('--no-sandbox');
  }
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

/** Makes the main process answer the open dialog with these paths (the dialog itself is not driven). */
async function answerOpenDialog(app: ElectronApplication, filePaths: string[]): Promise<void> {
  await app.evaluate(({ dialog }, paths: string[]) => {
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: paths })) as typeof dialog.showOpenDialog;
  }, filePaths);
}

describe('real Electron: startup and security', suite, () => {
  let run: Running;
  before(async () => {
    run = await launch();
  });
  after(async () => {
    await run?.app.close();
  });

  it('starts from the app scheme and shows the shell with no errors', async () => {
    assert.match(run.window.url(), /^paperwright:\/\/app\//);
    assert.equal(await run.window.title(), 'Paperwright');
    assert.deepEqual(run.problems, []);
  });

  // Electron does not offer a supported API to read a live window's webPreferences back (there is
  // no getLastWebPreferences in the typings). The exact preference values are therefore unit-tested
  // in tests/unit/window-config.test.ts, main.ts is guarded to use them, and the tests below prove
  // the resulting protections by what the page can and cannot do in real Electron.

  it('has context isolation and no Node integration (proven by behaviour)', async () => {
    const page = await run.window.evaluate(() => {
      // Reflect.get reads a property by name without casting `window` to another type.
      const bridge: unknown = Reflect.get(window, 'paperwright');
      return {
        // contextBridge.exposeInMainWorld only works when contextIsolation is enabled, so the
        // bridge being present at all means the preload ran in an isolated world.
        bridgeIsFunction: typeof (bridge instanceof Object ? Reflect.get(bridge, 'openPdfFiles') : undefined),
        // Node integration off: none of these exist in the page's JavaScript world.
        require: typeof Reflect.get(window, 'require'),
        module: typeof Reflect.get(window, 'module'),
        process: typeof Reflect.get(window, 'process'),
        global: typeof Reflect.get(window, 'global'),
      };
    });
    assert.deepEqual(page, {
      bridgeIsFunction: 'function',
      require: 'undefined',
      module: 'undefined',
      process: 'undefined',
      global: 'undefined',
    });
  });

  it(
    'runs the renderer process in an OS-level sandbox (Windows and macOS)',
    { skip: process.platform === 'linux' ? 'SKIPPED: Electron reports the sandbox flag only on Windows and macOS' : false },
    async () => {
      // app.getAppMetrics() is a documented API; ProcessMetric.sandboxed is reported on Windows and macOS.
      const sandboxed = await run.app.evaluate(({ app, BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows()[0];
        if (!window) return null;
        const pid = window.webContents.getOSProcessId();
        for (const metric of app.getAppMetrics()) {
          if (metric.pid === pid) return metric.sandboxed ?? null;
        }
        return null;
      });
      assert.equal(sandboxed, true, 'the renderer process must report sandboxed === true');
    },
  );

  it('exposes only the documented file functions to the page, and no Node or ipcRenderer', async () => {
    const surface = await run.window.evaluate(() => ({
      keys: Object.keys((window as unknown as { paperwright?: object }).paperwright ?? {}).sort(),
      type: typeof (window as unknown as { paperwright?: { openPdfFiles?: unknown } }).paperwright?.openPdfFiles,
      hasRequire: typeof (window as unknown as { require?: unknown }).require,
      hasProcess: typeof (window as unknown as { process?: unknown }).process,
      hasIpc: typeof (window as unknown as { ipcRenderer?: unknown }).ipcRenderer,
      hasElectron: typeof (window as unknown as { electron?: unknown }).electron,
    }));
    assert.deepEqual(surface, {
      // one function per IPC channel (tests/unit/main-security.test.ts lists the channels)
      keys: ['closeFile', 'convertCancel', 'convertOffice', 'convertStatus', 'exportFile', 'exportFiles', 'exportMoreFiles', 'exportPdf', 'exportPdfParts', 'forgetRecent', 'getPreferences', 'listFonts', 'listRecent', 'locateRecent', 'ocrCancel', 'ocrRecognize', 'ocrStatus', 'onLaunchFiles', 'openPdfFiles', 'openRecent', 'pickConvertFiles', 'pickDataFile', 'pickPdfFile', 'pickPdfFiles', 'print', 'readFont', 'recoveryDiscard', 'recoveryForget', 'recoveryList', 'recoveryOpen', 'recoveryWrite', 'reportDirtyCount', 'reportOpenDocuments', 'restoreSession', 'saveFile', 'saveFileAs', 'searchIndex', 'setPreferences', 'takeLaunchFiles'],
      type: 'function',
      hasRequire: 'undefined',
      hasProcess: 'undefined',
      hasIpc: 'undefined',
      hasElectron: 'undefined',
    });
  });

  it('serves the app with the Content-Security-Policy header', async () => {
    const csp = await run.window.evaluate(async () => {
      const response = await fetch('/index.html');
      return response.headers.get('content-security-policy');
    });
    assert.ok(csp, 'CSP header present');
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /script-src 'self'/);
    assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval(?!')/);
  });

  it('blocks navigation away from the app and denies new windows', async () => {
    const before = run.window.url();
    await run.window.evaluate(() => {
      window.location.href = 'https://example.invalid/';
    });
    await run.window.waitForTimeout(750);
    assert.equal(run.window.url(), before, 'navigation to an external URL was prevented');
    const opened = await run.window.evaluate(() => window.open('https://example.invalid/') === null);
    assert.equal(opened, true, 'window.open is denied');
    assert.equal(await run.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), 1);
  });

  it('shows the empty state before any file is opened', async () => {
    assert.equal(await run.window.locator('.pw-tab').count(), 0);
  });
});

describe('real Electron: opening and viewing through the real IPC path', suite, () => {
  let run: Running;
  let tmp: string;
  let multiPath: string;
  let textPath: string;
  let notPdfPath: string;

  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'paperwright-electron-'));
    multiPath = path.join(tmp, 'multi.pdf');
    textPath = path.join(tmp, 'text.pdf');
    notPdfPath = path.join(tmp, 'notes.pdf'); // a .pdf name with non-PDF content
    fs.writeFileSync(multiPath, await makeMultiPagePdf(6));
    fs.writeFileSync(textPath, await makeTextPdf(['Hello Paperwright', 'Second line here']));
    fs.writeFileSync(notPdfPath, plainTextFile());
    run = await launch();
  });
  after(async () => {
    await run?.app.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('opens PDFs chosen in the dialog: tabs, rendering, thumbnails, page count', async () => {
    await answerOpenDialog(run.app, [multiPath, textPath]);
    await run.window.click('button[title="Open PDF (Ctrl+O)"]');
    // Files open one after another, so wait for the FULL set (fails fast if a file errors).
    await waitForTabCount(run.window, 2);
    assert.equal(await run.window.locator('.pw-tab').count(), 2);
    const active = run.window.locator('.pw-tab.is-active');
    assert.match((await active.textContent()) ?? '', /text\.pdf|multi\.pdf/);
    // Switch to the multi-page document and check real rendering.
    await activateTab(run.window, 'multi.pdf');
    await waitForPageRendered(run.window, 1);
    assert.equal(await run.window.locator('.pw-thumb-host:not([hidden]) .pw-thumb').count(), 6);
    assert.deepEqual(run.problems, []);
  });

  it('navigates and zooms the active document', async () => {
    // Do not depend on state left by the previous test: the last-opened file (one page) is active
    // by default, so select the six-page document explicitly.
    await activateTab(run.window, 'multi.pdf');
    await waitForPageRendered(run.window, 1);
    await run.window.click('button[title="Next page"]');
    await run.window.waitForFunction(() => {
      const input = document.querySelector('input[aria-label="Page number"]') as HTMLInputElement | null;
      return input?.value === '2';
    });
    assert.equal(await pageInputValue(run.window), '2');
    const before = await layoutMetrics(run.window, 2);
    const labelBefore = await zoomLabel(run.window);
    await run.window.click('button[title="Zoom in (Ctrl++)"]');
    await waitForPageRendered(run.window, 2);
    const after = await layoutMetrics(run.window, 2);
    assert.ok(after.pageWidth > before.pageWidth, 'page grew after zoom in');
    assert.notEqual(await zoomLabel(run.window), labelBefore);
  });

  it('keeps a bad file from breaking the app and reports the error through IPC', async () => {
    await answerOpenDialog(run.app, [notPdfPath]);
    const tabsBefore = await run.window.locator('.pw-tab').count();
    await run.window.click('button[title="Open PDF (Ctrl+O)"]');
    await run.window.waitForSelector('[role="alert"]');
    assert.equal(await run.window.locator('.pw-tab').count(), tabsBefore, 'no tab added for the bad file');
    assert.match((await run.window.locator('[role="alert"]').first().textContent()) ?? '', /not a PDF/i);
  });

  it('reports a dialog cancel as a no-op', async () => {
    await run.app.evaluate(({ dialog }) => {
      dialog.showOpenDialog = (async () => ({ canceled: true, filePaths: [] })) as typeof dialog.showOpenDialog;
    });
    const tabsBefore = await run.window.locator('.pw-tab').count();
    await run.window.click('button[title="Open PDF (Ctrl+O)"]');
    await run.window.waitForTimeout(400);
    assert.equal(await run.window.locator('.pw-tab').count(), tabsBefore);
  });

  it('closes documents and releases their pages', async () => {
    while ((await run.window.locator('.pw-tab').count()) > 0) {
      await run.window.locator('.pw-tab-close').first().click();
    }
    assert.equal(await run.window.locator('.pw-page').count(), 0, 'no page elements remain');
    assert.equal(await run.window.locator(`${ACTIVE_HOST} canvas`).count(), 0);
  });
});

describe('real Electron: shutdown', suite, () => {
  it('closes the window and the process exits cleanly', async () => {
    const run = await launch();
    const child = run.app.process();
    const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
    await run.app.close();
    const code = await Promise.race([
      exited,
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 15_000)),
    ]);
    assert.notEqual(code, 'timeout', 'process exited within 15 seconds');
    assert.ok(code === 0 || code === null, `clean exit code, got ${String(code)}`);
  });
});
