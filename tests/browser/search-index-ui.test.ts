/** Searching an indexed folder in the application: added, searched, changed, opened from a result, and removed again. */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { openEditorApp, openOnDisk, useHarness, writeDoc } from './editor-app';
import { startHarness, waitForPageRendered, type Harness } from './harness';

let harness: Harness;
before(async () => {
  harness = await startHarness();
  useHarness(harness);
});
after(async () => harness?.close());

async function make(...pages: string[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const text of pages) doc.addPage([612, 792]).drawText(text, { x: 72, y: 700, size: 14, font });
  return doc.save();
}

describe('folder index, in the application', () => {
  it('indexes a folder, finds text in files that are not open, notices a changed file, opens a result and forgets the folder', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-index-ui-'));
    const userDataDir = path.join(root, 'data');
    const folder = path.join(root, 'Invoices');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'one.pdf'), await make('Papaya first', 'nothing', 'Papaya last'));
    fs.writeFileSync(path.join(folder, 'two.pdf'), await make('Mango only'));
    fs.writeFileSync(path.join(folder, 'broken.pdf'), 'this is not a PDF');
    const open = writeDoc('open-doc.pdf', await make('Papaya open'));
    const { app, page, bridge } = await openEditorApp({ userDataDir });
    try {
      await openOnDisk(page, bridge, [open], 1);
      await waitForPageRendered(page, 1);
      await page.keyboard.press('Control+f');
      const panel = page.getByTestId('search-panel');
      const search = async (): Promise<string[]> => {
        await panel.getByTestId('search-input').fill('papaya');
        await panel.getByTestId('search-run').click();
        await panel.getByTestId('search-status').getByText(/match/).waitFor();
        return (await panel.locator('.pw-search-doc').allInnerTexts()).map((t) => t.replace(/\s+/g, ' ').trim());
      };
      assert.deepEqual(await search(), ['open-doc.pdf — 1 match']);
      await panel.getByTestId('search-index').locator('summary').click();
      bridge.nextFolder = folder;
      await panel.getByTestId('index-add').click();
      await panel.getByTestId('index-folder').getByText('Invoices: 2 files, 1 not readable').waitFor();
      await panel.getByText(/1 file could not be indexed/).waitFor();
      assert.deepEqual(await search(), ['open-doc.pdf — 1 match', 'one.pdf — 2 matches', 'two.pdf — 0 matches']);
      // a changed file is read again by the next search
      fs.writeFileSync(path.join(folder, 'two.pdf'), await make('Mango and papaya now'));
      assert.deepEqual(await search(), ['open-doc.pdf — 1 match', 'one.pdf — 2 matches', 'two.pdf — 1 match']);
      await panel.getByTestId('search-indexed').uncheck();
      assert.deepEqual(await search(), ['open-doc.pdf — 1 match']);
      await panel.getByTestId('search-indexed').check();
      await search();
      // the second match of one.pdf is on its third page
      await panel.getByTestId('search-doc').nth(1).getByTestId('search-hit').nth(1).click();
      await page.waitForFunction(() => document.querySelector('.pw-tab.is-active')?.textContent?.includes('one.pdf'));
      await page.waitForFunction(() => document.querySelector('.pw-page-host:not([hidden]) .pw-page[data-page="3"] .textLayer .pw-search-current')?.textContent === 'Papaya');
      // now that it is open it is searched once, as an open document
      assert.equal((await search()).filter((t) => t.startsWith('one.pdf')).length, 1);

      await panel.getByRole('button', { name: 'Remove the folder Invoices from the index' }).click();
      await panel.getByTestId('index-folder').waitFor({ state: 'detached' });
      assert.deepEqual(fs.readdirSync(path.join(userDataDir, 'search-index')), ['index.json']);
      assert.equal(fs.readdirSync(folder).length, 3);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
