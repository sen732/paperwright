/**
 * The Compare dialog in the application: two real revisions are opened as tabs, compared, navigated side by side, and a report is
 * saved and read by independent tools. A document whose permissions do not allow copying is compared by pictures only.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { Page } from 'playwright';
import { PDFDocument } from 'pdf-lib';
import { encryptDocument } from '../../src/engine/security/document';
import { button, openEditorApp, openOnDisk, useHarness, writeDoc } from './editor-app';
import { startHarness, waitForPageRendered, type Harness } from './harness';
import { extrasPair } from '../support/extras-fixtures';
import { have } from '../support/ocr-fixtures';

let harness: Harness;
before(async () => {
  harness = await startHarness();
  useHarness(harness);
});
after(async () => harness?.close());

const tools = have('pdftotext') && have('qpdf') && spawnSync('python3', ['-I', '-c', 'import reportlab, PIL']).status === 0;
async function openBar(page: Page): Promise<void> {
  if ((await page.getByTestId('comment-bar').count()) === 0) await button(page, 'Comment').click();
}
function fixtures(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-cmpui-'));
  const r = spawnSync('python3', ['-I', path.join(import.meta.dirname, '..', 'support', 'compare-fixtures.py'), dir], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return dir;
}

describe('compare, in the application', () => {
  it('compares two open revisions, shows the changes side by side, moves between differences, and saves a report', async (t) => {
    if (!tools) return t.skip('poppler, qpdf or reportlab is missing');
    const dir = fixtures();
    const a = writeDoc('cmp-base.pdf', new Uint8Array(fs.readFileSync(path.join(dir, 'base.pdf'))));
    const b = writeDoc('cmp-edited.pdf', new Uint8Array(fs.readFileSync(path.join(dir, 'edited.pdf'))));
    const { app, page, bridge } = await openEditorApp();
    try {
      await openOnDisk(page, bridge, [a, b], 2);
      await waitForPageRendered(page, 1);
      // the first document is the active tab
      await page.locator('.pw-tab').first().click();
      await openBar(page);
      await button(page, 'Compare…').click();
      const dialog = page.getByTestId('compare-dialog');
      await dialog.getByTestId('compare-other').waitFor();
      assert.match(await dialog.getByTestId('compare-other').innerText(), /cmp-edited\.pdf/);
      await dialog.getByRole('button', { name: 'Compare', exact: true }).click();
      await dialog.getByTestId('compare-summary').waitFor({ timeout: 60_000 });
      assert.match(await dialog.getByTestId('compare-summary').innerText(), /cmp-base\.pdf.*cmp-edited\.pdf/s);
      const total = Number(await dialog.getByTestId('compare-total').innerText());
      assert.equal(total, 7, 'a changed word, a removed and an added passage, a typeface, a size, a replaced picture and a moved shape');
      // the first page with a difference is chosen, with its picture replaced
      await dialog.getByTestId('compare-pane-a').locator('canvas').waitFor({ timeout: 30_000 });
      await dialog.getByTestId('compare-pane-b').locator('canvas').waitFor();
      assert.match(await dialog.getByTestId('compare-pair-label').innerText(), /page 1/);
      assert.match(await dialog.getByTestId('compare-changes').innerText(), /Picture replaced/);
      // the picture really looks different: the visual note says so
      await dialog.getByTestId('compare-visual-count').getByText(/look different in \d+ area/).waitFor({ timeout: 30_000 });
      // next difference goes to page 2 and selects the changed word, which is marked on both panes
      await dialog.getByTestId('compare-next-diff').click();
      await dialog.getByTestId('compare-changes').getByText('“fourteen” → “thirty”').waitFor();
      assert.match(await dialog.getByTestId('compare-pair-label').innerText(), /page 2/);
      await dialog.getByTestId('compare-pane-a').locator('.pw-cmp-mark.is-selected').first().waitFor({ timeout: 30_000 });
      await dialog.getByTestId('compare-pane-b').locator('.pw-cmp-mark.is-selected').first().waitFor();
      // the pages are in step when one is scrolled
      await dialog.getByTestId('compare-zoom').selectOption('2');
      const scroller = dialog.getByTestId('compare-pane-a').locator('.pw-cmp-scroll');
      // The pages are laid out larger after the zoom change; scrolling before that would be limited by the old, shorter content
      // (a race that showed under load), so wait until there is room to scroll 300 pixels in both panes.
      await page.waitForFunction(() => Array.from(document.querySelectorAll('[data-testid="compare-pane-a"] .pw-cmp-scroll, [data-testid="compare-pane-b"] .pw-cmp-scroll')).every((e) => e.scrollHeight - e.clientHeight >= 320));
      await scroller.evaluate((el) => (el.scrollTop = 300));
      await page.waitForFunction(() => {
        const s = document.querySelectorAll('[data-testid="compare-pane-b"] .pw-cmp-scroll');
        return s.length === 1 && Math.abs((s[0] as HTMLElement).scrollTop - 300) < 3;
      });
      // pages can be walked one by one
      await dialog.getByTestId('compare-next-page').click();
      assert.match(await dialog.getByTestId('compare-pair-label').innerText(), /page 3/);
      // the visual view
      await dialog.getByTestId('compare-view').selectOption('overlay');
      await dialog.getByTestId('compare-pane-overlay').locator('canvas').waitFor();
      await dialog.getByTestId('compare-view').selectOption('side');
      // the page list only shows pages with differences by default, and the whole list on request
      const shown = await dialog.getByTestId('compare-pairs').locator('li').count();
      assert.equal(shown, 6);
      // the report is saved as a PDF
      const out = path.join(dir, 'report.pdf');
      bridge.nextSave = out;
      await dialog.getByTestId('compare-save').click();
      await dialog.getByText(/Saved report\.pdf/).waitFor({ timeout: 90_000 });
      assert.equal(spawnSync('qpdf', ['--check', out]).status, 0);
      const text = spawnSync('pdftotext', ['-layout', out, '-'], { encoding: 'utf8' }).stdout;
      assert.match(text, /Document comparison/);
      assert.match(text, /cmp-base\.pdf/);
      assert.match(text, /fourteen/);
      assert.match(text, /thirty/);
      assert.match(text, new RegExp(`${total} differences found`));
      // and as HTML and JSON
      for (const [fmt, ext] of [['html', 'html'], ['json', 'json']] as const) {
        await dialog.getByTestId('compare-format').selectOption(fmt);
        const o = path.join(dir, `report.${ext}`);
        bridge.nextSave = o;
        await dialog.getByTestId('compare-save').click();
        await dialog.getByText(new RegExp(`Saved report\\.${ext}`)).waitFor({ timeout: 90_000 });
        assert.ok(fs.statSync(o).size > 500);
      }
      assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'report.json'), 'utf8')).summary.total, total);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('compares by pictures only when a document does not allow copying, and saves no report', async (t) => {
    if (!tools) return t.skip('poppler, qpdf or reportlab is missing');
    const dir = fixtures();
    const open = writeDoc('cmp2-base.pdf', new Uint8Array(fs.readFileSync(path.join(dir, 'base.pdf'))));
    const doc = await PDFDocument.load(fs.readFileSync(path.join(dir, 'edited.pdf')));
    await encryptDocument(doc, { userPassword: '', ownerPassword: 'owner-only', permissions: { copy: false } });
    const locked = writeDoc('cmp2-locked.pdf', await doc.save({ useObjectStreams: false, updateFieldAppearances: false }));
    const { app, page, bridge } = await openEditorApp();
    try {
      await openOnDisk(page, bridge, [open, locked], 2);
      await waitForPageRendered(page, 1);
      await page.locator('.pw-tab').first().click();
      await openBar(page);
      await button(page, 'Compare…').click();
      const dialog = page.getByTestId('compare-dialog');
      await dialog.getByRole('button', { name: 'Compare', exact: true }).click();
      await dialog.getByTestId('compare-summary').waitFor({ timeout: 60_000 });
      assert.match(await dialog.getByTestId('compare-summary').innerText(), /pictures of the pages only/);
      assert.match(await dialog.getByText(/do not allow copying/).first().innerText(), /copying text and pictures/);
      assert.equal(await dialog.getByTestId('compare-save').isDisabled(), true);
      assert.equal(await dialog.getByTestId('compare-changes').locator('button').count(), 0, 'no words or structure are listed');
      // the pictures of page 2 still differ
      await dialog.getByTestId('compare-pair-1').click();
      await dialog.getByTestId('compare-visual-count').getByText(/look different/).waitFor({ timeout: 30_000 });
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('lists differences in comments, fields, bookmarks and files apart from the pages, and goes to their page', async () => {
    const two = await extrasPair();
    const { app, page, bridge } = await openEditorApp();
    try {
      await openOnDisk(page, bridge, [writeDoc('extras-a.pdf', two.a), writeDoc('extras-b.pdf', two.b)], 2);
      await waitForPageRendered(page, 1);
      await page.locator('.pw-tab').first().click();
      await openBar(page);
      await button(page, 'Compare…').click();
      const dialog = page.getByTestId('compare-dialog');
      await dialog.getByRole('button', { name: 'Compare', exact: true }).click();
      const extras = dialog.getByTestId('compare-extras');
      await extras.getByText('9 differences in comments, form fields, bookmarks, attached files and properties').waitFor({ timeout: 60_000 });
      await extras.locator('summary').click();
      assert.deepEqual(
        await extras.getByTestId('compare-extra').evaluateAll((all) => all.map((e) => `${e.getAttribute('data-group')} ${e.getAttribute('data-change')}`)),
        ['comment removed', 'comment added', 'comment changed', 'field removed', 'field changed', 'field changed', 'bookmark changed', 'file changed', 'property changed'],
      );
      assert.ok(!(await extras.innerText()).includes('hunter'));
      await extras.getByTestId('compare-extra').filter({ hasText: 'Cebu' }).getByRole('button').click();
      await dialog.getByTestId('compare-pair-label').getByText('page 2 → 3').waitFor();
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('asks for a second document when only one is open', async () => {
    const dir = fixtures();
    const a = writeDoc('cmp3-base.pdf', new Uint8Array(fs.readFileSync(path.join(dir, 'base.pdf'))));
    const { app, page, bridge } = await openEditorApp();
    try {
      await openOnDisk(page, bridge, [a], 1);
      await waitForPageRendered(page, 1);
      await openBar(page);
      await button(page, 'Compare…').click();
      const dialog = page.getByTestId('compare-dialog');
      await dialog.getByText(/Open the document to compare it with in another tab first/).waitFor();
      assert.equal(await dialog.getByRole('button', { name: 'Compare', exact: true }).isDisabled(), true);
    } finally {
      await app.close();
    }
  });
});
