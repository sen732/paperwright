/**
 * The sidebar's view tabs (Pages, Bookmarks, Comments, Search) can all be seen and clicked when the panel is at its narrow Pages
 * width, at interface sizes 100% and 150%. Found on Windows: the tabs ran past the panel's edge under the page view, so
 * "Comments" was cut off and "Search" could not be seen or clicked at all.
 */
import assert from 'node:assert/strict';
import { after, before, it } from 'node:test';
import { startHarness, type Harness } from './harness';
import { openEditorApp, openOnDisk, useHarness, writeDoc } from './editor-app';
import { makeFeatureDoc } from '../support/edit-fixtures';

let h: Harness;
before(async () => {
  h = await startHarness();
  useHarness(h);
});
after(async () => {
  await h?.close();
});

it('every sidebar tab is inside the panel and is what a click at its far edge reaches', async () => {
  const { app, page, bridge } = await openEditorApp();
  try {
    await page.setViewportSize({ width: 1100, height: 750 });
    await openOnDisk(page, bridge, [writeDoc('tabs.pdf', await makeFeatureDoc({ pages: 2 }))], 1);
    for (const scale of ['1', '1.5']) {
      await page.evaluate((s) => document.documentElement.style.setProperty('--ui-scale', s), scale);
      await page.waitForTimeout(200);
      const hidden = await page.evaluate(() => {
        const aside = document.querySelector('.pw-sidebar') as HTMLElement;
        const panel = aside.getBoundingClientRect();
        const out: string[] = [];
        for (const b of Array.from(aside.querySelectorAll<HTMLElement>('.pw-sidebar-tabs button'))) {
          const r = b.getBoundingClientRect();
          const far = document.elementFromPoint(r.right - 3, r.top + r.height / 2);
          if (r.right > panel.right + 1 || !far || !b.contains(far)) out.push(`${b.textContent} (${Math.round(r.left)}–${Math.round(r.right)} in a ${Math.round(panel.width)} px panel)`);
        }
        return out;
      });
      assert.deepEqual(hidden, [], `interface size ${scale}: tabs that cannot be fully seen`);
    }
    // and each one works
    await page.locator('.pw-sidebar-tabs button', { hasText: 'Search' }).click();
    assert.equal(await page.locator('.pw-sidebar-tabs button', { hasText: 'Search' }).getAttribute('aria-pressed'), 'true');
    assert.deepEqual(app.problems, []);
  } finally {
    await app.close();
  }
});
