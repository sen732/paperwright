/**
 * End-to-end tests of Phase 2 page editing through the real UI in a real browser engine.
 * The desktop bridge (window.paperwright) is replaced by a Node-backed fake whose Save/Save As/export
 * calls go through the REAL main-process handlers and file committer, writing real files. Every file
 * the app saves is then checked with qpdf, poppler and pdf.js (independent of the app's own code).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { Page } from 'playwright';
import { DocumentRegistry } from '../../src/main/documents';
import { createIpcHandlers } from '../../src/main/ipc-handlers';
import { commitFile } from '../../src/main/save/file-committer';
import { hostCommitDeps } from '../support/host-commit';
import { PaperwrightError } from '../../src/shared/errors';
import { APP_ENTRY_URL } from '../../src/main/security';
import { IPC_CHANNELS } from '../../src/shared/ipc';
import { openApp, startHarness, waitForTabCount, type AppSession, type Harness } from './harness';
import { assertValidPdf } from '../support/edit-assertions';
import { makeFeatureDoc, makeSignedLookingDoc } from '../support/edit-fixtures';
import { inspect, pageNumbers } from '../support/edit-inspect';

let h: Harness;
before(async () => {
  h = await startHarness();
});
after(async () => {
  await h?.close();
});

interface Bridge {
  /** Paths the next open dialog will return. */
  nextOpen: string[];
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
}

const trusted = { senderFrame: { url: APP_ENTRY_URL } };
const toArray = (value: unknown): Uint8Array => Uint8Array.from(value as number[]);

async function openEditorApp(): Promise<{ app: AppSession; page: Page; bridge: Bridge }> {
  const app = await openApp(h);
  const { page } = app;
  const bridge: Bridge = { nextOpen: [], nextSave: null, nextFolder: null, nextPick: null, saves: 0, helperProblem: null, dirty: -1, registry: new DocumentRegistry() };
  const handlers = createIpcHandlers({
    registry: bridge.registry,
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
    const real = args.map((a) => (Array.isArray(a) && a.every((x) => typeof x === 'number') && a.length > 4 ? toArray(a) : a));
    if (channel === IPC_CHANNELS.reportDirtyCount) bridge.dirty = args[0] as number;
    const out = await handler(trusted, ...(channel === IPC_CHANNELS.exportPdfParts ? [(args[0] as number[][]).map(toArray), args[1]] : real));
    return JSON.stringify(out, (_k, v) => (v instanceof Uint8Array ? { __u8: Array.from(v) } : v));
  });
  await page.evaluate(`(() => {
    const call = async (channel, args) => {
      const prepared = args.map((a) => (a instanceof Uint8Array ? Array.from(a) : Array.isArray(a) ? a.map((x) => (x instanceof Uint8Array ? Array.from(x) : x)) : a));
      const text = await window.__pwCall(channel, prepared);
      return JSON.parse(text, (_k, v) => (v && typeof v === 'object' && v.__u8 ? new Uint8Array(v.__u8) : v));
    };
    window.paperwright = {
      openPdfFiles: () => call('paperwright:open-pdf-files', []),
      pickPdfFile: () => call('paperwright:pick-pdf-file', []),
      saveFile: (id, bytes, opts) => call('paperwright:save-file', opts === undefined ? [id, bytes] : [id, bytes, opts]),
      saveFileAs: (id, bytes, opts) => call('paperwright:save-file-as', opts === undefined ? [id, bytes] : [id, bytes, opts]),
      exportPdf: (bytes, name) => call('paperwright:export-pdf', [bytes, name]),
      exportPdfParts: (parts, base) => call('paperwright:export-pdf-parts', [parts, base]),
      closeFile: (id) => call('paperwright:close-file', [id]),
      reportDirtyCount: (n) => call('paperwright:report-dirty-count', [n]),
    };
  })()`);
  return { app, page, bridge };
}

function writeDoc(name: string, bytes: Uint8Array): string {
  return h.writePdf(name, bytes);
}

async function openOnDisk(page: Page, bridge: Bridge, files: string[], expectedTabs: number): Promise<void> {
  bridge.nextOpen = files;
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  await waitForTabCount(page, expectedTabs);
  await waitForThumbs(page);
}

async function waitForThumbs(page: Page, count?: number): Promise<void> {
  await page.waitForFunction(
    (n) => {
      const items = document.querySelectorAll('.pw-thumb-host:not([hidden]) .pw-thumb');
      return items.length > 0 && (n === undefined || items.length === n);
    },
    count,
    { timeout: 20_000 },
  );
}

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const pickThumb = (page: Page, n: number, modifiers: Array<'Control' | 'Shift'> = []) =>
  page.locator(`.pw-thumb-host:not([hidden]) .pw-thumb[data-page="${n}"]`).click({ modifiers });
async function thumbCount(page: Page): Promise<number> {
  return page.locator('.pw-thumb-host:not([hidden]) .pw-thumb').count();
}
async function isDirty(page: Page): Promise<boolean> {
  return (await page.getByTestId('dirty-indicator').count()) > 0;
}
/** Adds what the app is showing (notice text, console errors) to a wait that timed out, so a failure explains itself. */
async function explainTimeout<T>(page: Page, work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    const notice = await page.locator('.pw-notice').allTextContents().catch(() => []);
    const bar = await page.evaluate(() => Array.from(document.querySelectorAll('.pw-pagebar button')).map((b) => `${b.textContent}${(b as HTMLButtonElement).disabled ? '(disabled)' : ''}`).join(' | ')).catch(() => '');
    throw new Error(`${error instanceof Error ? error.message : String(error)}\nApp notices: ${JSON.stringify(notice)}\nPage toolbar: ${bar}`, { cause: error });
  }
}
async function expectThumbCount(page: Page, n: number): Promise<void> {
  await explainTimeout(page, page.waitForFunction((c) => document.querySelectorAll('.pw-thumb-host:not([hidden]) .pw-thumb').length === c, n, { timeout: 20_000 }));
}
async function expectDirty(page: Page, dirty: boolean): Promise<void> {
  await explainTimeout(page, page.waitForFunction((d) => (document.querySelectorAll('[data-testid="dirty-indicator"]').length > 0) === d, dirty, { timeout: 20_000 }));
}
async function expect_dirty_reported(page: Page, bridge: Bridge, n: number): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (bridge.dirty !== n && Date.now() < deadline) await page.waitForTimeout(50);
  assert.equal(bridge.dirty, n, 'unsaved-document count reported to the main process');
}
async function onDisk(file: string): Promise<Uint8Array> {
  return new Uint8Array(fs.readFileSync(file));
}

describe('editing and saving through the interface', () => {
  it('rotate selected pages, undo/redo, save in place, and the saved file is a valid PDF with the rotation', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('rotate.pdf', await makeFeatureDoc({ pages: 6, links: true, outlines: true, labels: true }));
      await openOnDisk(page, bridge, [file], 1);
      assert.equal(await thumbCount(page), 6);
      assert.equal(await isDirty(page), false);
      assert.equal(await button(page, 'Save').isDisabled(), true, 'nothing to save yet');

      await pickThumb(page, 2);
      await pickThumb(page, 4, ['Control']);
      assert.match((await page.locator('.pw-selection-label').textContent()) ?? '', /2 pages selected/);
      await button(page, 'Rotate ⟳').click();
      await expectDirty(page, true);
      await waitForThumbs(page, 6);

      await button(page, 'Undo').click();
      await expectDirty(page, false);
      await button(page, 'Redo').click();
      await expectDirty(page, true);
      await page.waitForFunction(() => true);
      await expect_dirty_reported(page, bridge, 1);

      await button(page, 'Save').click();
      await expectDirty(page, false);
      const saved = await onDisk(file);
      const ins = await assertValidPdf(saved, 6, 'saved rotate.pdf');
      assert.deepEqual(ins.rotations, [0, 90, 0, 90, 0, 0]);
      assert.deepEqual(pageNumbers(ins), [1, 2, 3, 4, 5, 6]);
      assert.deepEqual(app.problems, []);
      assert.deepEqual(app.externalRequests, []);
      assert.equal(bridge.dirty, 0, 'the main process knows nothing is unsaved after saving');
    } finally {
      await app.close();
    }
  });

  it('delete pages, undo, redo, then Save with Ctrl+S and Ctrl+Z / Ctrl+Y shortcuts', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('delete.pdf', await makeFeatureDoc({ pages: 6, links: true, outlines: true, labels: true, forms: true }));
      await openOnDisk(page, bridge, [file], 1);
      await pickThumb(page, 3);
      await button(page, 'Delete').click();
      await expectThumbCount(page, 5);
      await page.keyboard.press('Control+z');
      await expectThumbCount(page, 6);
      await expectDirty(page, false);
      await page.keyboard.press('Control+y');
      await expectThumbCount(page, 5);
      await page.keyboard.press('Control+s');
      await expectDirty(page, false);
      const ins = await assertValidPdf(await onDisk(file), 5, 'saved delete.pdf');
      assert.deepEqual(pageNumbers(ins), [1, 2, 4, 5, 6]);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('duplicate, insert blank, move down/up, and rotate counter-clockwise produce the expected page order', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('order.pdf', await makeFeatureDoc({ pages: 4 }));
      await openOnDisk(page, bridge, [file], 1);
      await pickThumb(page, 1);
      await button(page, 'Duplicate').click();
      await expectThumbCount(page, 5); // 1 1 2 3 4
      await pickThumb(page, 5);
      await button(page, 'Move up').click();
      await page.waitForTimeout(300);
      await waitForThumbs(page, 5); // 1 1 2 4 3
      await pickThumb(page, 2);
      await button(page, 'Insert blank').click();
      await expectThumbCount(page, 6); // 1 1 blank 2 4 3
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const ins = await assertValidPdf(await onDisk(file), 6, 'saved order.pdf');
      assert.deepEqual(pageNumbers(ins), [1, 1, -1, 2, 4, 3]);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('drag-and-drop reorders pages in the thumbnail panel', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('drag.pdf', await makeFeatureDoc({ pages: 5 }));
      await openOnDisk(page, bridge, [file], 1);
      const strip = page.locator('.pw-thumb-host:not([hidden]) .pw-thumbs');
      const box = (await strip.boundingBox())!;
      const last = page.locator('.pw-thumb-host:not([hidden]) .pw-thumb[data-page="5"]');
      await last.scrollIntoViewIfNeeded();
      const from = page.locator('.pw-thumb-host:not([hidden]) .pw-thumb[data-page="1"]');
      await from.scrollIntoViewIfNeeded();
      // Drop in the top part of the strip, before page 2.
      await from.dragTo(strip, { targetPosition: { x: box.width / 2, y: 4 } });
      await page.waitForTimeout(300);
      // Page 1 dropped before page 1 is a no-op; now drag page 3 to the very top.
      await page.locator('.pw-thumb-host:not([hidden]) .pw-thumb[data-page="3"]').scrollIntoViewIfNeeded();
      await page.locator('.pw-thumb-host:not([hidden]) .pw-thumb[data-page="3"]').dragTo(strip, { targetPosition: { x: box.width / 2, y: 2 } });
      await expectDirty(page, true);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const ins = await assertValidPdf(await onDisk(file), 5, 'saved drag.pdf');
      assert.deepEqual(pageNumbers(ins), [3, 1, 2, 4, 5]);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('Save As writes a new file and leaves the original untouched; later Save goes to the new file', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const original = await makeFeatureDoc({ pages: 3 });
      const file = writeDoc('orig.pdf', original);
      await openOnDisk(page, bridge, [file], 1);
      await pickThumb(page, 1);
      await button(page, 'Delete').click();
      await expectThumbCount(page, 2);
      const copy = path.join(h.tmpDir, 'copy.pdf');
      bridge.nextSave = copy;
      await button(page, 'Save As…').click();
      await expectDirty(page, false);
      assert.deepEqual(await onDisk(file), original, 'the original file is untouched');
      await assertValidPdf(await onDisk(copy), 2, 'copy.pdf');
      assert.equal(await page.getByRole('tab', { name: 'copy.pdf' }).count(), 1, 'the tab is renamed');
      await pickThumb(page, 1);
      await button(page, 'Rotate ⟳').click();
      await button(page, 'Save').click();
      await expectDirty(page, false);
      assert.equal((await inspect(await onDisk(copy))).rotations[0], 90);
      assert.deepEqual(await onDisk(file), original);
    } finally {
      await app.close();
    }
  });

  it('closing a changed document asks first; Don’t save keeps the file as it was, Cancel keeps the tab', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const original = await makeFeatureDoc({ pages: 3 });
      const file = writeDoc('close.pdf', original);
      await openOnDisk(page, bridge, [file], 1);
      await pickThumb(page, 1);
      await button(page, 'Delete').click();
      await expectDirty(page, true);
      await page.getByRole('button', { name: 'Close close.pdf' }).click();
      await page.getByTestId('close-dialog').waitFor();
      await page.getByRole('button', { name: 'Cancel' }).click();
      assert.equal(await page.locator('.pw-tab').count(), 1);
      await page.getByRole('button', { name: 'Close close.pdf' }).click();
      await page.getByRole('button', { name: 'Don’t save' }).click();
      await waitForTabCount(page, 0);
      assert.deepEqual(await onDisk(file), original);

      // Save from the prompt writes the file, then closes.
      await openOnDisk(page, bridge, [file], 1);
      await pickThumb(page, 2);
      await button(page, 'Delete').click();
      await expectDirty(page, true);
      await page.keyboard.press('Control+w');
      await page.getByRole('button', { name: 'Save', exact: true }).last().click();
      await waitForTabCount(page, 0);
      await assertValidPdf(await onDisk(file), 2, 'saved from the close prompt');
    } finally {
      await app.close();
    }
  });

  it('extract pages to a new file that opens in a new tab; the source is unchanged', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const original = await makeFeatureDoc({ pages: 6, links: true, outlines: true, labels: true });
      const file = writeDoc('src.pdf', original);
      await openOnDisk(page, bridge, [file], 1);
      await pickThumb(page, 2);
      await pickThumb(page, 4, ['Shift']);
      await button(page, 'Extract…').click();
      const input = page.getByLabel('Pages to extract');
      assert.equal(await input.inputValue(), '2-4');
      const out = path.join(h.tmpDir, 'extracted.pdf');
      bridge.nextSave = out;
      await page.getByRole('button', { name: 'Extract', exact: true }).click();
      await waitForTabCount(page, 2);
      const ins = await assertValidPdf(await onDisk(out), 3, 'extracted.pdf');
      assert.deepEqual(pageNumbers(ins), [2, 3, 4]);
      assert.deepEqual(await onDisk(file), original);
      await expectDirty(page, false);
    } finally {
      await app.close();
    }
  });

  it('invalid extract ranges are rejected in the dialog without touching anything', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('range.pdf', await makeFeatureDoc({ pages: 3 }));
      await openOnDisk(page, bridge, [file], 1);
      await button(page, 'Extract…').click();
      await page.getByLabel('Pages to extract').fill('9');
      assert.equal(await page.getByRole('button', { name: 'Extract', exact: true }).isDisabled(), true);
      await page.getByLabel('Pages to extract').fill('2-');
      assert.equal(await page.getByRole('button', { name: 'Extract', exact: true }).isDisabled(), false);
      await page.keyboard.press('Escape');
      assert.equal(await page.getByTestId('extract-dialog').count(), 0);
    } finally {
      await app.close();
    }
  });

  it('merge two documents into a new file; split a document into several files', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const a = writeDoc('a.pdf', await makeFeatureDoc({ pages: 2, label: 'A' }));
      const b = writeDoc('b.pdf', await makeFeatureDoc({ pages: 3, label: 'B', links: true }));
      await openOnDisk(page, bridge, [a, b], 2);
      await button(page, 'Merge…').click();
      await page.getByRole('button', { name: 'Move a.pdf down' }).click();
      const merged = path.join(h.tmpDir, 'merged.pdf');
      bridge.nextSave = merged;
      await page.getByRole('button', { name: 'Merge', exact: true }).click();
      await waitForTabCount(page, 3);
      const ins = await assertValidPdf(await onDisk(merged), 5, 'merged.pdf');
      assert.deepEqual(ins.texts.map((t) => t.replace(/\s+/g, ' ')), ['BPage 1', 'BPage 2', 'BPage 3', 'APage 1', 'APage 2'], 'b.pdf moved first');

      await waitForThumbs(page, 5);
      await button(page, 'Split…').click();
      await page.getByLabel('Pages per file').fill('2');
      const folder = fs.mkdtempSync(path.join(h.tmpDir, 'split-'));
      bridge.nextFolder = folder;
      await page.getByRole('button', { name: 'Split', exact: true }).last().click();
      await page.waitForFunction(() => document.querySelector('.pw-notice pre')?.textContent?.includes('Saved 3 files') === true, undefined, { timeout: 20_000 });
      const names = fs.readdirSync(folder).sort();
      assert.deepEqual(names, ['merged-1.pdf', 'merged-2.pdf', 'merged-3.pdf']);
      const sizes = [2, 2, 1];
      for (const [i, name] of names.entries()) await assertValidPdf(await onDisk(path.join(folder, name)), sizes[i] as number, name);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('insert pages from another file after the selected page', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const a = writeDoc('base.pdf', await makeFeatureDoc({ pages: 3, label: 'A' }));
      const b = writeDoc('extra.pdf', await makeFeatureDoc({ pages: 2, label: 'X' }));
      await openOnDisk(page, bridge, [a], 1);
      await pickThumb(page, 2);
      bridge.nextPick = b;
      await button(page, 'Insert from file…').click();
      await expectThumbCount(page, 5);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const ins = await assertValidPdf(await onDisk(a), 5, 'saved base.pdf');
      assert.deepEqual(ins.texts.map((t) => t.replace(/\s+/g, ' ')), ['APage 1', 'APage 2', 'XPage 1', 'XPage 2', 'APage 3']);
    } finally {
      await app.close();
    }
  });

  it('a document with a digital signature opens read-only, explains why, and cannot be changed', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('signed.pdf', await makeSignedLookingDoc());
      await openOnDisk(page, bridge, [file], 1);
      await page.getByTestId('read-only-banner').waitFor();
      assert.match((await page.getByTestId('read-only-banner').textContent()) ?? '', /signature/i);
      assert.equal(await button(page, 'Delete').isDisabled(), true);
      assert.equal(await button(page, 'Rotate ⟳').isDisabled(), true);
      assert.equal(await button(page, 'Save').isDisabled(), true);
    } finally {
      await app.close();
    }
  });

  it('keeps the reading position and zoom when the document is reloaded after an edit', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('pos.pdf', await makeFeatureDoc({ pages: 8 }));
      await openOnDisk(page, bridge, [file], 1);
      await page.getByRole('button', { name: '+', exact: true }).click();
      const zoomBefore = await page.textContent('[aria-label="Zoom level"]');
      await pickThumb(page, 6);
      await page.waitForFunction(() => (document.querySelector('input[aria-label="Page number"]') as HTMLInputElement).value === '6');
      await button(page, 'Rotate ⟳').click();
      await expectDirty(page, true);
      await page.waitForTimeout(500);
      assert.equal(await page.textContent('[aria-label="Zoom level"]'), zoomBefore);
      await page.waitForFunction(() => (document.querySelector('input[aria-label="Page number"]') as HTMLInputElement).value === '6', undefined, { timeout: 10_000 });
    } finally {
      await app.close();
    }
  });

  it('a failed save keeps the document dirty and reports why; saving works again once the problem is fixed', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const dir = fs.mkdtempSync(path.join(h.tmpDir, 'gone-'));
      const file = path.join(dir, 'fail.pdf');
      fs.writeFileSync(file, await makeFeatureDoc({ pages: 3 }));
      await openOnDisk(page, bridge, [file], 1);
      await pickThumb(page, 1);
      await button(page, 'Delete').click();
      await expectDirty(page, true);
      fs.rmSync(dir, { recursive: true, force: true }); // the folder disappears (drive removed, folder deleted...)
      await button(page, 'Save').click();
      await page.locator('.pw-notice[role="alert"] pre').waitFor();
      assert.match((await page.locator('.pw-notice[role="alert"] pre').textContent()) ?? '', /could not be saved|cannot write/i);
      await expectDirty(page, true);
      assert.equal(fs.existsSync(dir), false, 'nothing was recreated behind the user’s back');
      fs.mkdirSync(dir);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      await assertValidPdf(await onDisk(file), 2, 'saved after recovery');
    } finally {
      await app.close();
    }
  });

  it('refuses to overwrite a file another program changed; Cancel keeps the edit, Overwrite then saves it', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('conflict.pdf', await makeFeatureDoc({ pages: 3 }));
      await openOnDisk(page, bridge, [file], 1);
      await pickThumb(page, 1);
      await button(page, 'Rotate ⟳').click();
      await expectDirty(page, true);
      await new Promise((r) => setTimeout(r, 30));
      const theirs = await makeFeatureDoc({ pages: 2, label: 'other' });
      fs.writeFileSync(file, theirs);
      fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
      await button(page, 'Save').click();
      await page.getByTestId('conflict-dialog').waitFor();
      assert.deepEqual(await onDisk(file), theirs, 'the other program’s version is untouched');
      await button(page, 'Cancel').click();
      await page.getByTestId('conflict-dialog').waitFor({ state: 'detached' });
      await expectDirty(page, true);
      assert.deepEqual(await onDisk(file), theirs);
      await button(page, 'Save').click();
      await page.getByTestId('conflict-dialog').waitFor();
      await button(page, 'Overwrite').click();
      await expectDirty(page, false);
      const ins = await assertValidPdf(await onDisk(file), 3, 'overwritten after confirmation');
      assert.equal(ins.rotations[0], 90);
    } finally {
      await app.close();
    }
  });

  it('Keep backup saves the previous version next to the file and remembers the choice', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const original = await makeFeatureDoc({ pages: 3 });
      const file = writeDoc('backup.pdf', original);
      await openOnDisk(page, bridge, [file], 1);
      await page.getByLabel('Keep backup').check();
      await pickThumb(page, 2);
      await button(page, 'Delete').click();
      await expectDirty(page, true);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      await assertValidPdf(await onDisk(file), 2, 'saved with backup');
      assert.deepEqual(await onDisk(path.join(path.dirname(file), 'backup.bak')), original, 'the backup holds the previous version');
      assert.equal(await page.evaluate(() => window.localStorage.getItem('pw.keepBackup')), '1');
    } finally {
      await app.close();
    }
  });

  it('without the Windows helper, overwrite is refused with an explanation and Save As still works', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const original = await makeFeatureDoc({ pages: 3 });
      const file = writeDoc('nohelper.pdf', original);
      await openOnDisk(page, bridge, [file], 1);
      bridge.helperProblem = 'The Windows file-replacement helper is missing.';
      await pickThumb(page, 1);
      await button(page, 'Delete').click();
      await expectDirty(page, true);
      await button(page, 'Save').click();
      await page.locator('.pw-notice[role="alert"] pre').waitFor();
      assert.match((await page.locator('.pw-notice[role="alert"] pre').textContent()) ?? '', /helper is missing[\s\S]*Save As/);
      await expectDirty(page, true);
      assert.deepEqual(await onDisk(file), original, 'the original was not touched');
      const copy = path.join(path.dirname(file), 'nohelper-copy.pdf');
      bridge.nextSave = copy;
      await button(page, 'Save As…').click();
      await expectDirty(page, false);
      await assertValidPdf(await onDisk(copy), 2, 'Save As without the helper');
      assert.deepEqual(await onDisk(file), original);
    } finally {
      await app.close();
    }
  });
});
