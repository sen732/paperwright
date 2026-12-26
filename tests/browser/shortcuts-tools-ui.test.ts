/** Changing keyboard shortcuts, and the Tools panel, in the running interface; both are remembered. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { assertValidPdf } from '../support/edit-assertions';
import { makeFeatureDoc } from '../support/edit-fixtures';
import { button, expectDirty, isDirty, onDisk, openEditorApp, openOnDisk, pickThumb, useHarness, writeDoc } from './editor-app';
import { startHarness, waitForPageRendered, type Harness } from './harness';

let h: Harness;
before(async () => {
  h = await startHarness();
  useHarness(h);
});
after(async () => {
  await h?.close();
});

describe('keyboard shortcuts and the Tools panel', () => {
  it('gives a tool its own shortcut, takes one from another command, explains refusals, and remembers', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-keys-'));
    const file = writeDoc('keys.pdf', await makeFeatureDoc({ pages: 2 }));
    const first = await openEditorApp({ userDataDir: dir, startup: true });
    try {
      const { page, bridge } = first;
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await page.keyboard.press('F1');
      const d = page.getByTestId('shortcuts-dialog');
      await d.waitFor();
      await d.getByLabel('Find a command').fill('rotate');
      const row = d.locator('[data-command="rotate-cw"]');
      await row.getByRole('button', { name: /^Change/ }).click();
      await page.keyboard.press('q');
      await d.getByText(/so that typing text stays possible/).waitFor();
      await page.keyboard.press('Control+c');
      await d.getByText(/needed for editing text/).waitFor();
      await page.keyboard.press('Control+Shift+R');
      await d.getByText('Ctrl+Shift+R now runs Rotate ⟳.').waitFor();
      assert.equal(await row.locator('kbd').innerText(), 'Ctrl+Shift+R');
      // Escape while waiting for keys ends that only, not the dialog
      await row.getByRole('button', { name: /^Change/ }).click();
      await page.keyboard.press('Escape');
      assert.equal(await d.count(), 1);
      await d.getByLabel('Find a command').fill('ctrl+s');
      await d.getByLabel('Find a command').fill('delete');
      await d.locator('[data-command="delete"]').getByRole('button', { name: /^Change/ }).click();
      await page.keyboard.press('Control+w');
      await d.getByText('Ctrl+W now runs Delete. Close document no longer has a shortcut.').waitFor();
      await d.getByRole('button', { name: 'Close', exact: true }).click();
      await pickThumb(page, 1);
      await page.keyboard.press('Control+Shift+R');
      await expectDirty(page, true);
      await page.keyboard.press('Control+s');
      await expectDirty(page, false);
      assert.deepEqual((await assertValidPdf(await onDisk(file), 2)).rotations, [90, 0]);
      assert.match((await button(page, 'Rotate ⟳').getAttribute('title')) ?? '', /\(Ctrl\+Shift\+R\)$/);
      assert.deepEqual(first.app.problems, []);
    } finally {
      await first.app.close();
    }
    const second = await openEditorApp({ userDataDir: dir, startup: true, instance: 'second' });
    try {
      const { page, bridge } = second;
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await pickThumb(page, 1);
      await page.keyboard.press('Control+w');
      await page.waitForFunction(() => document.querySelectorAll('.pw-thumb-host:not([hidden]) .pw-thumb').length === 1);
      await button(page, 'Undo').click();
      await expectDirty(page, false);
      await page.keyboard.press('F1');
      const d = page.getByTestId('shortcuts-dialog');
      await d.getByRole('button', { name: 'Reset all' }).click();
      await d.getByRole('button', { name: 'Close', exact: true }).click();
      await pickThumb(page, 1);
      await page.keyboard.press('Control+Shift+R');
      await page.waitForTimeout(300);
      assert.equal(await isDirty(page), false, 'the shortcut is gone');
      await page.keyboard.press('Control+w');
      await page.waitForFunction(() => document.querySelectorAll('.pw-tab').length === 0);
      assert.deepEqual(second.app.problems, []);
    } finally {
      await second.app.close();
    }
  });

  it('the Tools panel lists every tool, finds one by its name, runs it, and comes back at the next start', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-tools-'));
    const file = writeDoc('tools.pdf', await makeFeatureDoc({ pages: 3 }));
    const first = await openEditorApp({ userDataDir: dir, startup: true });
    try {
      const { page, bridge } = first;
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await page.getByRole('button', { name: 'Tools', exact: true }).click();
      const panel = page.getByTestId('tools-panel');
      await panel.waitFor();
      await panel.getByLabel('Find a tool').fill('crop');
      await panel.getByRole('button', { name: 'Crop…' }).click();
      await page.getByRole('dialog', { name: /crop/i }).waitFor();
      await page.keyboard.press('Escape');
      // a tool of the hidden second toolbar
      await panel.getByLabel('Find a tool').fill('highlight');
      const highlight = panel.getByRole('button', { name: 'Highlight' });
      await highlight.click();
      await page.getByTestId('comment-bar').waitFor();
      assert.equal(await highlight.getAttribute('aria-pressed'), 'true');
      await panel.getByLabel('Find a tool').fill('');
      const groups = await panel.locator('summary').allInnerTexts();
      assert.ok(groups.includes('Pages') && groups.includes('Redaction') && groups.length >= 10, groups.join(', '));
      await panel.getByText('Pages', { exact: true }).click();
      await panel.getByRole('button', { name: 'Duplicate' }).click();
      await expectDirty(page, true);
      const width = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.equal(width, 0, 'the window does not scroll sideways');
      assert.deepEqual(first.app.problems, []);
    } finally {
      await first.app.close();
    }
    const second = await openEditorApp({ userDataDir: dir, startup: true, instance: 'second' });
    try {
      await second.page.getByTestId('tools-panel').waitFor();
      await second.page.getByRole('button', { name: 'Close the tools panel' }).click();
      await second.page.getByTestId('tools-panel').waitFor({ state: 'detached' });
    } finally {
      await second.app.close();
    }
  });
});
