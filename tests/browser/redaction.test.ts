/** Redaction in the application: mark an area or search results, see the marks, apply them, save; the removed text is not in the file. Hidden data can be listed and removed. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import type { Page } from 'playwright';
import { assertValidPdf } from '../support/edit-assertions';
import { buildPdf, helvetica } from '../support/text-edit-fixtures';
import { button, expectDirty, onDisk, openEditorApp, openOnDisk, useHarness, writeDoc } from './editor-app';
import { startHarness, waitForPageRendered, type Harness } from './harness';

let h: Harness;
before(async () => {
  h = await startHarness();
  useHarness(h);
});
after(async () => {
  await h?.close();
});

const content = 'BT /F1 14 Tf 72 700 Td (Highlight these words please.) Tj ET\nBT /F1 14 Tf 72 650 Td (Second line has words too.) Tj ET';
const pageBox = (page: Page) => page.locator('.pw-page-host:not([hidden]) .pw-page[data-page="1"]');
const textOf = (bytes: Uint8Array): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-red-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.pdf'), bytes);
    return spawnSync('pdftotext', ['-raw', path.join(dir, 'a.pdf'), '-'], { encoding: 'utf8' }).stdout;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};
async function openBar(page: Page): Promise<void> {
  if ((await page.getByTestId('comment-bar').count()) === 0) await button(page, 'Comment').click();
}

describe('redaction tools', () => {
  it('drag an area, see the mark, apply it, save: the covered text is gone and the rest stays', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('redact-ui.pdf', await buildPdf([{ content, fonts: [helvetica()] }]));
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await openBar(page);
      await button(page, 'Redact area').click();
      await page.waitForSelector('.pw-page-host:not([hidden]) .pw-annotlayer');
      const rect = (await pageBox(page).boundingBox())!;
      const s = rect.width / 612;
      await page.mouse.move(rect.x + 70 * s, rect.y + 78 * s);
      await page.mouse.down();
      await page.mouse.move(rect.x + 100 * s, rect.y + 90 * s, { steps: 4 });
      await page.mouse.move(rect.x + 128 * s, rect.y + 98 * s, { steps: 4 });
      await page.mouse.up();
      await page.waitForSelector('.pw-redact-mark');
      assert.equal(await page.locator('.pw-redact-mark').count(), 1);
      await expectDirty(page, false);
      await button(page, 'Apply redactions (1)').click();
      await expectDirty(page, true);
      await page.waitForFunction(() => document.querySelectorAll('.pw-redact-mark').length === 0);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const saved = await onDisk(file);
      await assertValidPdf(saved, 1, 'redacted');
      const text = textOf(saved);
      assert.ok(!text.includes('Highlight') && !text.includes('ighlight'), text);
      assert.ok(text.includes('these words please.') && text.includes('Second line'), text);
      assert.ok(!Buffer.from(saved).toString('latin1').includes('Highlight'));
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('an area dragged after an earlier change is marked and applied too', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('redact-twice.pdf', await buildPdf([{ content, fonts: [helvetica()] }]));
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await openBar(page);
      for (const y of [92, 142]) {
        if ((await button(page, 'Redact area').getAttribute('aria-pressed')) !== 'true') await button(page, 'Redact area').click();
        await page.waitForSelector('.pw-page-host:not([hidden]) .pw-annotlayer:not(.is-busy)');
        const rect = (await pageBox(page).boundingBox())!;
        const s = rect.width / 612;
        await page.mouse.move(rect.x + 70 * s, rect.y + (y - 14) * s);
        await page.mouse.down();
        await page.mouse.move(rect.x + 120 * s, rect.y + (y + 6) * s, { steps: 6 });
        await page.mouse.up();
        await page.waitForFunction(() => document.querySelectorAll('.pw-redact-mark').length === 1, undefined, { timeout: 10_000 });
        await button(page, 'Apply redactions (1)').click();
        await expectDirty(page, true);
        await page.waitForFunction(() => document.querySelectorAll('.pw-redact-mark').length === 0);
      }
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const text = textOf(await onDisk(file));
      assert.ok(!/Highl|Secon/.test(text), text);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('Mark text… marks every match, Clear marks drops them, applying removes every match', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('redact-search.pdf', await buildPdf([{ content, fonts: [helvetica()] }]));
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await openBar(page);
      await button(page, 'Mark text…').click();
      await page.getByLabel('Find', { exact: true }).fill('words');
      await button(page, 'Mark all').click();
      await page.waitForFunction(() => document.querySelectorAll('.pw-redact-mark').length === 2);
      await button(page, 'Clear marks').click();
      await page.waitForFunction(() => document.querySelectorAll('.pw-redact-mark').length === 0);
      await button(page, 'Mark text…').click();
      await page.getByLabel('Find', { exact: true }).fill('words');
      await button(page, 'Mark all').click();
      await page.waitForFunction(() => document.querySelectorAll('.pw-redact-mark').length === 2);
      await button(page, 'Apply redactions (2)').click();
      await expectDirty(page, true);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const text = textOf(await onDisk(file));
      assert.ok(!text.includes('words'), text);
      assert.ok(text.includes('Highlight these') && text.includes('Second line has'), text);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('Hidden data… lists what the file carries and removes it', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const doc = await PDFDocument.load(await buildPdf([{ content, fonts: [helvetica()] }]));
      doc.setTitle('Private title');
      doc.setAuthor('Someone');
      const file = writeDoc('redact-hidden.pdf', await doc.save());
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await openBar(page);
      await button(page, 'Hidden data…').click();
      const dialog = page.getByTestId('hidden-data-dialog');
      await dialog.getByText(/Document information/).waitFor();
      await button(page, 'Remove').click();
      await expectDirty(page, true);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const saved = await onDisk(file);
      const reloaded = await PDFDocument.load(saved, { updateMetadata: false });
      assert.equal(reloaded.getTitle(), undefined);
      assert.ok(!Buffer.from(saved).toString('latin1').includes('Private title'));
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});
