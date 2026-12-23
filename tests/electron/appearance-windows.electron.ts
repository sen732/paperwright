/**
 * Real Electron on Windows at 150% display scale: appearance (Section 15).
 * - "Same as the system" follows Windows' light/dark setting as Electron reports it (nativeTheme), live, without a restart.
 * - Forced colours (Windows contrast themes; emulated here, since switching the user's Windows theme is not ours to do) turn on
 *   the high-contrast look.
 * - At interface size 150% in a 1100x800 window: nothing is wider than the window, no toolbar button cuts off its label, the page
 *   area is still on screen, and the Preferences dialog fits the window (its own content scrolls).
 * - The interface size is kept after a restart.
 * Measurements are printed so that the toolbar height, an open UI question, is on record without being asserted.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { makeFeatureDoc } from '../support/edit-fixtures';
import { button, capture, closeApp, launch, openFile, suite, type Running } from './windows-support';

const luminance = (rgb: string): number => {
  const [r, g, b] = (rgb.match(/\d+(\.\d+)?/g) ?? ['0', '0', '0']).slice(0, 3).map(Number);
  return 0.2126 * (r as number) + 0.7152 * (g as number) + 0.0722 * (b as number);
};

describe('real Electron on Windows: appearance at 150% display scale', suite, () => {
  let dir = '';
  let profile = '';
  let run: Running | undefined;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw aussehen '));
    profile = path.join(dir, 'profile');
    fs.mkdirSync(profile);
  });
  after(async () => {
    await closeApp(run);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('follows the system theme live, honours forced colours, lays out at interface size 150%, and keeps the size', async () => {
    const file = path.join(dir, 'Ansicht.pdf');
    fs.writeFileSync(file, await makeFeatureDoc({ pages: 2 }));
    run = await launch(1.5, { profile });
    await capture(run, 'appearance', async () => {
      const r = run as Running;
      await r.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1100, 800));
      await openFile(r, file, 1);
      const bg = () => r.window.evaluate(() => getComputedStyle(document.body).backgroundColor);
      const scheme = () => r.window.evaluate(() => document.documentElement.dataset.scheme);

      // the theme follows Windows' setting while "Same as the system" is chosen
      // (Playwright emulates a light colour scheme by default; that emulation is switched off so the window sees what Windows and
      // Electron report)
      await r.window.emulateMedia({ colorScheme: null, forcedColors: null });
      await r.app.evaluate(({ nativeTheme }) => (nativeTheme.themeSource = 'dark'));
      await r.window.waitForFunction(() => document.documentElement.dataset.scheme === 'dark', undefined, { timeout: 10_000 });
      assert.ok(luminance(await bg()) < 80, `dark background: ${await bg()}`);
      await r.app.evaluate(({ nativeTheme }) => (nativeTheme.themeSource = 'light'));
      await r.window.waitForFunction(() => document.documentElement.dataset.scheme === 'light', undefined, { timeout: 10_000 });
      assert.ok(luminance(await bg()) > 180, `light background: ${await bg()}`);
      assert.equal(await scheme(), 'light');

      // forced colours (a Windows contrast theme) turn on the high-contrast look
      await r.window.emulateMedia({ forcedColors: 'active' });
      await r.window.waitForFunction(() => document.documentElement.dataset.contrast === 'high', undefined, { timeout: 10_000 });
      await r.window.emulateMedia({ forcedColors: 'none' });
      await r.window.waitForFunction(() => document.documentElement.dataset.contrast === 'normal', undefined, { timeout: 10_000 });

      // interface size 150%
      await button(r.window, 'Preferences…').click();
      await r.window.locator('#pref-scale').selectOption('1.5');
      await r.window.waitForFunction(() => document.documentElement.style.getPropertyValue('--ui-scale') === '1.5', undefined, { timeout: 10_000 });
      const prefsBox = await r.window.locator('.pw-modal').first().evaluate((m) => {
        const b = m.getBoundingClientRect();
        return { top: b.top, bottom: b.bottom, left: b.left, right: b.right, w: innerWidth, h: innerHeight };
      });
      assert.ok(prefsBox.top >= 0 && prefsBox.left >= 0 && prefsBox.bottom <= prefsBox.h + 1 && prefsBox.right <= prefsBox.w + 1, `the Preferences dialog fits the window: ${JSON.stringify(prefsBox)}`);
      await r.window.keyboard.press('Escape');

      const layout = await r.window.evaluate(() => {
        // a button is cut off when its label is wider than the button, or when a container that does not scroll hides part of it
        const cut: string[] = [];
        for (const b of Array.from(document.querySelectorAll<HTMLElement>('button'))) {
          if (b.getClientRects().length === 0 || !b.innerText.trim()) continue;
          const box = b.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(b);
          const text = range.getBoundingClientRect();
          let hidden = text.width > box.width + 1;
          let scrolledAway = false;
          for (let a = b.parentElement; a && !hidden; a = a.parentElement) {
            const st = getComputedStyle(a);
            const ab = a.getBoundingClientRect();
            const outside = box.right > ab.right + 1 || box.left < ab.left - 1 || box.bottom > ab.bottom + 1 || box.top < ab.top - 1;
            if (/auto|scroll/.test(st.overflowX + st.overflowY)) scrolledAway ||= outside;
            // a container that clips only vertically (a panel shorter than its list) is like a scrolled one: the rest is below
            else if ((st.overflowX === 'hidden' || st.overflowX === 'clip') && (box.right > ab.right + 1 || box.left < ab.left - 1)) hidden = true;
            else if (/hidden|clip/.test(st.overflowY) && outside) scrolledAway = true;
          }
          // something else drawn over its far end (Windows acceptance: the sidebar tabs ran under the page view)
          if (!hidden && !scrolledAway && box.right <= innerWidth && box.bottom <= innerHeight) {
            const far = document.elementFromPoint(box.right - 3, box.top + box.height / 2);
            if (!far || !b.contains(far)) hidden = true;
          }
          if (hidden) cut.push(b.innerText.trim());
        }
        const scroller = document.querySelector('.pw-scroller') as HTMLElement | null;
        const sb = scroller?.getBoundingClientRect();
        const bars = Array.from(document.querySelectorAll<HTMLElement>('.pw-toolbar, [role="toolbar"]')).map((t) => Math.round(t.getBoundingClientRect().height));
        return { docWidth: document.documentElement.scrollWidth, winWidth: innerWidth, winHeight: innerHeight, cut, pageArea: sb ? { top: Math.round(sb.top), height: Math.round(sb.height) } : null, bars };
      });
      console.log('LAYOUT at 150% display scale and 150% interface size:', JSON.stringify(layout));
      assert.ok(layout.docWidth <= layout.winWidth + 1, `nothing is wider than the window: ${layout.docWidth} > ${layout.winWidth}`);
      assert.deepEqual(layout.cut, [], 'no button cuts off its label');
      assert.ok(layout.pageArea && layout.pageArea.height > 0 && layout.pageArea.top < layout.winHeight, `the page area is on screen: ${JSON.stringify(layout.pageArea)}`);
    });
    await closeApp(run);
    run = undefined;

    // the interface size is kept
    run = await launch(1.5, { profile });
    await capture(run, 'appearance-restart', async () => {
      const r = run as Running;
      await r.window.waitForFunction(() => document.documentElement.style.getPropertyValue('--ui-scale') === '1.5', undefined, { timeout: 15_000 });
    });
    await closeApp(run);
    run = undefined;
  });
});
