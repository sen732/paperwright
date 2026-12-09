/** A paragraph with bold and coloured words in the real interface: edit, undo, redo, save, reopen; formatting kept. */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { Page } from 'playwright';
import { PDFDocument } from 'pdf-lib';
import { pageContentStreams, readPageText } from '../../src/engine/content/text-runs';
import { assertValidPdf } from '../support/edit-assertions';
import { MARKUP, PLAIN, mixedPdf } from '../support/mixed-style-fixture';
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

const boxes = (page: Page) => page.locator('.pw-page-host:not([hidden]) .pw-editbox:not(.is-locked)');
async function styledWords(bytes: Uint8Array): Promise<string[]> {
  const doc = await PDFDocument.load(bytes);
  const leaf = doc.getPages()[0]!.node;
  return readPageText(doc.context, leaf, pageContentStreams(doc.context, leaf)).runs
    .filter((r) => r.text.trim() !== '')
    .sort((a, b) => b.matrix[5] - a.matrix[5] || a.matrix[4] - b.matrix[4])
    .map((r) => `${r.text.trim()}${/Bold/.test(r.font.baseFont ?? '') ? ':b' : ''}${r.color === 'rgb(255,0,0)' ? ':r' : ''}`);
}

describe('edit text on a paragraph with bold and red words', () => {
  for (const kind of ['left', 'justify'] as const) {
    it(`${kind}: one paragraph, edit in the editor, undo/redo, save: bold and red words stay bold and red`, async () => {
      const { app, page, bridge } = await openEditorApp({ deviceScaleFactor: 1.5 });
      try {
        const file = writeDoc(`mixed-${kind}.pdf`, await mixedPdf(MARKUP, kind));
        await openOnDisk(page, bridge, [file], 1);
        await waitForPageRendered(page, 1);
        await button(page, 'Edit text').click();
        const deadline = Date.now() + 15_000;
        while ((await boxes(page).count()) === 0 && Date.now() < deadline) await page.waitForTimeout(50);
        assert.equal(await boxes(page).count(), 1, 'the whole paragraph is one editable box');
        await boxes(page).first().click();
        const area = page.getByLabel('Edit text');
        await area.waitFor();
        assert.equal(await area.inputValue(), PLAIN);
        assert.match((await page.locator('.pw-notice').allTextContents()).join(' '), /mixes fonts or colours/);
        await area.press('Control+Home');
        await page.keyboard.type('Minutes: ');
        await page.keyboard.press('Enter');
        await expectDirty(page, true);
        await button(page, 'Undo').click();
        await button(page, 'Redo').click();
        await button(page, 'Save').click();
        await expectDirty(page, false);
        const saved = await onDisk(file);
        await assertValidPdf(saved, 1, `${kind} mixed paragraph edited in the app`);
        const words = await styledWords(saved);
        assert.ok(words.includes('Minutes:') || words.some((w) => w.startsWith('Minutes')), words.join(' '));
        for (const w of ['agreement:b', 'second:b', 'final:r']) assert.ok(words.includes(w), `${w} kept: ${words.filter((x) => x.includes(':')).join(' ')}`);
        assert.equal(words.filter((w) => /:[br]$/.test(w)).length, 3);
        assert.deepEqual(app.problems, []);
      } finally {
        await app.close();
      }
    });
  }
});
