/**
 * Real Electron on Windows: the page toolbar stays one row and puts what does not fit into "More…".
 * For each Windows display scale (100%, 150%) and window size (a 1280x800 screen, the same screen at 150%, a small window), with
 * and without forced colours (a Windows contrast theme, emulated: switching the user's Windows theme is not ours to do):
 * - the page toolbar is one row, nothing in it cuts off its label, and the most used commands are in the row at 1280x800, 100%;
 * - "More…" opens with a mouse click, a command chosen there works (Insert blank adds a page) and closes the panel;
 * - the keyboard reaches it: Enter opens, Tab goes into the panel, Escape closes and returns focus to "More…";
 * - shortcuts still work for commands that are in the panel (Ctrl+Z undoes the inserted page).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { makeFeatureDoc } from '../support/edit-fixtures';
import { capture, closeApp, launch, openFile, suite, type Running } from './windows-support';

const BAR = '[role="toolbar"][aria-label="Page editing toolbar"]';
const MORE = `${BAR} .pw-more-button`;

interface Layout {
  rows: number;
  height: number;
  buttonHeight: number;
  inRow: string[];
  inMore: string[];
  cut: string[];
  pageTop: number;
  innerWidth: number;
  scrollWidth: number;
}
const layoutOf = (page: Running['window']) =>
  page.evaluate((sel): Layout => {
    const bar = document.querySelector(sel) as HTMLElement;
    const row = bar.querySelector('.pw-onerow-items') as HTMLElement;
    // (no named functions in here: the test runner's compiler would wrap them in a helper the page does not have)
    const visible = Array.from(bar.querySelectorAll<HTMLElement>('.pw-onerow-items .pw-bar-item, .pw-more-button'));
    const tops: number[] = [];
    for (const e of visible) {
      const r = e.getBoundingClientRect();
      if (!tops.some((t) => Math.abs(t - (r.top + r.height / 2)) < r.height / 2)) tops.push(r.top + r.height / 2);
    }
    const rowBox = row.getBoundingClientRect();
    const cut: string[] = [];
    for (const b of Array.from(row.querySelectorAll('button'))) {
      const r = b.getBoundingClientRect();
      if (b.scrollWidth > b.clientWidth + 1 || r.right > rowBox.right + 0.5) cut.push((b.textContent ?? '').trim());
    }
    const firstButton = row.querySelector('button') as HTMLElement;
    return {
      rows: tops.length,
      height: bar.getBoundingClientRect().height,
      buttonHeight: firstButton.getBoundingClientRect().height,
      inRow: Array.from(row.querySelectorAll('button')).map((b) => (b.textContent ?? '').trim()),
      inMore: Array.from(bar.querySelectorAll('.pw-more-panel button')).map((b) => (b.textContent ?? '').trim()),
      cut,
      pageTop: document.querySelector('.pw-scroller')?.getBoundingClientRect().top ?? -1,
      innerWidth: window.innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
    };
  }, BAR);

const pageCount = (page: Running['window']) => page.locator('.pw-page-host:not([hidden]) .pw-page').count();

describe('real Electron on Windows: one-row toolbar with "More…"', suite, () => {
  let dir = '';
  let run: Running | undefined;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw leiste '));
  });
  after(async () => {
    await closeApp(run);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  for (const scale of [1, 1.5]) {
    it(`display scale ${scale * 100}%: one row at every window size, with and without a contrast theme; mouse, keyboard and shortcuts reach every command`, async () => {
      const file = path.join(dir, `Leiste-${scale}.pdf`);
      fs.writeFileSync(file, await makeFeatureDoc({ pages: 2 }));
      run = await launch(scale);
      await capture(run, `toolbar-${scale}`, async () => {
        const r = run as Running;
        const w = r.window;
        await openFile(r, file, 1);
        // window sizes in Windows' own units (DIPs): a 1280x800 screen, the same screen at this scale, a small window
        const sizes: Array<[number, number]> = [[1280, 800], [Math.round(1280 / 1.5), Math.round(800 / 1.5)], [800, 560]];
        // the last is the smallest window the app allows (minWidth 800, minHeight 560, outer size): the content area comes out a little smaller
        for (const [width, height] of sizes) {
          for (const forced of ['none', 'active'] as const) {
            const where = `${scale * 100}% ${width}x${height} forced colours ${forced}`;
            const actual = await r.app.evaluate(({ BrowserWindow }, s) => {
              const win = BrowserWindow.getAllWindows()[0];
              win?.unmaximize();
              win?.setContentSize(s[0], s[1]);
              return win?.getContentSize()[0] ?? s[0];
            }, [width, height] as [number, number]);
            await w.emulateMedia({ forcedColors: forced });
            await w.waitForFunction(([cw, f]) => Math.abs(window.innerWidth - cw) <= 2 && document.documentElement.dataset.contrast === (f === 'active' ? 'high' : 'normal'), [actual, forced] as const, { timeout: 10_000 });
            await w.waitForTimeout(300);
            const l = await layoutOf(w);
            console.log(`TOOLBAR ${where}: ${l.rows} row(s), bar ${Math.round(l.height)}px, ${l.inRow.length} in the row, ${l.inMore.length} in More, page area at ${Math.round(l.pageTop)}px`);
            assert.equal(l.rows, 1, `${where}: one row (${JSON.stringify(l)})`);
            assert.ok(l.height < 2 * l.buttonHeight, `${where}: bar ${l.height}px for buttons ${l.buttonHeight}px`);
            assert.deepEqual(l.cut, [], `${where}: no label cut off`);
            assert.ok(l.scrollWidth <= l.innerWidth + 1, `${where}: nothing wider than the window (${l.scrollWidth} > ${l.innerWidth})`);
            assert.ok(l.inMore.length > 0 && (await w.locator(MORE).isVisible()), `${where}: "More…" is shown when commands do not fit`);
            assert.equal(new Set([...l.inRow, ...l.inMore]).size, l.inRow.length + l.inMore.length, `${where}: no command twice`);
            if (scale === 1 && width === 1280) {
              for (const name of ['Save', 'Undo', 'Redo', 'Edit text', 'Comment', 'Edit objects', 'Rotate ⟳', 'Delete']) assert.ok(l.inRow.includes(name), `${where}: ${name} in the row`);
            }
          }
        }

        // at the smallest size, with a contrast theme still on: mouse
        const more = w.locator(MORE);
        const before = await pageCount(w);
        await more.click();
        assert.equal(await more.getAttribute('aria-expanded'), 'true');
        const panel = w.locator(`${BAR} .pw-more-panel`);
        const fits = await panel.evaluate((p) => {
          const b = p.getBoundingClientRect();
          return b.left >= -0.5 && b.right <= window.innerWidth + 0.5 && b.top >= 0 && b.bottom <= window.innerHeight + 0.5;
        });
        assert.ok(fits, 'the "More…" panel fits the window');
        await panel.getByRole('button', { name: 'Insert blank', exact: true }).click();
        await w.waitForFunction((n) => document.querySelectorAll('.pw-page-host:not([hidden]) .pw-page').length === n + 1, before, { timeout: 15_000 });
        assert.equal(await more.getAttribute('aria-expanded'), 'false', 'choosing a command closes the panel');

        // a shortcut for a command that is not in the row works without opening the panel
        await w.locator('.pw-scroller').click({ position: { x: 5, y: 5 } });
        await w.keyboard.press('Control+z');
        await w.waitForFunction((n) => document.querySelectorAll('.pw-page-host:not([hidden]) .pw-page').length === n, before, { timeout: 15_000 });
        assert.equal(await pageCount(w), before);

        // keyboard: Enter opens, Tab goes in, Escape closes and returns to the button
        await more.focus();
        await w.keyboard.press('Enter');
        assert.equal(await more.getAttribute('aria-expanded'), 'true');
        await w.keyboard.press('Tab');
        assert.ok(await panel.evaluate((p) => p.contains(document.activeElement)), 'Tab goes into the panel');
        await w.keyboard.press('Escape');
        assert.equal(await more.getAttribute('aria-expanded'), 'false');
        assert.ok(await more.evaluate((b) => document.activeElement === b), 'focus is back on "More…"');
        assert.deepEqual(r.problems, []);
      });
      await closeApp(run);
      run = undefined;
    });
  }
});
