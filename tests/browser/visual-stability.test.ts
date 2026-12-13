/**
 * Visual-stability regression tests for editing, in a real Chromium engine.
 *
 * Background: on Windows every edit made the whole viewer flash. The cause (measured with the frame sampler in
 * stability-probe.ts, baseline in docs/perf/flicker-baseline-cd60f38.md) was that each edit destroyed and rebuilt the
 * entire viewer and thumbnail strip. Edits now update the view in place: unchanged pages keep their drawings and
 * elements, changed pages are drawn off-screen and swapped in one step.
 *
 * These tests run on Linux in headless Chromium. They show the DOM and frame behaviour is right; they are not a
 * substitute for looking at the Windows application.
 */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { Page } from 'playwright';
import { startHarness, waitForTabCount, type Harness } from './harness';
import { button, openEditorApp, openOnDisk, pickThumb, useHarness, waitForThumbs, writeDoc } from './editor-app';
import { installProbe, resetProbe, stopProbe, type ProbeReport } from './stability-probe';
import { makeBookDoc } from '../support/book-fixtures';

let h: Harness;
before(async () => {
  h = await startHarness();
  useHarness(h);
});
after(async () => {
  await h?.close();
});

/** Switches tab by document name (a tab with unsaved changes has a longer accessible name, so match by text). */
async function switchTab(page: Page, name: string): Promise<void> {
  await page.locator('.pw-tab [role="tab"]', { hasText: name }).click();
  await page.waitForFunction((n) => document.querySelector('.pw-tab.is-active [role="tab"]')?.textContent?.includes(n) === true, name);
}

/** Waits until every page and thumbnail on screen has a drawing and nothing else changes for a moment. */
async function settled(page: Page, pages?: number): Promise<void> {
  await page.waitForFunction(
    (expected) => {
      const host = document.querySelector('.pw-page-host:not([hidden])');
      const thumbs = document.querySelector('.pw-thumb-host:not([hidden])');
      if (!host || !thumbs) return false;
      // An edit is applied to the view in a later step than the one in which the button reports it done (the new
      // document is drawn off-screen first and swapped in afterwards). When the caller knows how many pages the document
      // has after the edit, wait for the view and the thumbnail strip to show exactly that many: otherwise a slow machine
      // lets this return while the swap is still pending, and it lands inside the NEXT measurement as a "new element".
      if (expected !== undefined && (host.querySelectorAll('.pw-page').length !== expected || thumbs.querySelectorAll('.pw-thumb').length !== expected)) return false;
      const inView = (el: Element, within: Element): boolean => {
        const a = el.getBoundingClientRect();
        const b = within.getBoundingClientRect();
        return a.bottom > b.top + 1 && a.top < b.bottom - 1;
      };
      const scroller = host.querySelector('.pw-scroller') as Element;
      const thumbScroller = thumbs.querySelector('.pw-thumbs') as Element;
      const pagesOk = [...host.querySelectorAll('.pw-page')].filter((p) => inView(p, scroller)).every((p) => (p.querySelector('canvas') as HTMLCanvasElement).width > 0 && (p.querySelector('.textLayer')?.childElementCount ?? 0) > 0);
      const thumbsOk = [...thumbs.querySelectorAll('.pw-thumb')].filter((t) => inView(t, thumbScroller)).every((t) => (t.querySelector('canvas') as HTMLCanvasElement).width > 0);
      return pagesOk && thumbsOk;
    },
    pages,
    { timeout: 30_000 },
  );
  await page.waitForTimeout(250);
}

/** Text of the pages on screen, by page number. */
async function visibleTexts(page: Page): Promise<Array<{ page: number; text: string }>> {
  return page.evaluate(() => {
    const host = document.querySelector('.pw-page-host:not([hidden])') as Element;
    const scroller = host.querySelector('.pw-scroller') as Element;
    const b = scroller.getBoundingClientRect();
    return [...host.querySelectorAll<HTMLElement>('.pw-page')]
      .filter((p) => {
        const a = p.getBoundingClientRect();
        return a.bottom > b.top + 1 && a.top < b.bottom - 1;
      })
      .map((p) => ({ page: Number(p.dataset.page), text: p.querySelector('.textLayer')?.textContent ?? '' }));
  });
}

const currentPageBox = (page: Page): Promise<string> => page.locator('.pw-pagebar input, input[aria-label="Page number"]').first().inputValue().catch(() => '');

async function openBook(pages: number, name: string): Promise<{ app: Awaited<ReturnType<typeof openEditorApp>>['app']; page: Page; bridge: Awaited<ReturnType<typeof openEditorApp>>['bridge'] }> {
  const { app, page, bridge } = await openEditorApp();
  const file = writeDoc(name, await makeBookDoc({ pages }));
  await openOnDisk(page, bridge, [file], 1);
  await settled(page);
  await installProbe(page);
  return { app, page, bridge };
}

async function measure(page: Page, act: () => Promise<void>, pagesAfter?: number): Promise<ProbeReport> {
  await resetProbe(page);
  await act();
  await settled(page, pagesAfter);
  return stopProbe(page);
}

function assertStable(r: ProbeReport, label: string, newPages = 0, focusMayMove = false): void {
  assert.equal(r.blankPageFrames, 0, `${label}: no frame shows a blank page (${r.firstBlank})`);
  assert.equal(r.blankThumbFrames, 0, `${label}: no frame shows a blank thumbnail`);
  assert.equal(r.emptyTextFrames, 0, `${label}: the text layer is never empty while the page is on screen`);
  assert.equal(r.viewerHostsCreated, 0, `${label}: the viewer is not rebuilt`);
  assert.equal(r.thumbHostsCreated, 0, `${label}: the thumbnail strip is not rebuilt`);
  assert.ok(r.pageElementsCreated <= newPages, `${label}: only new pages get new elements (${r.pageElementsCreated} > ${newPages}; created: ${r.createdLog.join(', ')}; idle at start: ${r.idleAtReset})`);
  assert.ok(r.thumbElementsCreated <= newPages, `${label}: only new pages get new thumbnails (${r.thumbElementsCreated} > ${newPages})`);
  if (!focusMayMove) assert.equal(r.focusLost, false, `${label}: focus stays where it was`);
}

for (const size of [8, 300]) {
  describe(`editing a ${size}-page document updates the view in place`, () => {
    it('rotate, duplicate, delete, move, insert blank, undo and redo never blank the viewer or thumbnails', async () => {
      const { app, page } = await openBook(size, `stable-${size}.pdf`);
      try {
        await pickThumb(page, 3);
        await settled(page, size);
        assertStable(await measure(page, () => button(page, 'Rotate ⟳').click(), size), 'rotate');
        assertStable(await measure(page, () => button(page, 'Duplicate').click(), size + 1), 'duplicate', 1);
        assertStable(await measure(page, () => button(page, 'Insert blank').click(), size + 2), 'insert blank', 1);
        await pickThumb(page, 2);
        await settled(page, size + 2);
        assertStable(await measure(page, () => button(page, 'Delete').click(), size + 1), 'delete', 0, true); // the focused thumbnail was the deleted page
        await pickThumb(page, 2);
        await settled(page, size + 1);
        assertStable(await measure(page, () => button(page, 'Move down').click(), size + 1), 'move');
        // Page counts after each undo (move, delete, insert blank, duplicate, rotate) and each redo (rotate, duplicate, insert blank, delete, move).
        for (const [i, count] of [size + 1, size + 2, size + 1, size, size].entries()) {
          assertStable(await measure(page, () => button(page, 'Undo').click(), count), `undo ${i + 1}`, 1);
        }
        for (const [i, count] of [size, size + 1, size + 2, size + 1, size + 1].entries()) {
          assertStable(await measure(page, () => button(page, 'Redo').click(), count), `redo ${i + 1}`, 1);
        }
      } finally {
        await app.close();
      }
    });

    it('keeps the right content on the right pages after delete, move and undo (reused pages are renumbered correctly)', async () => {
      const { app, page } = await openBook(size, `content-${size}.pdf`);
      try {
        // An edit is shown a moment after the click, so poll until the page strip shows the expected content.
        const showsBook = async (expected: number[]): Promise<void> => {
          const deadline = Date.now() + 15_000;
          let problem = '';
          for (;;) {
            await settled(page);
            const texts = await visibleTexts(page);
            problem = texts.length === 0 ? 'no page on screen' : '';
            for (const t of texts.filter((x) => x.page >= 1 && x.page <= expected.length)) {
              if (!new RegExp(`BOOKPAGE ${expected[t.page - 1]}(?!\\d)`).test(t.text)) problem = `page ${t.page} shows BOOKPAGE ${expected[t.page - 1]}, got "${t.text.slice(0, 40)}"`;
            }
            if (!problem || Date.now() > deadline) break;
            await page.waitForTimeout(100);
          }
          assert.equal(problem, '');
        };
        const order = Array.from({ length: size }, (_, i) => i + 1);
        await showsBook(order);
        await pickThumb(page, 2);
        await button(page, 'Delete').click();
        order.splice(1, 1);
        await waitForThumbs(page, order.length);
        await showsBook(order);
        await pickThumb(page, 1);
        await button(page, 'Move down').click();
        [order[0], order[1]] = [order[1] as number, order[0] as number];
        await showsBook(order);
        await button(page, 'Undo').click();
        [order[0], order[1]] = [order[1] as number, order[0] as number];
        await showsBook(order);
        await button(page, 'Undo').click();
        order.splice(1, 0, 2);
        await showsBook(order);
        // The thumbnail strip agrees with the page strip. The strip is updated in its own step after the page view, so
        // wait (bounded) for it to have the final number of thumbnails before comparing their numbering.
        await waitForThumbs(page, order.length);
        const labels = await page.evaluate(() => [...document.querySelectorAll('.pw-thumb-host:not([hidden]) .pw-thumb')].map((t) => (t as HTMLElement).dataset.page));
        assert.deepEqual(labels, order.map((_, i) => String(i + 1)));
      } finally {
        await app.close();
      }
    });
  });
}

describe('state that must survive an edit', () => {
  it('keeps the page selection, the zoom and the reading page when pages are rotated', async () => {
    const { app, page } = await openBook(40, 'state.pdf');
    try {
      await pickThumb(page, 5);
      await pickThumb(page, 7, ['Control']);
      await settled(page);
      const zoomBefore = await page.locator('.pw-zoom, [data-testid="zoom-label"]').first().textContent().catch(() => null);
      const report = await measure(page, () => button(page, 'Rotate ⟳').click());
      assertStable(report, 'rotate with selection');
      const picked = await page.evaluate(() => [...document.querySelectorAll('.pw-thumb-host:not([hidden]) .pw-thumb[data-picked="true"]')].map((t) => (t as HTMLElement).dataset.page));
      assert.deepEqual(picked, ['5', '7'], 'the pages the user picked are still picked');
      assert.equal(report.anchorChanges, 0, 'the page the reader is on does not change');
      const zoomAfter = await page.locator('.pw-zoom, [data-testid="zoom-label"]').first().textContent().catch(() => null);
      assert.equal(zoomAfter, zoomBefore);
    } finally {
      await app.close();
    }
  });

  it('keyboard focus on a thumbnail survives undo and redo from the keyboard', async () => {
    const { app, page } = await openBook(40, 'focus.pdf');
    try {
      await pickThumb(page, 5);
      await button(page, 'Rotate ⟳').click();
      await settled(page);
      await page.locator('.pw-thumb-host:not([hidden]) .pw-thumb[data-page="7"]').focus();
      for (const key of ['Control+z', 'Control+y']) {
        const report = await measure(page, () => page.keyboard.press(key));
        assertStable(report, key);
        assert.equal(await page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset?.page), '7', `${key}: the thumbnail keeps keyboard focus`);
      }
    } finally {
      await app.close();
    }
  });

  it('selection follows pages that move and drops pages that were deleted', async () => {
    const { app, page } = await openBook(12, 'selection.pdf');
    try {
      await pickThumb(page, 4);
      await pickThumb(page, 8, ['Control']);
      await button(page, 'Insert blank').click(); // after the last selected page: pages 1..8 stay, blank is 9
      await settled(page);
      const picked = await page.evaluate(() => [...document.querySelectorAll('.pw-thumb-host:not([hidden]) .pw-thumb[data-picked="true"]')].map((t) => (t as HTMLElement).dataset.page));
      assert.deepEqual(picked, ['4', '8']);
    } finally {
      await app.close();
    }
  });
});

describe('rapid and overlapping edits', () => {
  it('twenty quick edits and undos end in the right document with no flash and no errors', async () => {
    const { app, page } = await openBook(30, 'rapid.pdf');
    try {
      await pickThumb(page, 3);
      // Picking a page scrolls to it: wait until the pages now on screen are drawn, so the measurement starts from a complete view
      // (otherwise a page that is merely not drawn yet, never one that was drawn and went blank, is counted as a flash).
      await settled(page, 30);
      const report = await measure(page, async () => {
        for (let i = 0; i < 6; i++) await button(page, 'Rotate ⟳').click({ noWaitAfter: true });
        for (let i = 0; i < 4; i++) await button(page, 'Duplicate').click({ noWaitAfter: true });
        for (let i = 0; i < 5; i++) await button(page, 'Undo').click({ noWaitAfter: true });
        for (let i = 0; i < 5; i++) await button(page, 'Redo').click({ noWaitAfter: true });
      });
      assert.equal(report.blankPageFrames, 0, `no blank page at any frame (first blank: ${report.firstBlank}; every page drawn at reset: ${report.idleAtReset}; created: ${JSON.stringify(report.createdLog)})`);
      assert.equal(report.blankThumbFrames, 0, 'no blank thumbnail at any frame');
      assert.equal(report.viewerHostsCreated + report.thumbHostsCreated, 0);
      // Playwright can lose a click on a button that becomes disabled the instant it is pressed, so the number of
      // edits that ran is not fixed. What must hold whatever ran: every view of the document agrees.
      await settled(page);
      // Queued edits are applied one after another, so the views reach their final page count a while after the last
      // click. Wait (bounded) until the editing controls are idle and every count has stayed the same for a second; if
      // that never happens the assertions below report what they see.
      const snapshot = (): Promise<string> =>
        page.evaluate(() => {
          const thumbCount = document.querySelectorAll('.pw-thumb-host:not([hidden]) .pw-thumb').length;
          const pageCount = document.querySelectorAll('.pw-page-host:not([hidden]) .pw-page').length;
          const rotate = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Rotate'));
          return `${thumbCount}/${pageCount}/${document.querySelector('.pw-page-total')?.textContent}/${rotate ? !rotate.disabled : 'none'}`;
        });
      let last = '';
      let same = 0;
      for (const start = Date.now(); same < 5 && Date.now() - start < 30_000; ) {
        const now = await snapshot();
        same = now === last && now.endsWith('/true') ? same + 1 : 0;
        last = now;
        await page.waitForTimeout(200);
      }
      await settled(page);
      const thumbs = await page.locator('.pw-thumb-host:not([hidden]) .pw-thumb').count();
      const pageEls = await page.locator('.pw-page-host:not([hidden]) .pw-page').count();
      const total = Number(((await page.locator('.pw-page-total').textContent()) ?? '').replace(/\D/g, ''));
      assert.ok(thumbs >= 30 && thumbs <= 34, `a plausible page count (${thumbs})`);
      assert.equal(pageEls, thumbs, 'the page strip and the thumbnail strip agree');
      assert.equal(total, thumbs, 'the page total agrees');
      const labels = await page.evaluate(() => [...document.querySelectorAll('.pw-thumb-host:not([hidden]) .pw-thumb')].map((t) => (t as HTMLElement).dataset.page));
      assert.deepEqual(labels, Array.from({ length: thumbs }, (_, i) => String(i + 1)), 'pages are numbered 1..n without gaps or repeats');
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('Undo clicked while the previous edit is still being drawn ends consistent', async () => {
    const { app, page } = await openBook(60, 'undo-during.pdf');
    try {
      await pickThumb(page, 2);
      await button(page, 'Duplicate').click({ noWaitAfter: true });
      await button(page, 'Undo').click({ noWaitAfter: true });
      await button(page, 'Redo').click({ noWaitAfter: true });
      await button(page, 'Undo').click({ noWaitAfter: true });
      await settled(page);
      await waitForThumbs(page, 60);
      const texts = await visibleTexts(page);
      for (const t of texts) assert.match(t.text, new RegExp(`BOOKPAGE ${t.page}(?!\\d)`));
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});

describe('tabs and closing while an edit is pending', () => {
  it('switching to another tab right after an edit still shows the edit when switching back, and the other tab is untouched', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const a = writeDoc('tab-a.pdf', await makeBookDoc({ pages: 20 }));
      const b = writeDoc('tab-b.pdf', await makeBookDoc({ pages: 9 }));
      await openOnDisk(page, bridge, [a], 1);
      await openOnDisk(page, bridge, [b], 2);
      await switchTab(page, 'tab-a.pdf');
      await settled(page);
      await pickThumb(page, 2);
      await button(page, 'Delete').click({ noWaitAfter: true });
      await switchTab(page, 'tab-b.pdf');
      await settled(page);
      assert.equal(await page.locator('.pw-thumb-host:not([hidden]) .pw-thumb').count(), 9);
      await switchTab(page, 'tab-a.pdf');
      await waitForThumbs(page, 19);
      await settled(page);
      const texts = await visibleTexts(page);
      assert.ok(texts.length > 0);
      assert.match(texts.find((t) => t.page === 2)?.text ?? '', /BOOKPAGE 3(?!\d)/);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('closing a document while its edit is still being shown leaves no errors and no leftover views', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const a = writeDoc('close-a.pdf', await makeBookDoc({ pages: 80 }));
      await openOnDisk(page, bridge, [a], 1);
      await settled(page);
      await pickThumb(page, 2);
      await button(page, 'Duplicate').click({ noWaitAfter: true });
      await page.getByRole('button', { name: 'Close close-a.pdf' }).click();
      await page.getByRole('button', { name: 'Don’t save' }).click();
      await waitForTabCount(page, 0);
      await page.waitForTimeout(500);
      assert.equal(await page.locator('.pw-page-host').count(), 0, 'no viewer is left behind');
      assert.equal(await page.locator('.pw-thumb-host').count(), 0, 'no thumbnail strip is left behind');
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});

describe('editing runs in the worker', () => {
  it('starts the editing worker, keeps edits correct through it, and does not report problems', async () => {
    const { app, page, bridge } = await openEditorApp();
    const workerUrls: string[] = [];
    page.on('worker', (w) => workerUrls.push(w.url()));
    try {
      const a = writeDoc('worker-a.pdf', await makeBookDoc({ pages: 40 }));
      await openOnDisk(page, bridge, [a], 1);
      await settled(page);
      await pickThumb(page, 1);
      await button(page, 'Duplicate').click();
      await waitForThumbs(page, 41);
      assert.ok(workerUrls.some((u) => /edit\.worker\.js/.test(u)), `an editing worker was started (saw: ${workerUrls.join(', ')})`);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});
