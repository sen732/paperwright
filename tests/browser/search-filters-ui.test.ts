/** Filtered search in the application: file name, pages, document information, dates and annotation kinds, with left-out documents named. */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { applyOperation } from '../../src/engine/edit/operations';
import { openEditorApp, openOnDisk, useHarness, writeDoc } from './editor-app';
import { startHarness, waitForPageRendered, type Harness } from './harness';

let harness: Harness;
before(async () => {
  harness = await startHarness();
  useHarness(harness);
});
after(async () => harness?.close());

async function make(opts: { pages: string[]; author: string; title: string; changed: string; highlightPage?: number }): Promise<Uint8Array> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const text of opts.pages) doc.addPage([612, 792]).drawText(text, { x: 72, y: 700, size: 14, font });
  doc.setAuthor(opts.author);
  doc.setTitle(opts.title);
  doc.setModificationDate(new Date(`${opts.changed}T12:00:00Z`));
  let bytes: Uint8Array = new Uint8Array(await doc.save({ useObjectStreams: false }));
  if (opts.highlightPage !== undefined) {
    bytes = (await applyOperation(bytes, { kind: 'annotate', page: opts.highlightPage, specs: [{ kind: 'highlight', color: { r: 1, g: 1, b: 0 }, opacity: 0.5, contents: '', author: 'T', rects: [{ x: 72, y: 70, width: 200, height: 18 }] }] })).bytes;
  }
  // The edit stamped today's date; put the intended one back.
  const again = await PDFDocument.load(bytes, { updateMetadata: false });
  again.setModificationDate(new Date(`${opts.changed}T12:00:00Z`));
  return new Uint8Array(await again.save({ useObjectStreams: false, updateFieldAppearances: false }));
}

describe('filtered search, in the application', () => {
  it('narrows a search by name, pages, information, dates and annotation kinds, and names what was left out', async () => {
    const a = writeDoc('alpha-report.pdf', await make({ pages: ['Mango one', 'plain', 'Mango three'], author: 'Ana Cruz', title: 'Fruit Report', changed: '2024-03-10', highlightPage: 2 }));
    const b = writeDoc('beta-notes.pdf', await make({ pages: ['Mango note', 'Mango again'], author: 'Ben Lim', title: 'Notes', changed: '2025-06-01' }));
    const { app, page, bridge } = await openEditorApp();
    try {
      await openOnDisk(page, bridge, [a, b], 2);
      await waitForPageRendered(page, 1);
      await page.keyboard.press('Control+f');
      const panel = page.getByTestId('search-panel');
      await panel.getByTestId('search-input').fill('mango');
      const hits = async (): Promise<string[]> => {
        await panel.getByTestId('search-run').click();
        await panel.getByTestId('search-status').getByText(/match/).waitFor();
        await page.waitForFunction(() => !document.querySelector('[data-testid="search-cancel"]'));
        const docs = await panel.getByTestId('search-doc').all();
        const out: string[] = [];
        for (const d of docs) {
          const name = ((await d.locator('.pw-search-doc').textContent()) ?? '').split(' — ')[0]!.trim();
          const pages = await d.getByTestId('search-hit').locator('.pw-search-note').allTextContents();
          const left = (await d.getByTestId('search-doc-filtered').count()) > 0;
          out.push(`${name}:${left ? 'left out' : pages.map((p) => p.replace('p. ', '')).join(',')}`);
        }
        return out;
      };
      assert.deepEqual(await hits(), ['alpha-report.pdf:1,3', 'beta-notes.pdf:1,2']);

      const filters = panel.getByTestId('search-filters');
      await filters.locator('summary').click();
      await panel.getByTestId('filter-name').fill('beta');
      assert.deepEqual(await hits(), ['alpha-report.pdf:left out', 'beta-notes.pdf:1,2']);
      assert.match((await panel.getByTestId('search-status').textContent()) ?? '', /1 left out by the filters/);
      assert.match((await panel.getByTestId('search-doc-filtered').textContent()) ?? '', /name does not contain “beta”/);

      await panel.getByTestId('filter-clear').click();
      await panel.getByTestId('filter-pages').fill('2-');
      assert.deepEqual(await hits(), ['alpha-report.pdf:3', 'beta-notes.pdf:2']);

      await panel.getByTestId('filter-clear').click();
      await panel.getByTestId('filter-meta-field').selectOption('author');
      await panel.getByTestId('filter-meta-text').fill('ben');
      assert.deepEqual(await hits(), ['alpha-report.pdf:left out', 'beta-notes.pdf:1,2']);

      await panel.getByTestId('filter-clear').click();
      await panel.getByTestId('filter-from').fill('2025-01-01');
      assert.deepEqual(await hits(), ['alpha-report.pdf:left out', 'beta-notes.pdf:1,2']);
      await panel.getByTestId('filter-from').fill('');
      await panel.getByTestId('filter-to').fill('2024-12-31');
      assert.deepEqual(await hits(), ['alpha-report.pdf:1,3', 'beta-notes.pdf:left out']);

      await panel.getByTestId('filter-clear').click();
      await panel.getByTestId('filter-annot-Highlight').check();
      assert.deepEqual(await hits(), ['alpha-report.pdf:3', 'beta-notes.pdf:left out']);

      // a malformed filter stops the search before it starts
      await panel.getByTestId('filter-clear').click();
      await panel.getByTestId('filter-pages').fill('3-1');
      await panel.getByTestId('filter-error').waitFor();
      assert.equal(await panel.getByTestId('search-run').isDisabled(), true);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});
