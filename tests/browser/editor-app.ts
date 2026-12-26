/**
 * Shared kit for browser tests that drive the real UI with a Node-backed desktop bridge: the main-process
 * handlers and file committer are the REAL ones; only the OS dialogs are scripted.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { Page } from 'playwright';
import { toolbarControl } from '../support/toolbar';
import { DocumentRegistry } from '../../src/main/documents';
import { createIpcHandlers } from '../../src/main/ipc-handlers';
import { createUserData, type UserData } from '../../src/main/userdata/handlers';
import os from 'node:os';
import path from 'node:path';
import type { PrintableContents, SystemPrintOptions } from '../../src/main/print';
import { commitFile } from '../../src/main/save/file-committer';
import { hostCommitDeps } from '../support/host-commit';
import { PaperwrightError } from '../../src/shared/errors';
import { APP_ENTRY_URL } from '../../src/main/security';
import { IPC_CHANNELS } from '../../src/shared/ipc';
import { openApp, waitForTabCount, type AppSession, type Harness } from './harness';

let h: Harness;
/** Tells the kit which harness (browser + temp dir) the calling test file started. */
export function useHarness(harness: Harness): void {
  h = harness;
}

export interface Bridge {
  /** Paths the next open dialog will return. */
  nextOpen: string[];
  /** Paths Windows asked to open, waiting for the page to take them. */
  launch: string[];
  /** The page-side bridge, for tests that install it before the page's own start-up code. */
  shim: string;
  /** Path the next save/export dialog will return. */
  nextSave: string | null;
  nextFolder: string | null;
  nextPick: string | null;
  saves: number;
  /** When set, overwriting an existing file is refused exactly as the committer does without the Windows helper. */
  helperProblem: string | null;
  /** Last unsaved-document count reported to the main process. */
  dirty: number;
  registry: DocumentRegistry;
  /** The app's own data (preferences, recent list, recovery copies): real stores in a folder that can outlive one window. */
  userData: UserData;
  userDataDir: string;
  /** What reached the system's printing: the options, and the paper Chromium would have printed (as a PDF). */
  printed: Array<{ options: SystemPrintOptions; pdf: Uint8Array }>;
  /** How the system's print dialog ends. */
  printAnswer: { success: boolean; reason: string };
}

const trusted = { senderFrame: { url: APP_ENTRY_URL } };
const toArray = (value: unknown): Uint8Array => Uint8Array.from(value as number[]);

export async function openEditorApp(options: { deviceScaleFactor?: number; userDataDir?: string; instance?: string; viewport?: { width: number; height: number }; startup?: boolean } = {}): Promise<{ app: AppSession; page: Page; bridge: Bridge }> {
  const app = await openApp(h, options);
  const { page } = app;
  const userDataDir = options.userDataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'pw-userdata-'));
  const bridge: Bridge = { nextOpen: [], launch: [], shim: '', nextSave: null, nextFolder: null, nextPick: null, saves: 0, helperProblem: null, dirty: -1, registry: new DocumentRegistry(), userData: createUserData(userDataDir, options.instance), userDataDir, printed: [], printAnswer: { success: true, reason: '' } };
  const sender: PrintableContents = {
    print: (printOptions, callback) => {
      page.pdf({ preferCSSPageSize: true, printBackground: true }).then(
        (pdf) => {
          bridge.printed.push({ options: printOptions, pdf: new Uint8Array(pdf) });
          callback(bridge.printAnswer.success, bridge.printAnswer.reason);
        },
        (error: unknown) => callback(false, String(error)),
      );
    },
  };
  const handlers = createIpcHandlers({
    registry: bridge.registry,
    userData: bridge.userData,
    takeLaunchFiles: () => bridge.launch.splice(0),
    platform: process.platform,
    commit: async (target, bytes, options) => {
      bridge.saves++;
      if (bridge.helperProblem && fs.existsSync(target)) {
        throw new PaperwrightError('save-refused', `${bridge.helperProblem} Existing files are not overwritten without it. Save As to a new name works.`);
      }
      return commitFile(target, bytes, hostCommitDeps(), options);
    },
    dialog: {
      showOpenDialog: async (options) => {
        if (options.properties.includes('openDirectory')) {
          return bridge.nextFolder ? { canceled: false, filePaths: [bridge.nextFolder] } : { canceled: true, filePaths: [] };
        }
        if (!options.properties.includes('multiSelections')) {
          const p = bridge.nextPick;
          bridge.nextPick = null;
          return p ? { canceled: false, filePaths: [p] } : { canceled: true, filePaths: [] };
        }
        const files = bridge.nextOpen;
        bridge.nextOpen = [];
        return { canceled: files.length === 0, filePaths: files };
      },
      showSaveDialog: async () => {
        const p = bridge.nextSave;
        bridge.nextSave = null;
        return p ? { canceled: false, filePath: p } : { canceled: true };
      },
    },
  });
  // Arrays cross the Playwright boundary; the in-page shim rebuilds Uint8Arrays on both sides.
  await page.exposeFunction('__pwCall', async (channel: string, args: unknown[]) => {
    const handler = handlers[channel as keyof typeof handlers];
    if (channel === IPC_CHANNELS.ocrRecognize) args = [{ ...(args[0] as object), png: toArray((args[0] as { png: number[] }).png) }];
    if (channel === IPC_CHANNELS.convertOffice) args = [{ ...(args[0] as object), bytes: toArray((args[0] as { bytes: number[] }).bytes) }];
    const real = args.map((a) => (Array.isArray(a) && a.every((x) => typeof x === 'number') && a.length > 4 ? toArray(a) : a));
    if (channel === IPC_CHANNELS.reportDirtyCount) bridge.dirty = args[0] as number;
    const out = await handler({ ...trusted, sender }, ...(channel === IPC_CHANNELS.exportPdfParts ? [(args[0] as number[][]).map(toArray), args[1]] : channel === IPC_CHANNELS.exportFiles ? [(args[0] as Array<{ name: string; bytes: number[] }>).map((i) => ({ name: i.name, bytes: toArray(i.bytes) })), args[1]] : channel === IPC_CHANNELS.exportMoreFiles ? [args[0], (args[1] as Array<{ name: string; bytes: number[] }>).map((i) => ({ name: i.name, bytes: toArray(i.bytes) }))] : real));
    return JSON.stringify(out ?? null, (_k, v) => (v instanceof Uint8Array ? { __u8: Array.from(v) } : v));
  });
  const shim = `(() => {
    const call = async (channel, args) => {
      const prepared = args.map((a) => (a instanceof Uint8Array ? Array.from(a) : Array.isArray(a) ? a.map((x) => (x instanceof Uint8Array ? Array.from(x) : x)) : a));
      const text = await window.__pwCall(channel, prepared);
      return JSON.parse(text, (_k, v) => (v && typeof v === 'object' && v.__u8 ? new Uint8Array(v.__u8) : v));
    };
    window.paperwright = {
      openPdfFiles: () => call('paperwright:open-pdf-files', []),
      pickPdfFile: () => call('paperwright:pick-pdf-file', []),
      pickPdfFiles: () => call('paperwright:pick-pdf-files', []),
      pickDataFile: () => call('paperwright:pick-data-file', []),
      exportFile: (bytes, name) => call('paperwright:export-file', [bytes, name]),
      exportFiles: (items, title) => call('paperwright:export-files', [items, title]),
      exportMoreFiles: (token, items) => call('paperwright:export-more-files', [token, items]),
      saveFile: (id, bytes, opts) => call('paperwright:save-file', opts === undefined ? [id, bytes] : [id, bytes, opts]),
      saveFileAs: (id, bytes, opts) => call('paperwright:save-file-as', opts === undefined ? [id, bytes] : [id, bytes, opts]),
      exportPdf: (bytes, name) => call('paperwright:export-pdf', [bytes, name]),
      exportPdfParts: (parts, base) => call('paperwright:export-pdf-parts', [parts, base]),
      pickConvertFiles: () => call('paperwright:pick-convert-files', []),
      convertStatus: () => call('paperwright:convert-status', []),
      convertOffice: (request) => call('paperwright:convert-office', [{ ...request, bytes: Array.from(request.bytes) }]),
      convertCancel: (id) => call('paperwright:convert-cancel', [id]),
      ocrStatus: () => call('paperwright:ocr-status', []),
      ocrRecognize: (request) => call('paperwright:ocr-recognize', [{ ...request, png: Array.from(request.png) }]),
      ocrCancel: (id) => call('paperwright:ocr-cancel', [id]),
      closeFile: (id) => call('paperwright:close-file', [id]),
      reportDirtyCount: (n) => call('paperwright:report-dirty-count', [n]),
      getPreferences: () => call('paperwright:get-preferences', []),
      setPreferences: (patch) => call('paperwright:set-preferences', [patch]),
      listRecent: () => call('paperwright:list-recent', []),
      openRecent: (id) => call('paperwright:open-recent', [id]),
      forgetRecent: (id) => call('paperwright:forget-recent', [id]),
      locateRecent: (id) => call('paperwright:locate-recent', [id]),
      reportOpenDocuments: (ids) => call('paperwright:report-open-documents', [ids]),
      restoreSession: () => call('paperwright:restore-session', []),
      takeLaunchFiles: () => call('paperwright:take-launch-files', []),
      onLaunchFiles: (listener) => {
        window.addEventListener('pw-launch-files', listener);
        return () => window.removeEventListener('pw-launch-files', listener);
      },
      recoveryWrite: (info, bytes) => call('paperwright:recovery-write', [info, bytes]),
      recoveryDiscard: (key) => call('paperwright:recovery-discard', [key]),
      recoveryList: () => call('paperwright:recovery-list', []),
      recoveryOpen: (id) => call('paperwright:recovery-open', [id]),
      recoveryForget: (id) => call('paperwright:recovery-forget', [id]),
      print: (request) => call('paperwright:print', [request]),
      listFonts: () => call('paperwright:list-fonts', []),
      readFont: (id) => call('paperwright:read-font', [id]),
      searchIndex: (what, argument) => call('paperwright:search-index', [what, argument]),
    };
  })()`;
  bridge.shim = shim;
  await page.evaluate(shim);
  if (options.startup) {
    // The bridge exists before the page's own startup code runs (preferences, recovery, restored session).
    await page.addInitScript(shim);
    await page.reload();
    await page.waitForSelector('.pw-app');
  }
  return { app, page, bridge };
}

export function writeDoc(name: string, bytes: Uint8Array): string {
  return h.writePdf(name, bytes);
}

export async function openOnDisk(page: Page, bridge: Bridge, files: string[], expectedTabs: number): Promise<void> {
  bridge.nextOpen = files;
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  await waitForTabCount(page, expectedTabs);
  await waitForThumbs(page);
}

export async function waitForThumbs(page: Page, count?: number): Promise<void> {
  await page.waitForFunction(
    (n) => {
      const items = document.querySelectorAll('.pw-thumb-host:not([hidden]) .pw-thumb');
      return items.length > 0 && (n === undefined || items.length === n);
    },
    count,
    { timeout: 20_000 },
  );
}

export const button = (page: Page, name: string) => toolbarControl(page, page.getByRole('button', { name, exact: true }));
export const pickThumb = (page: Page, n: number, modifiers: Array<'Control' | 'Shift'> = []) =>
  page.locator(`.pw-thumb-host:not([hidden]) .pw-thumb[data-page="${n}"]`).click({ modifiers });
export async function thumbCount(page: Page): Promise<number> {
  return page.locator('.pw-thumb-host:not([hidden]) .pw-thumb').count();
}
export async function isDirty(page: Page): Promise<boolean> {
  return (await page.getByTestId('dirty-indicator').count()) > 0;
}
/** Adds what the app is showing (notice text, console errors) to a wait that timed out, so a failure explains itself. */
export async function explainTimeout<T>(page: Page, work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    const notice = await page.locator('.pw-notice').allTextContents().catch(() => []);
    const bar = await page.evaluate(() => Array.from(document.querySelectorAll('.pw-pagebar button')).map((b) => `${b.textContent}${(b as HTMLButtonElement).disabled ? '(disabled)' : ''}`).join(' | ')).catch(() => '');
    throw new Error(`${error instanceof Error ? error.message : String(error)}\nApp notices: ${JSON.stringify(notice)}\nPage toolbar: ${bar}`, { cause: error });
  }
}
export async function expectThumbCount(page: Page, n: number): Promise<void> {
  await explainTimeout(page, page.waitForFunction((c) => document.querySelectorAll('.pw-thumb-host:not([hidden]) .pw-thumb').length === c, n, { timeout: 20_000 }));
}
export async function expectDirty(page: Page, dirty: boolean): Promise<void> {
  await explainTimeout(page, page.waitForFunction((d) => (document.querySelectorAll('[data-testid="dirty-indicator"]').length > 0) === d, dirty, { timeout: 20_000 }));
}
export async function expect_dirty_reported(page: Page, bridge: Bridge, n: number): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (bridge.dirty !== n && Date.now() < deadline) await page.waitForTimeout(50);
  assert.equal(bridge.dirty, n, 'unsaved-document count reported to the main process');
}
export async function onDisk(file: string): Promise<Uint8Array> {
  return new Uint8Array(fs.readFileSync(file));
}
