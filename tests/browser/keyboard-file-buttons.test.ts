/**
 * Keyboard access to the "Choose a file…" controls (file-button.ts) and the dialog focus loop (Dialog.tsx), in the real interface.
 * Found on Windows: the controls were hidden file inputs inside a plain label, so Tab skipped them, and the dialog's Tab loop
 * wrapped to the hidden input, so focus stayed on Close. Each control must be reached with Tab, open the file chooser on Enter
 * or Space, and Tab must go round every dialog's controls. (The real Windows dialog is checked in
 * tests/electron/keyboard-files-windows.electron.ts.)
 */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FileChooser, Page } from 'playwright';
import { toolbarControl } from '../support/toolbar';
import { startHarness, type Harness } from './harness';
import { button, openEditorApp, openOnDisk, useHarness, writeDoc } from './editor-app';
import { makeFeatureDoc } from '../support/edit-fixtures';
import { quarters } from '../support/png';

let h: Harness;
before(async () => {
  h = await startHarness();
  useHarness(h);
});
after(async () => {
  await h?.close();
});

async function tabTo(page: Page, text: RegExp, max = 60): Promise<void> {
  const seen: string[] = [];
  for (let i = 0; i < max; i++) {
    await page.keyboard.press('Tab');
    const now = await page.evaluate(() => (document.activeElement as HTMLElement | null)?.innerText?.trim() ?? '');
    seen.push(now);
    if (text.test(now)) return;
  }
  assert.fail(`Tab never reached ${text}; focus went through ${JSON.stringify([...new Set(seen)])}`);
}

/**
 * Presses `key` on the focused control and returns the file chooser it opened. Playwright intercepts choosers only while a
 * listener is attached, and turns that on asynchronously, so one listener stays attached for the whole test (with a fresh
 * listener per press the first press could reach the browser before interception was on, and no chooser was reported).
 */
const choosers: FileChooser[] = [];
async function chooserFrom(page: Page, key: string): Promise<FileChooser> {
  const before = choosers.length;
  await page.keyboard.press(key);
  const deadline = Date.now() + 5000;
  while (choosers.length === before && Date.now() < deadline) await page.waitForTimeout(50);
  assert.ok(choosers.length > before, `${key === ' ' ? 'Space' : key} opened no file chooser`);
  return choosers[choosers.length - 1] as FileChooser;
}

describe('file choosers by keyboard', () => {
  it('Tab reaches the profile, picture and comments choosers, Enter or Space opens them, and the chosen file is used', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('kbd.pdf', await makeFeatureDoc({ pages: 1 }));
      await openOnDisk(page, bridge, [file], 1);
      page.on('filechooser', (c) => choosers.push(c));
      await page.waitForTimeout(500);

      await button(page, 'Add picture…').click();
      const picture = page.getByTestId('add-picture-dialog');
      await picture.waitFor();
      // its marked button is disabled until a picture is chosen: focus must still start inside the dialog, on the chooser
      assert.match(await page.evaluate(() => (document.activeElement?.closest('[data-testid="add-picture-dialog"]') ? (document.activeElement as HTMLElement).innerText : 'outside: ' + document.activeElement?.tagName)), /Choose a PNG or JPEG picture/);
      const chosen = await chooserFrom(page, 'Enter');
      await chosen.setFiles({ name: 'p.png', mimeType: 'image/png', buffer: Buffer.from(quarters(8)) });
      await picture.getByText(/Picture: p\.png/).waitFor();
      const order: string[] = [];
      const lost: string[] = [];
      for (let i = 0; i < 40; i++) {
        await page.keyboard.press('Tab');
        const now = await page.evaluate(() => {
          const el = document.activeElement as HTMLElement | null;
          const inside = !!el?.closest('[data-testid="add-picture-dialog"]') && (el?.getClientRects().length ?? 0) > 0;
          return { text: el?.innerText?.trim() ?? '', inside, tag: el?.tagName ?? '' };
        });
        order.push(now.text);
        if (!now.inside) lost.push(now.tag);
      }
      assert.ok(order.filter((t) => /^Picture: p\.png/.test(t)).length >= 2, `Tab goes round the dialog: ${JSON.stringify([...new Set(order)])}`);
      assert.deepEqual(lost, [], 'focus stays on visible controls inside the dialog');
      await page.keyboard.press('Escape');
      await picture.waitFor({ state: 'detached' });

      if ((await page.getByTestId('comment-bar').count()) === 0) await button(page, 'Comment').click();
      await button(page, 'Colour to CMYK…').click();
      await tabTo(page, /Choose a CMYK ICC profile/);
      await (await chooserFrom(page, ' ')).setFiles([]);
      await page.keyboard.press('Escape');

      await button(page, 'Preflight…').click();
      await page.getByTestId('pf-intent').waitFor();
      await tabTo(page, /Output intent \(printing condition\)/);
      await page.keyboard.press('Enter');
      await tabTo(page, /Choose an ICC profile/, 10);
      await chooserFrom(page, 'Enter');
      await page.keyboard.press('Escape');

      await toolbarControl(page, page.locator('button[title="Show the list of comments"]')).click();
      await tabTo(page, /Import comments/);
      await chooserFrom(page, 'Enter');
      assert.equal(await page.getByRole('button', { name: /Import comments/ }).count(), 1, 'it is announced as a button');
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});
