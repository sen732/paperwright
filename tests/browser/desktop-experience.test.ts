/**
 * Section 15, the desktop experience, in the real interface with the REAL main-process stores (preferences, recent list,
 * recovery copies) on disk: themes, accent, high contrast, interface scale, resizable panels, keyboard focus, recent and
 * moved documents, session restore, and recovery of unsaved work after a window that ended without any cleanup.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { Page } from 'playwright';
import { startHarness, waitForPageRendered, type Harness } from './harness';
import { button, expectDirty, onDisk, openEditorApp, openOnDisk, pickThumb, useHarness, waitForThumbs, writeDoc } from './editor-app';
import { makeFeatureDoc } from '../support/edit-fixtures';

let h: Harness;
before(async () => {
  h = await startHarness();
  useHarness(h);
});
after(async () => {
  await h?.close();
});

const tmpUserData = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'pw-ud-ui-'));
const rootAttr = (page: Page, name: string): Promise<string | null> => page.evaluate((n) => document.documentElement.getAttribute(n), name);
const cssVar = (page: Page, name: string): Promise<string> => page.evaluate((n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim(), name);
async function openPrefs(page: Page) {
  await page.getByRole('button', { name: 'Preferences…', exact: true }).click();
  const dialog = page.getByTestId('preferences-dialog');
  await dialog.waitFor();
  return dialog;
}
async function until(page: Page, check: () => Promise<boolean>, what: string, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check().catch(() => false)) return;
    await page.waitForTimeout(50);
  }
  assert.fail(`timed out waiting for ${what}`);
}
const readPrefsFile = (dir: string): Record<string, unknown> => JSON.parse(fs.readFileSync(path.join(dir, 'preferences.json'), 'utf8')) as Record<string, unknown>;

describe('themes, accent, contrast and scale', () => {
  it('switches light, dark and system themes, high contrast and the accent colour, remembers them, and applies them at the next start', async () => {
    const dir = tmpUserData();
    const first = await openEditorApp({ userDataDir: dir, instance: 'a', startup: true });
    try {
      const { page } = first;
      await page.emulateMedia({ colorScheme: 'dark' });
      await until(page, async () => (await rootAttr(page, 'data-scheme')) === 'dark', 'the default to follow the (dark) system');
      const dialog = await openPrefs(page);
      await dialog.getByLabel('Colour theme').selectOption('light');
      await until(page, async () => (await rootAttr(page, 'data-scheme')) === 'light', 'the light theme');
      assert.equal(await page.evaluate(() => getComputedStyle(document.body).backgroundColor), 'rgb(245, 246, 248)');
      await dialog.getByLabel('Colour theme').selectOption('dark');
      await until(page, async () => (await rootAttr(page, 'data-scheme')) === 'dark', 'the dark theme');
      assert.equal(await page.evaluate(() => getComputedStyle(document.body).backgroundColor), 'rgb(30, 32, 36)');

      // "Same as the system" follows the operating system, live.
      await dialog.getByLabel('Colour theme').selectOption('system');
      await page.emulateMedia({ colorScheme: 'light' });
      await until(page, async () => (await rootAttr(page, 'data-scheme')) === 'light', 'system light');
      await page.emulateMedia({ colorScheme: 'dark' });
      await until(page, async () => (await rootAttr(page, 'data-scheme')) === 'dark', 'system dark');
      await page.emulateMedia({ colorScheme: 'light' });
      await until(page, async () => (await rootAttr(page, 'data-scheme')) === 'light', 'system light again');

      // High contrast: forced on, and following the system's "more contrast".
      await dialog.getByLabel('High contrast').selectOption('on');
      await until(page, async () => (await rootAttr(page, 'data-contrast')) === 'high', 'high contrast on');
      assert.equal(await cssVar(page, '--text'), '#000000');
      assert.equal(await cssVar(page, '--bg'), '#ffffff');
      await dialog.getByLabel('High contrast').selectOption('off');
      await until(page, async () => (await rootAttr(page, 'data-contrast')) === 'normal', 'high contrast off');
      await dialog.getByLabel('High contrast').selectOption('system');
      await page.emulateMedia({ contrast: 'more' });
      await until(page, async () => (await rootAttr(page, 'data-contrast')) === 'high', 'system more contrast');
      await page.emulateMedia({ contrast: 'no-preference' });
      await until(page, async () => (await rootAttr(page, 'data-contrast')) === 'normal', 'system normal contrast');

      // Accent colour: used everywhere (the variable), with readable text on it, and a warning when it hides the focus ring.
      await dialog.getByLabel('Accent colour').fill('#e91e63');
      await until(page, async () => (await cssVar(page, '--accent')) === '#e91e63', 'the accent');
      assert.equal(await cssVar(page, '--focus'), '#e91e63');
      await dialog.getByLabel('Accent colour').fill('#f5f6f8');
      await until(page, async () => (await cssVar(page, '--accent')) === '#f5f6f8', 'an accent equal to the background');
      assert.notEqual(await cssVar(page, '--focus'), '#f5f6f8', 'a focus ring that cannot be seen is not used');
      await dialog.getByText(/close to the background/).waitFor();
      await dialog.getByLabel('Accent colour').fill('#e91e63');
      await until(page, async () => (await cssVar(page, '--accent')) === '#e91e63', 'accent again');
      await dialog.getByLabel('Colour theme').selectOption('dark');
      await until(page, async () => readPrefsFile(dir).accent === '#e91e63' && readPrefsFile(dir).theme === 'dark', 'the choices to be stored');
      assert.deepEqual(first.app.problems, []);
    } finally {
      await first.app.close();
    }
    // A new start reads them back before anything is changed.
    const second = await openEditorApp({ userDataDir: dir, instance: 'b', startup: true });
    try {
      await until(second.page, async () => (await cssVar(second.page, '--accent')) === '#e91e63', 'the stored accent at start');
      assert.equal(await rootAttr(second.page, 'data-scheme'), 'dark');
      const dialog = await openPrefs(second.page);
      assert.equal(await dialog.getByLabel('Colour theme').inputValue(), 'dark');
      assert.equal(await dialog.getByLabel('Accent colour').inputValue(), '#e91e63');
    } finally {
      await second.app.close();
    }
  });

  it('a damaged or hand-edited preferences file never breaks the interface', async () => {
    const dir = tmpUserData();
    fs.writeFileSync(path.join(dir, 'preferences.json'), JSON.stringify({ theme: 'neon', uiScale: 99, accent: 'not-a-colour', thumbsWidth: -5, autosaveSeconds: 7, restoreSession: 'yes' }));
    const { app, page } = await openEditorApp({ userDataDir: dir, instance: 'a', startup: true });
    try {
      await until(page, async () => (await rootAttr(page, 'data-scheme')) !== null, 'the interface');
      assert.equal(await cssVar(page, '--ui-scale'), '2', 'out-of-range scale is limited, not rejected');
      const dialog = await openPrefs(page);
      assert.equal(await dialog.getByLabel('Colour theme').inputValue(), 'system');
      assert.equal(await dialog.getByLabel('Recovery copies').inputValue(), '30');
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
    fs.writeFileSync(path.join(dir, 'preferences.json'), '{ this is not json');
    const again = await openEditorApp({ userDataDir: dir, instance: 'b', startup: true });
    try {
      await again.page.waitForSelector('.pw-app');
      await (await openPrefs(again.page)).getByLabel('Interface size').selectOption('1.25');
      await until(again.page, async () => readPrefsFile(dir).uiScale === 1.25, 'a fresh file to be written');
      assert.ok(fs.existsSync(path.join(dir, 'preferences.json.corrupt')), 'the damaged file was kept aside');
    } finally {
      await again.app.close();
    }
  });

  it('scales the interface without clipping, and clicks, drags and text selection still land where the pointer is', async () => {
    const dir = tmpUserData();
    const { app, page, bridge } = await openEditorApp({ userDataDir: dir, instance: 'a', startup: true });
    try {
      const file = writeDoc('scale.pdf', await makeFeatureDoc({ pages: 4 }));
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await waitForThumbs(page, 4);
      for (const scale of [0.75, 1, 1.5, 2]) {
        let dialog = page.getByTestId('preferences-dialog');
        if ((await dialog.count()) === 0) dialog = await openPrefs(page);
        await dialog.getByLabel('Interface size').selectOption(String(scale));
        await until(page, async () => (await cssVar(page, '--ui-scale')) === String(scale), `scale ${scale}`);
        // Nothing is wider than the window, and the dialog itself fits inside it.
        const fits = await page.evaluate(() => {
          const w = window.innerWidth;
          const h2 = window.innerHeight;
          const overflowX = document.documentElement.scrollWidth - w;
          const modal = document.querySelector('.pw-modal')!.getBoundingClientRect();
          return { overflowX, modalInside: modal.left >= 0 && modal.top >= 0 && modal.right <= w + 0.5 && modal.bottom <= h2 + 0.5, rootW: document.getElementById('root')!.getBoundingClientRect().width, rootH: document.getElementById('root')!.getBoundingClientRect().height, w, h2 };
        });
        assert.ok(fits.overflowX <= 0, `scale ${scale}: horizontal overflow ${fits.overflowX}`);
        assert.ok(fits.modalInside, `scale ${scale}: dialog inside the window`);
        assert.ok(Math.abs(fits.rootW - fits.w) <= 1 && Math.abs(fits.rootH - fits.h2) <= 1, `scale ${scale}: the interface fills the window exactly (${fits.rootW}x${fits.rootH} vs ${fits.w}x${fits.h2})`);
        await dialog.getByRole('button', { name: 'Close' }).click();
        await dialog.waitFor({ state: 'detached' });
        // The toolbars never take the page area away, however large the interface is.
        const body = await page.locator('.pw-body').boundingBox();
        assert.ok(body && body.height >= 0.3 * 800, `scale ${scale}: the page area keeps at least 30% of the window (${body?.height}px)`);
        // Every toolbar button is completely inside the window.
        const clipped = await page.evaluate(() =>
          Array.from(document.querySelectorAll('.pw-toolbar button, .pw-pagebar button, .pw-tabs button'))
            .map((b) => ({ name: b.textContent?.trim() ?? '', r: b.getBoundingClientRect() }))
            .filter(({ r }) => r.width > 0 && (r.left < -0.5 || r.right > window.innerWidth + 0.5))
            .map(({ name }) => name),
        );
        assert.deepEqual(clipped, [], `scale ${scale}: toolbar buttons that are cut off`);

        // A real mouse click on the second thumbnail's pixel position selects it: hit testing agrees with layout.
        await pickThumb(page, 1);
        await page.locator('.pw-thumb-host:not([hidden]) .pw-thumb').nth(1).scrollIntoViewIfNeeded();
        const box = await page.locator('.pw-thumb-host:not([hidden]) .pw-thumb').nth(1).boundingBox();
        assert.ok(box, `scale ${scale}: thumbnail 2 is visible`);
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        await until(page, async () => (await page.locator('.pw-thumb-host:not([hidden]) .pw-thumb').nth(1).getAttribute('class'))?.includes('is-selected') === true, `thumbnail 2 selected at scale ${scale}`);

        // Double-clicking a word in the page selects exactly that word (the text layer is where it is drawn).
        const word = await page.evaluate(() => {
          const spans = Array.from(document.querySelectorAll('.pw-page-host:not([hidden]) .textLayer span')).filter((s) => /^[A-Za-z]{4,}$/.test((s.textContent ?? '').trim()));
          const s = spans[0] as HTMLElement | undefined;
          if (!s) return null;
          s.scrollIntoView({ block: 'center' });
          return (s.textContent ?? '').trim();
        });
        if (word) {
          const target = page.locator('.pw-page-host:not([hidden]) .textLayer span', { hasText: new RegExp(`^\\s*${word}\\s*$`) }).first();
          const tb = await target.boundingBox();
          if (tb) {
            await page.mouse.dblclick(tb.x + tb.width / 2, tb.y + tb.height / 2);
            const selected = await page.evaluate(() => window.getSelection()?.toString().trim() ?? '');
            assert.equal(selected, word, `scale ${scale}: a double click selects the word under the pointer`);
            await page.evaluate(() => window.getSelection()?.removeAllRanges());
          }
        }
      }
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});

describe('resizable panels', () => {
  it('drags and uses the keyboard to resize the side panel, keeps the page area usable, and remembers the width — also at 150%', async () => {
    const dir = tmpUserData();
    const { app, page, bridge } = await openEditorApp({ userDataDir: dir, instance: 'a', startup: true });
    try {
      const file = writeDoc('panel.pdf', await makeFeatureDoc({ pages: 3, outlines: true }));
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      const side = page.locator('aside.pw-sidebar');
      const widthOf = async (): Promise<number> => Math.round(await side.evaluate((e) => parseFloat(getComputedStyle(e).width)));
      assert.equal(await widthOf(), 156);
      const splitter = page.getByTestId('splitter');
      const box = (await splitter.boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + 200);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width / 2 + 90, box.y + 200, { steps: 6 });
      await page.mouse.up();
      assert.equal(await widthOf(), 246, 'dragged 90 pixels wider');
      await until(page, async () => readPrefsFile(dir).thumbsWidth === 246, 'the width to be stored');
      // Keyboard: arrows, Shift for bigger steps, Home/End for the limits, Enter for the default.
      await splitter.focus();
      await page.keyboard.press('ArrowLeft');
      assert.equal(await widthOf(), 234);
      await page.keyboard.press('Shift+ArrowRight');
      assert.equal(await widthOf(), 282);
      await page.keyboard.press('Home');
      assert.equal(await widthOf(), 120);
      await page.keyboard.press('End');
      const widest = await widthOf();
      assert.ok(widest <= 640 && widest >= 400, `End goes to the widest allowed width (${widest})`);
      const main = await page.locator('.pw-main').boundingBox();
      assert.ok(main && main.width >= 380, `the page area keeps room (${main?.width})`);
      await page.keyboard.press('Enter');
      assert.equal(await widthOf(), 156);
      assert.equal(await splitter.getAttribute('aria-valuenow'), '156');
      // The pages are still drawn after resizing (nothing went blank).
      await waitForPageRendered(page, 1);

      // The wide panels (bookmarks, comments, search) have their own width.
      await page.getByRole('button', { name: 'Bookmarks', exact: true }).click();
      assert.equal(await widthOf(), 300);
      await splitter.focus();
      await page.keyboard.press('ArrowRight');
      assert.equal(await widthOf(), 312);
      await until(page, async () => readPrefsFile(dir).sidebarWidth === 312 && readPrefsFile(dir).thumbsWidth === 156, 'both widths to be stored separately');

      // At 150% a drag of 60 screen pixels is 40 interface pixels.
      const dialog = await openPrefs(page);
      await dialog.getByLabel('Interface size').selectOption('1.5');
      await until(page, async () => (await cssVar(page, '--ui-scale')) === '1.5', 'scale 1.5');
      await dialog.getByRole('button', { name: 'Close' }).click();
      await dialog.waitFor({ state: 'detached' });
      const b2 = (await splitter.boundingBox())!;
      await page.mouse.move(b2.x + b2.width / 2, b2.y + 150);
      await page.mouse.down();
      await page.mouse.move(b2.x + b2.width / 2 + 60, b2.y + 150, { steps: 5 });
      await page.mouse.up();
      assert.equal(await widthOf(), 352);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('hides and shows the panel from the toolbar and remembers it', async () => {
    const dir = tmpUserData();
    const { app, page, bridge } = await openEditorApp({ userDataDir: dir, instance: 'a', startup: true });
    try {
      await openOnDisk(page, bridge, [writeDoc('hide.pdf', await makeFeatureDoc({ pages: 2 }))], 1);
      await page.getByRole('button', { name: 'Thumbnails', exact: true }).click();
      await until(page, async () => readPrefsFile(dir).sidebarHidden === true, 'hidden to be stored');
      assert.equal(await page.locator('aside.pw-sidebar').isVisible(), false);
      assert.equal(await page.getByTestId('splitter').count(), 0);
    } finally {
      await app.close();
    }
    const again = await openEditorApp({ userDataDir: dir, instance: 'b', startup: true });
    try {
      await openOnDisk(again.page, again.bridge, [writeDoc('hide2.pdf', await makeFeatureDoc({ pages: 2 }))], 1);
      assert.equal(await again.page.locator('aside.pw-sidebar').isVisible(), false, 'still hidden at the next start');
    } finally {
      await again.app.close();
    }
  });
});

describe('keyboard use and focus indicators', () => {
  it('every control reached with Tab shows a visible focus indicator, dialogs trap and release focus, and Escape closes them', async () => {
    for (const theme of ['dark', 'light'] as const) {
      const { app, page, bridge } = await openEditorApp({ userDataDir: tmpUserData(), instance: 'a', startup: true });
      try {
        await openOnDisk(page, bridge, [writeDoc(`kb-${theme}.pdf`, await makeFeatureDoc({ pages: 3 }))], 1);
        await waitForPageRendered(page, 1);
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        const seen: string[] = [];
        const bad: string[] = [];
        if (theme === 'light') {
          const d = await openPrefs(page);
          await d.getByLabel('Colour theme').selectOption('light');
          await d.getByRole('button', { name: 'Close' }).click();
        }
        for (let i = 0; i < 60; i++) {
          await page.keyboard.press('Tab');
          const info = await page.evaluate(() => {
            const el = document.activeElement as HTMLElement | null;
            if (!el || el === document.body) return null;
            const cs = getComputedStyle(el);
            const label = (el.getAttribute('aria-label') ?? el.textContent ?? el.tagName).trim().slice(0, 40);
            const outline = cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) >= 2 && cs.outlineColor !== 'rgba(0, 0, 0, 0)';
            const shadow = cs.boxShadow !== 'none';
            return { label: `${el.tagName.toLowerCase()}:${label}`, visible: outline || shadow, shown: el.getBoundingClientRect().width > 0 };
          });
          if (!info) continue;
          seen.push(info.label);
          if (info.shown && !info.visible) bad.push(info.label);
        }
        assert.ok(seen.length >= 20, `Tab reaches many controls (${seen.length})`);
        assert.deepEqual(bad, [], `${theme}: focused controls without a visible indicator`);
        assert.ok(seen.some((l) => l.includes('Resize')), 'the panel divider can be reached with the keyboard');
      } finally {
        await app.close();
      }
    }

    const { app, page } = await openEditorApp({ userDataDir: tmpUserData(), instance: 'a', startup: true });
    try {
      await page.getByRole('button', { name: 'Preferences…', exact: true }).focus();
      await page.keyboard.press('Enter');
      const dialog = page.getByTestId('preferences-dialog');
      await dialog.waitFor();
      for (let i = 0; i < 25; i++) {
        await page.keyboard.press('Tab');
        assert.ok(await dialog.evaluate((d) => d.contains(document.activeElement)), 'focus stays inside the dialog');
      }
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'detached' });
      assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), 'Preferences…', 'focus returns to the button that opened it');
    } finally {
      await app.close();
    }
  });
});

describe('recent, moved and missing documents', () => {
  it('lists recent documents, reports a moved one, finds it again, and Save never recreates a file that was moved', async () => {
    const dir = tmpUserData();
    const { app, page, bridge } = await openEditorApp({ userDataDir: dir, instance: 'a', startup: true });
    try {
      const a = writeDoc('recent-a.pdf', await makeFeatureDoc({ pages: 2 }));
      const b = writeDoc('recent-b.pdf', await makeFeatureDoc({ pages: 3 }));
      await openOnDisk(page, bridge, [a, b], 2);
      // Close both so the empty screen shows the list.
      for (const name of ['recent-b.pdf', 'recent-a.pdf']) await page.getByRole('button', { name: `Close ${name}` }).click();
      await page.getByRole('heading', { name: 'Recent documents' }).waitFor();
      const items = page.getByTestId('recent-item');
      assert.deepEqual(await items.locator('.pw-list-main').evaluateAll((els) => els.map((e) => e.firstChild?.textContent)), ['recent-b.pdf', 'recent-a.pdf']);
      assert.ok(!(await page.locator('.pw-empty-recent').innerText()).includes(path.dirname(a)), 'no folder is shown');

      // Move a file away: the list says so and offers Locate instead of Open.
      const moved = path.join(path.dirname(a), 'renamed-a.pdf');
      fs.renameSync(a, moved);
      await page.getByRole('button', { name: 'Recent…', exact: true }).click();
      const dialog = page.getByTestId('recent-dialog');
      await dialog.getByText(/moved, renamed or deleted/).waitFor();
      assert.equal(await dialog.getByRole('button', { name: 'Open recent-a.pdf' }).count(), 0);
      bridge.nextPick = moved;
      await dialog.getByRole('button', { name: 'Locate recent-a.pdf' }).click();
      await waitForThumbs(page, 2);
      assert.equal(await page.locator('.pw-tab').count(), 1);
      assert.match(await page.locator('.pw-tab').first().innerText(), /renamed-a\.pdf/);

      // Opening from the list works for a file that is still there.
      await page.getByRole('button', { name: 'Recent…', exact: true }).click();
      await page.getByTestId('recent-dialog').getByRole('button', { name: 'Open recent-b.pdf' }).click();
      await waitForThumbs(page, 3);
      assert.equal(await page.locator('.pw-tab').count(), 2);

      // A file that is moved while it is open: Save does not quietly make a second copy at the old place.
      await pickThumb(page, 1);
      await button(page, 'Rotate ⟳').click();
      await expectDirty(page, true);
      const bPath = b;
      fs.renameSync(bPath, `${bPath}.moved`);
      await button(page, 'Save').click();
      await page.getByTestId('conflict-dialog').waitFor();
      assert.equal(fs.existsSync(bPath), false, 'nothing was created where the file used to be');
      await expectDirty(page, true);
      // Save As keeps the work somewhere the reader chooses.
      const target = path.join(path.dirname(bPath), 'kept-b.pdf');
      bridge.nextSave = target;
      await page.getByTestId('conflict-dialog').getByRole('button', { name: 'Save As…' }).click();
      await expectDirty(page, false);
      assert.ok(fs.existsSync(target));
      assert.equal(fs.existsSync(bPath), false);

      // Removing an entry and clearing the list never touch files.
      await page.getByRole('button', { name: 'Recent…', exact: true }).click();
      const d2 = page.getByTestId('recent-dialog');
      await d2.getByRole('button', { name: /^Remove / }).first().click();
      await d2.getByRole('button', { name: 'Clear list' }).click();
      await d2.getByText('No recent documents yet.').waitFor();
      assert.ok(fs.existsSync(moved) && fs.existsSync(target));
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('opens PDFs that Windows hands over at the start and while running, shows an open one instead of a second tab, and names one it cannot read', async () => {
    const a = writeDoc('launch-a.pdf', await makeFeatureDoc({ pages: 2 }));
    const b = writeDoc('launch-b.pdf', await makeFeatureDoc({ pages: 3 }));
    const { app, page, bridge } = await openEditorApp({ userDataDir: tmpUserData(), instance: 'a' });
    const arrive = async (...files: string[]): Promise<void> => {
      bridge.launch.push(...files);
      await page.evaluate(() => void window.dispatchEvent(new Event('pw-launch-files')));
    };
    const selected = async (): Promise<string> => (await page.locator('.pw-tab [role="tab"][aria-selected="true"]').innerText()).trim();
    try {
      // Start with a file: it waits in the main process until the page has started.
      bridge.launch.push(a);
      await page.addInitScript(bridge.shim);
      await page.reload();
      await waitForTabCount2(page, 1);
      assert.equal(await selected(), 'launch-a.pdf');
      await arrive(b);
      await waitForTabCount2(page, 2);
      assert.equal(await selected(), 'launch-b.pdf');
      // The same file twice, quickly: its tab is shown and none is added.
      await arrive(a);
      await arrive(a);
      await until(page, async () => (await selected()) === 'launch-a.pdf', 'the open tab to be shown');
      await arrive(path.join(path.dirname(a), 'launch-gone.pdf'));
      await page.locator('.pw-notice').filter({ hasText: /launch-gone\.pdf/ }).waitFor();
      assert.equal(await page.locator('.pw-tab').count(), 2);
    } finally {
      await app.close();
    }
  });

  it('restores the open documents at the next start when asked to, follows what is open, skips ones that are gone, and does nothing otherwise', async () => {
    const dir = tmpUserData();
    const a = writeDoc('sess-a.pdf', await makeFeatureDoc({ pages: 2 }));
    const b = writeDoc('sess-b.pdf', await makeFeatureDoc({ pages: 3 }));
    const tabs = async (page: Page): Promise<string[]> => (await page.locator('.pw-tab [role="tab"]').allInnerTexts()).map((t) => t.trim()).sort();
    const first = await openEditorApp({ userDataDir: dir, instance: 'a', startup: true });
    try {
      await openOnDisk(first.page, first.bridge, [a, b], 2);
      await (await openPrefs(first.page)).getByLabel('Open the documents that were open last time').check();
      await until(first.page, async () => readPrefsFile(dir).restoreSession === true, 'the choice to be stored');
      await first.page.getByTestId('preferences-dialog').getByRole('button', { name: 'Close' }).click();
      // The list follows what is open: b is closed again before the window ends.
      await first.page.getByRole('button', { name: 'Close sess-b.pdf' }).click();
      await until(first.page, async () => JSON.stringify(await first.bridge.userData.recent.sessionPaths()) === JSON.stringify([a]), 'the session list to follow the open tabs');
    } finally {
      await first.app.close();
    }
    const second = await openEditorApp({ userDataDir: dir, instance: 'b', startup: true });
    try {
      await waitForTabCount2(second.page, 1);
      assert.deepEqual(await tabs(second.page), ['sess-a.pdf']);
      await openOnDisk(second.page, second.bridge, [b], 2);
      await until(second.page, async () => (await second.bridge.userData.recent.sessionPaths()).length === 2, 'both to be listed');
    } finally {
      await second.app.close();
    }
    fs.rmSync(b);
    const third = await openEditorApp({ userDataDir: dir, instance: 'c', startup: true });
    try {
      await waitForTabCount2(third.page, 1);
      assert.deepEqual(await tabs(third.page), ['sess-a.pdf']);
      await third.page.locator('.pw-notice').filter({ hasText: /sess-b\.pdf/ }).waitFor();
      // Turn it off: nothing is opened at the next start.
      await (await openPrefs(third.page)).getByLabel('Open the documents that were open last time').uncheck();
      await until(third.page, async () => readPrefsFile(dir).restoreSession === false, 'off to be stored');
    } finally {
      await third.app.close();
    }
    const fourth = await openEditorApp({ userDataDir: dir, instance: 'd', startup: true });
    try {
      await fourth.page.waitForTimeout(800);
      assert.equal(await fourth.page.locator('.pw-tab').count(), 0);
    } finally {
      await fourth.app.close();
    }
  });
});

async function waitForTabCount2(page: Page, n: number): Promise<void> {
  await until(page, async () => (await page.locator('.pw-tab').count()) === n, `${n} tab(s)`, 20_000);
}

describe('autosave and recovery after a window that ends without any cleanup', () => {
  it('keeps recovery copies away from the original, offers them after the end, recovers unsaved, and cleans up after saving', async () => {
    const dir = tmpUserData();
    const file = writeDoc('crash.pdf', await makeFeatureDoc({ pages: 3 }));
    const before = fs.readFileSync(file);
    const first = await openEditorApp({ userDataDir: dir, instance: 'run-1', startup: true });
    try {
      const { page, bridge } = first;
      await (await openPrefs(page)).getByLabel('Recovery copies').selectOption('5');
      await page.getByTestId('preferences-dialog').getByRole('button', { name: 'Close' }).click();
      await openOnDisk(page, bridge, [file], 1);
      await waitForThumbs(page, 3);
      await pickThumb(page, 1);
      await button(page, 'Rotate ⟳').click();
      await expectDirty(page, true);
      await page.getByTestId('recovery-status').getByText(/Recovery copy kept/).waitFor({ timeout: 20_000 });
      const folder = path.join(dir, 'recovery');
      assert.deepEqual(fs.readdirSync(folder).map((n) => n.replace(/^[0-9a-f]{32}/, 'ID').replace(/\.[0-9a-f]{12}\./, '.XX.')).sort(), ['ID.XX.pdf.rec', 'ID.json']);
      assert.deepEqual(fs.readFileSync(file), before, 'the original is untouched');
      // The copy never holds the folder of the original in anything the window can see.
      assert.ok(!JSON.stringify(await page.evaluate(() => (window as unknown as { paperwright: { recoveryList(): Promise<unknown[]> } }).paperwright.recoveryList())).includes(path.dirname(file)));
    } finally {
      // The window ends with unsaved work and nothing runs on the way out: no discard, no save.
      await first.app.close();
    }
    assert.equal(fs.readdirSync(path.join(dir, 'recovery')).length, 2, 'the copy survived the end of the window');

    const second = await openEditorApp({ userDataDir: dir, instance: 'run-2', startup: true });
    try {
      const { page } = second;
      const dialog = page.getByTestId('recovery-dialog');
      await dialog.waitFor();
      await dialog.getByText('crash.pdf').waitFor();
      await dialog.getByText(/original file is unchanged/).waitFor();
      await dialog.getByRole('button', { name: 'Recover crash.pdf' }).click();
      await waitForThumbs(page, 3);
      await dialog.waitFor({ state: 'detached' });
      await expectDirty(page, true);
      assert.deepEqual(fs.readFileSync(file), before, 'recovering does not write the original');
      // The old copy is replaced by a copy belonging to this run (never a moment without one).
      await until(page, async () => (await page.evaluate(() => (window as unknown as { paperwright: { recoveryList(): Promise<unknown[]> } }).paperwright.recoveryList())).length === 0, 'the earlier run\'s copy to be replaced');
      assert.equal(fs.readdirSync(path.join(dir, 'recovery')).filter((n) => n.endsWith('.json')).length, 1);
      // Saving writes the recovered work to the original, and the copy goes away.
      await button(page, 'Save').click();
      await expectDirty(page, false);
      await until(page, async () => fs.readdirSync(path.join(dir, 'recovery')).length === 0, 'the recovery copy to be removed after saving');
      const saved = await onDisk(file);
      const { PDFDocument } = await import('pdf-lib');
      assert.equal((await PDFDocument.load(saved)).getPage(0).getRotation().angle, 90, 'the rotation made before the end was recovered and saved');
      assert.deepEqual(second.app.problems, []);
    } finally {
      await second.app.close();
    }
  });

  it('offers Save As only when the original changed or is gone, and discarding removes the copy; clean documents get no copy', async () => {
    const dir = tmpUserData();
    const changed = writeDoc('changed.pdf', await makeFeatureDoc({ pages: 2 }));
    const gone = writeDoc('gone.pdf', await makeFeatureDoc({ pages: 2 }));
    const clean = writeDoc('clean.pdf', await makeFeatureDoc({ pages: 2 }));
    const first = await openEditorApp({ userDataDir: dir, instance: 'run-1', startup: true });
    try {
      const { page, bridge } = first;
      await (await openPrefs(page)).getByLabel('Recovery copies').selectOption('5');
      await page.getByTestId('preferences-dialog').getByRole('button', { name: 'Close' }).click();
      await openOnDisk(page, bridge, [changed, gone, clean], 3);
      for (const name of ['changed.pdf', 'gone.pdf']) {
        await page.getByRole('tab', { name }).click();
        await waitForThumbs(page);
        await pickThumb(page, 1);
        await button(page, 'Rotate ⟳').click();
        await expectDirty(page, true);
      }
      await until(page, async () => fs.existsSync(path.join(dir, 'recovery')) && fs.readdirSync(path.join(dir, 'recovery')).filter((n) => n.endsWith('.json')).length === 2, 'two recovery copies', 25_000);
    } finally {
      await first.app.close();
    }
    const original = fs.readFileSync(changed);
    fs.writeFileSync(changed, Buffer.concat([original, Buffer.from('\n% another program appended this\n')]));
    const afterChange = fs.readFileSync(changed);
    fs.rmSync(gone);

    const second = await openEditorApp({ userDataDir: dir, instance: 'run-2', startup: true });
    try {
      const { page, bridge } = second;
      const dialog = page.getByTestId('recovery-dialog');
      await dialog.waitFor();
      assert.equal(await dialog.getByTestId('recovery-item').count(), 2, 'the clean document has no copy');
      await dialog.getByText(/changed by another program/).waitFor();
      await dialog.getByText(/no longer there/).waitFor();
      // Discard the copy of the missing file first: its copy is deleted and the other stays listed.
      await dialog.getByRole('button', { name: 'Discard the copy of gone.pdf' }).click();
      await dialog.getByTestId('recovery-item').filter({ hasText: 'gone.pdf' }).waitFor({ state: 'detached' });
      await until(page, async () => fs.readdirSync(path.join(dir, 'recovery')).filter((n) => n.endsWith('.json')).length === 1, 'one copy to be gone');
      await dialog.getByRole('button', { name: 'Recover changed.pdf' }).click();
      await waitForThumbs(page);
      await dialog.waitFor({ state: 'detached' });
      await expectDirty(page, true);
      // "Save" on recovered work whose original changed asks where to save: it does not overwrite the other program's file.
      const target = path.join(path.dirname(changed), 'changed-recovered.pdf');
      bridge.nextSave = target;
      await button(page, 'Save').click();
      await expectDirty(page, false);
      assert.ok(fs.existsSync(target));
      assert.deepEqual(fs.readFileSync(changed), afterChange, 'the file changed by the other program is untouched');
      await until(page, async () => fs.readdirSync(path.join(dir, 'recovery')).length === 0, 'all copies to be gone');
      assert.deepEqual(second.app.problems, []);
    } finally {
      await second.app.close();
    }
    const third = await openEditorApp({ userDataDir: dir, instance: 'run-3', startup: true });
    try {
      await third.page.waitForTimeout(600);
      assert.equal(await third.page.getByTestId('recovery-dialog').count(), 0, 'nothing left to recover');
    } finally {
      await third.app.close();
    }
  });

  it('never writes a recovery copy of a document opened with a password, and says so', async () => {
    const { PDFDocument } = await import('pdf-lib');
    const { encryptDocument } = await import('../../src/engine/security/document');
    const dir = tmpUserData();
    const doc = await PDFDocument.load(await makeFeatureDoc({ pages: 2 }));
    await encryptDocument(doc, { userPassword: 'letmein', ownerPassword: 'boss', permissions: {} });
    const file = writeDoc('secret.pdf', await doc.save({ useObjectStreams: false, updateFieldAppearances: false }));
    const { app, page, bridge } = await openEditorApp({ userDataDir: dir, instance: 'run-1', startup: true });
    try {
      await (await openPrefs(page)).getByLabel('Recovery copies').selectOption('5');
      await page.getByTestId('preferences-dialog').getByRole('button', { name: 'Close' }).click();
      bridge.nextOpen = [file];
      await page.getByRole('button', { name: 'Open', exact: true }).click();
      const pw = page.getByTestId('password-dialog');
      await pw.waitFor();
      await pw.getByLabel('Password').fill('letmein');
      await pw.getByRole('button', { name: 'Open', exact: true }).click();
      await waitForThumbs(page, 2);
      await pickThumb(page, 1);
      await button(page, 'Rotate ⟳').click();
      await expectDirty(page, true);
      await page.getByTestId('recovery-status').getByText(/opened with a password, so no recovery copy is kept/).waitFor();
      await page.waitForTimeout(7_000);
      const folder = path.join(dir, 'recovery');
      assert.deepEqual(fs.existsSync(folder) ? fs.readdirSync(folder) : [], [], 'nothing was written');
      // And nothing readable anywhere in the app's own data holds the document or the password.
      const everything: string[] = [];
      const walk = (d: string): void => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : everything.push(fs.readFileSync(path.join(d, e.name), 'latin1'))));
      walk(dir);
      assert.ok(!everything.join('\n').includes('letmein'));
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});
