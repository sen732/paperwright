/**
 * Regression tests for opening several documents at once.
 *
 * Background: the real-Electron test "opens PDFs chosen in the dialog" failed on Windows with
 * `Expected 2, Actual 1`, and the next test ("navigates and zooms the active document") then timed
 * out. Both were explained by two real, intended behaviours of the app, reproduced here:
 *  1. files are opened one after another, so tabs appear one at a time; and
 *  2. the most recently opened file becomes the active tab.
 * The failures were test mistakes (counting after the first tab, and depending on state left by a
 * failed test), not tab defects. These tests pin the behaviour and the helpers that now handle it.
 */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import {
  activateTab,
  openApp,
  openFiles,
  pageInputValue,
  startHarness,
  waitForPageRendered,
  waitForTabCount,
  type Harness,
} from './harness';
import { makeMultiPagePdf, makeTextPdf, plainTextFile } from '../support/fixtures';

let h: Harness;
let multi6: string;
let text1: string;
let text2: string;
let notPdf: string;

before(async () => {
  h = await startHarness();
  multi6 = h.writePdf('multi.pdf', await makeMultiPagePdf(6));
  text1 = h.writePdf('text.pdf', await makeTextPdf(['one page only']));
  text2 = h.writePdf('second.pdf', await makeTextPdf(['another one page document']));
  notPdf = h.writePdf('notes.pdf', plainTextFile());
});

after(async () => {
  await h?.close();
});

/** Records every distinct tab count the page passes through, from now until stopped. */
async function startRecordingTabCounts(page: import('playwright').Page): Promise<void> {
  // Plain JS string: tsx injects a `__name` helper into named functions that does not exist in the page.
  await page.evaluate(`(() => {
    const seq = [];
    const record = () => {
      const n = document.querySelectorAll('.pw-tab').length;
      if (seq[seq.length - 1] !== n) seq.push(n);
    };
    new MutationObserver(record).observe(document.body, { childList: true, subtree: true });
    window.__tabCounts = seq;
  })()`);
}

async function recordedTabCounts(page: import('playwright').Page): Promise<number[]> {
  return page.evaluate(() => {
    const value: unknown = Reflect.get(window, '__tabCounts');
    return Array.isArray(value) ? value.filter((n): n is number => typeof n === 'number') : [];
  });
}

describe('opening several documents at once', () => {
  it('adds one tab per file, never more than were opened, and settles at the full set', async () => {
    const app = await openApp(h);
    try {
      await startRecordingTabCounts(app.page);
      await openFiles(app, [multi6, text1, text2]);
      await waitForTabCount(app.page, 3);
      await app.page.waitForTimeout(600); // nothing further may arrive after the helper returns
      assert.equal(await app.page.locator('.pw-tab').count(), 3, 'still exactly 3 tabs after settling');

      const seen = await recordedTabCounts(app.page);
      assert.equal(seen[seen.length - 1], 3, `ended at 3 tabs (saw ${JSON.stringify(seen)})`);
      assert.ok(seen.every((n, i) => i === 0 || n >= (seen[i - 1] ?? 0)), `count never fell: ${JSON.stringify(seen)}`);
      assert.ok(Math.max(...seen) <= 3, 'never exceeded the number of files opened');
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('makes the last file opened the active tab', async () => {
    const app = await openApp(h);
    try {
      await openFiles(app, [multi6, text1]);
      await waitForTabCount(app.page, 2);
      const active = await app.page.locator('.pw-tab.is-active [role="tab"]').textContent();
      assert.equal(active, 'text.pdf');
    } finally {
      await app.close();
    }
  });

  it('Next page acts on the ACTIVE document: a one-page tab stays on page 1, the six-page tab advances', async () => {
    const app = await openApp(h);
    try {
      await openFiles(app, [multi6, text1]);
      await waitForTabCount(app.page, 2);

      // Active tab is the one-page document: Next page cannot advance and must not error.
      assert.equal(await app.page.locator('[aria-label="Total pages"]').textContent(), '/ 1');
      await app.page.click('button[title="Next page"]');
      await app.page.waitForTimeout(500);
      assert.equal(await pageInputValue(app.page), '1');

      // Switching to the six-page document makes the same button work.
      await activateTab(app.page, 'multi.pdf');
      await waitForPageRendered(app.page, 1);
      assert.equal(await app.page.locator('[aria-label="Total pages"]').textContent(), '/ 6');
      await app.page.click('button[title="Next page"]');
      await app.page.waitForFunction(() => {
        const input = document.querySelector('input[aria-label="Page number"]');
        return input instanceof HTMLInputElement && input.value === '2';
      });
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});

describe('waitForTabCount and activateTab helpers', () => {
  it('waitForTabCount only returns once the full count exists, even under CPU throttling', async () => {
    const app = await openApp(h);
    try {
      const cdp = await app.context.newCDPSession(app.page);
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: 6 });
      await openFiles(app, [multi6, text1, text2]);
      await waitForTabCount(app.page, 3);
      assert.equal(await app.page.locator('.pw-tab').count(), 3, 'the count is complete the moment the helper returns');
    } finally {
      await app.close();
    }
  });

  it('waitForTabCount fails fast with the app\'s own message when a file really fails to open', async () => {
    const app = await openApp(h);
    try {
      await openFiles(app, [text1, notPdf]);
      const started = Date.now();
      await assert.rejects(
        () => waitForTabCount(app.page, 2, 15_000),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /Expected 2 document tab\(s\) but found 1/);
          assert.match(error.message, /notes\.pdf/);
          assert.match(error.message, /not a PDF/i);
          return true;
        },
      );
      assert.ok(Date.now() - started < 10_000, 'failed fast, not after the full timeout');
    } finally {
      await app.close();
    }
  });

  it('activateTab selects the named document and waits until it is active', async () => {
    const app = await openApp(h);
    try {
      await openFiles(app, [multi6, text1, text2]);
      await waitForTabCount(app.page, 3);
      await activateTab(app.page, 'multi.pdf');
      assert.equal(await app.page.locator('.pw-tab.is-active [role="tab"]').textContent(), 'multi.pdf');
      await activateTab(app.page, 'second.pdf');
      assert.equal(await app.page.locator('.pw-tab.is-active [role="tab"]').textContent(), 'second.pdf');
    } finally {
      await app.close();
    }
  });
});
