/**
 * The page editing toolbar and the comment toolbar stay one row high at any window size, interface size and contrast; what does
 * not fit is in "More…", in the same order, with nothing lost. "More…" works by keyboard (Enter opens it, Tab walks into it,
 * Escape closes it and returns to the button) and closes when a command is chosen.
 */
import assert from 'node:assert/strict';
import { after, before, it } from 'node:test';
import type { Page } from 'playwright';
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

const PAGE_COMMANDS = ['Save', 'Save As…', 'Undo', 'Redo', 'Edit text', 'Add text', 'Comment', 'Edit objects', 'Shapes', 'Add link', 'Replace text…', 'Rotate ⟲', 'Rotate ⟳', 'Delete', 'Duplicate', 'Move up', 'Move down', 'Insert blank', 'Insert from file…', 'Replace pages…', 'Extract…', 'Split…', 'Merge…', 'Header & footer…', 'Page numbers…', 'Watermark…', 'Remove watermark', 'Crop…', 'Links…', 'Destinations…', 'Page labels…', 'Add picture…', 'Background…', 'Resize…', 'Sign…', 'Sign invisibly…', 'Signatures…'];

interface BarState {
  rows: number[];
  height: number;
  buttonHeight: number;
  inRow: string[];
  inMore: string[];
  cut: string[];
}
async function bar(page: Page, label: string): Promise<BarState> {
  return page.evaluate((label) => {
    const b = document.querySelector(`[role="toolbar"][aria-label="${label}"]`) as HTMLElement;
    const row = b.querySelector('.pw-onerow-items') as HTMLElement;
    const names = (root: Element | null) => (root ? Array.from(root.querySelectorAll<HTMLElement>('button, label.pw-check, select')).map((e) => (e.tagName === 'SELECT' ? `[${e.getAttribute('aria-label')}]` : (e.textContent ?? '').trim())) : []);
    const visible = Array.from(row.querySelectorAll<HTMLElement>('[data-bar-item]'));
    const rb = row.getBoundingClientRect();
    const cut = visible.filter((e) => { const r = e.getBoundingClientRect(); return r.right > rb.right + 0.5 || r.bottom > rb.bottom + 0.5; }).map((e) => (e.textContent ?? '').trim());
    // items on one line overlap vertically; an item that starts below the bottom of the first one is on another line
    const firstBottom = Math.min(...visible.map((e) => e.getBoundingClientRect().bottom));
    const tops = Array.from(new Set(visible.map((e) => (e.getBoundingClientRect().top >= firstBottom ? Math.round(e.getBoundingClientRect().top) : 0))));
    const btn = row.querySelector('button') as HTMLElement;
    return { rows: tops, height: b.getBoundingClientRect().height, buttonHeight: btn.getBoundingClientRect().height, inRow: names(row), inMore: names(b.querySelector('.pw-more-panel')), cut };
  }, label);
}

it('stays one row with everything reachable, at 100% and 150%, in small windows and with high contrast', async () => {
  const { app, page, bridge } = await openEditorApp();
  try {
    await openOnDisk(page, bridge, [writeDoc('bar.pdf', await makeFeatureDoc({ pages: 2 }))], 1);
    for (const [w, hgt, scale, contrast] of [[1280, 800, '1', 'normal'], [1280, 800, '1.5', 'normal'], [1024, 700, '1', 'high'], [800, 600, '1.5', 'high'], [640, 480, '2', 'normal']] as const) {
      await page.setViewportSize({ width: w, height: hgt });
      await page.evaluate(([s, c]) => {
        document.documentElement.style.setProperty('--ui-scale', s);
        document.documentElement.dataset.contrast = c;
      }, [scale, contrast] as [string, string]);
      await page.waitForTimeout(300);
      const s = await bar(page, 'Page editing toolbar');
      const where = `${w}x${hgt} at ${scale}, contrast ${contrast}`;
      assert.equal(s.rows.length, 1, `${where}: one row, item tops ${s.rows}`);
      assert.ok(s.height < s.buttonHeight * 2, `${where}: bar ${s.height}px for ${s.buttonHeight}px buttons`);
      assert.deepEqual(s.cut, [], `${where}: nothing clipped in the row`);
      const all = [...s.inRow, ...s.inMore].filter((n) => n !== 'More…' && n !== 'Keep backup');
      assert.deepEqual(all, PAGE_COMMANDS, `${where}: every command once, in order (row: ${s.inRow.length}, More: ${s.inMore.length})`);
      assert.ok([...s.inRow, ...s.inMore].includes('Keep backup'), `${where}: Keep backup`);
      if (w === 1280 && scale === '1') {
        for (const name of ['Save', 'Undo', 'Redo', 'Edit text', 'Comment', 'Edit objects', 'Rotate ⟳', 'Delete']) assert.ok(s.inRow.includes(name), `${name} stays visible at 1280x800: row ${s.inRow}`);
      }
      const page2 = await page.evaluate(() => document.querySelector('.pw-scroller')?.getBoundingClientRect().top ?? -1);
      console.log(`TOOLBAR ${where}: bar ${Math.round(s.height)}px, ${s.inRow.length} in the row, ${s.inMore.length} in More, page area starts at ${Math.round(page2)}px`);
    }

    // the comment toolbar too
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.evaluate(() => {
      document.documentElement.style.setProperty('--ui-scale', '1');
      document.documentElement.dataset.contrast = 'normal';
    });
    await page.getByRole('button', { name: 'Comment', exact: true }).click();
    await page.getByTestId('comment-bar').waitFor();
    await page.waitForTimeout(300);
    const c = await bar(page, 'Comment and mark-up tools');
    assert.equal(c.rows.length, 1, `comment bar rows ${c.rows}`);
    for (const n of ['Highlight', 'Accessibility…', 'Protect…', 'Flatten comments', '[Stamp]', '[Add field]']) assert.ok([...c.inRow, ...c.inMore].includes(n), `${n} reachable`);

    // keyboard: Enter opens, Tab walks in, Escape closes and returns to the button
    const more = page.locator('[aria-label="Page editing toolbar"] .pw-more-button');
    await page.setViewportSize({ width: 1024, height: 700 });
    await page.waitForTimeout(300);
    await more.focus();
    await page.keyboard.press('Enter');
    assert.equal(await more.getAttribute('aria-expanded'), 'true');
    const panel = page.locator('[aria-label="Page editing toolbar"] .pw-more-panel');
    assert.ok(await panel.isVisible());
    await page.keyboard.press('Tab');
    assert.ok(await panel.evaluate((p) => p.contains(document.activeElement)), 'Tab moves into the panel');
    await page.keyboard.press('Escape');
    assert.equal(await more.getAttribute('aria-expanded'), 'false');
    assert.ok(await more.evaluate((b) => b === document.activeElement), 'focus is back on More…');

    // choosing a command closes the panel and runs it
    await more.click();
    await panel.getByRole('button', { name: 'Resize…', exact: true }).click();
    assert.equal(await panel.isVisible(), false);
    await page.getByRole('dialog').waitFor({ timeout: 10_000 });
    await page.keyboard.press('Escape');
    // a click elsewhere closes it too
    await more.click();
    await page.mouse.click(600, 600);
    assert.equal(await more.getAttribute('aria-expanded'), 'false');
    assert.deepEqual(app.problems, []);
  } finally {
    await app.close();
  }
});

it('measures again when only the contrast changes, at every width where thicker borders matter', async () => {
  const { app, page, bridge } = await openEditorApp();
  try {
    await openOnDisk(page, bridge, [writeDoc('contrast.pdf', await makeFeatureDoc({ pages: 1 }))], 1);
    // Whether an item lands exactly on the edge depends on the width, so a range of widths is tried.
    for (let width = 1000; width <= 1300; width += 20) {
      await page.evaluate(() => void (document.documentElement.dataset.contrast = 'normal'));
      await page.setViewportSize({ width, height: 800 });
      await page.waitForTimeout(80);
      const before = await bar(page, 'Page editing toolbar');
      assert.deepEqual(before.cut, [], `${width}px, normal`);
      await page.evaluate(() => void (document.documentElement.dataset.contrast = 'high'));
      await page.waitForTimeout(80);
      const high = await bar(page, 'Page editing toolbar');
      assert.deepEqual(high.cut, [], `${width}px, contrast switched on`);
      await page.evaluate(() => void (document.documentElement.dataset.contrast = 'normal'));
      await page.waitForTimeout(80);
      assert.deepEqual((await bar(page, 'Page editing toolbar')).inRow, before.inRow, `${width}px, switched off again`);
    }
    assert.deepEqual(app.problems, []);
  } finally {
    await app.close();
  }
});
