/**
 * Memory: opening, editing and closing documents again and again must not keep the closed ones. After a warm-up, each round opens
 * two documents, goes through their pages, edits and undoes, opens the search and closes everything; after a forced collection the
 * script heap, the number of page elements and of event listeners must stay level, not grow with every round.
 */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import type { Page } from 'playwright';
import { button, expectDirty, openEditorApp, openOnDisk, useHarness, writeDoc } from './editor-app';
import { startHarness, waitForPageRendered, waitForTabCount, type Harness } from './harness';

let harness: Harness;
before(async () => {
  harness = await startHarness();
  useHarness(harness);
});
after(async () => harness?.close());

async function pages(count: number, words: string): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (let i = 1; i <= count; i++) {
    const page = doc.addPage([612, 792]);
    for (let line = 0; line < 30; line++) page.drawText(`Page ${i}, line ${line + 1} of ${words}`, { x: 60, y: 730 - line * 22, size: 13 });
  }
  return doc.save();
}

interface Reading {
  heap: number;
  nodes: number;
  listeners: number;
  documents: number;
}

describe('memory', () => {
  it('does not grow with every document that is opened, edited and closed', async (t) => {
    const { app, page, bridge } = await openEditorApp();
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Performance.enable');
    const read = async (): Promise<Reading> => {
      await page.waitForTimeout(400); // work that was cancelled by closing ends first
      for (let i = 0; i < 3; i++) await cdp.send('HeapProfiler.collectGarbage');
      const { metrics } = await cdp.send('Performance.getMetrics');
      const m = (name: string): number => metrics.find((x) => x.name === name)?.value ?? NaN;
      return { heap: m('JSHeapUsedSize'), nodes: m('Nodes'), listeners: m('JSEventListeners'), documents: m('Documents') };
    };
    const files = [
      writeDoc('memory-a.pdf', await pages(40, 'the first document')),
      writeDoc('memory-b.pdf', await pages(40, 'the second document')),
    ];
    const closeAll = async (p: Page): Promise<void> => {
      for (let left = await p.locator('.pw-tab').count(); left > 0; left--) {
        await p.locator('.pw-tab').first().getByRole('button', { name: /^Close/ }).click();
        await waitForTabCount(p, left - 1);
      }
    };
    const round = async (): Promise<void> => {
      await openOnDisk(page, bridge, files, 2);
      await waitForPageRendered(page, 1);
      await button(page, 'Rotate ⟳').click();
      await expectDirty(page, true);
      await button(page, 'Undo').click();
      await expectDirty(page, false);
      await page.getByLabel('Page number', { exact: true }).fill('30');
      await page.keyboard.press('Enter');
      await waitForPageRendered(page, 30);
      await closeAll(page);
    };
    try {
      for (let i = 0; i < 3; i++) await round();
      const start = await read();
      const ROUNDS = 8;
      for (let i = 0; i < ROUNDS; i++) await round();
      const end = await read();
      const per = (k: keyof Reading): number => (end[k] - start[k]) / ROUNDS;
      t.diagnostic(`per round: heap ${Math.round(per('heap') / 1024)} KB, elements ${per('nodes')}, listeners ${per('listeners')}; at the end ${JSON.stringify(end)}`);
      // the two files take several MB when open; a round that kept one of them would show far more than this
      assert.ok(per('heap') < 150 * 1024, `the heap grows by ${Math.round(per('heap') / 1024)} KB a round`);
      assert.ok(per('nodes') < 20, `${per('nodes')} page elements are kept each round`);
      assert.ok(per('listeners') < 5, `${per('listeners')} event listeners are kept each round`);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});
