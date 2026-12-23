/**
 * A dialog keeps the keyboard when the focused control goes away (Dialog.tsx). Found on Windows with the Accessibility dialog used
 * by keyboard: after Set text (its row is removed) or Save settings, focus fell to the page itself, Escape no longer closed the
 * dialog and Tab walked the page behind it.
 */
import assert from 'node:assert/strict';
import { after, before, it } from 'node:test';
import { startHarness, type Harness } from './harness';
import { button, openEditorApp, openOnDisk, useHarness, writeDoc } from './editor-app';
import { taggedDoc } from '../support/accessibility-fixtures';
let h: Harness;
before(async () => { h = await startHarness(); useHarness(h); });
after(async () => { await h?.close(); });
it('after a fix removes the focused control, Tab stays in the dialog and Escape still closes it', async () => {
  const { app, page, bridge } = await openEditorApp();
  try {
    const f = await taggedDoc({ figureAlt: null, headingSkip: true, lang: null, field: null });
    await openOnDisk(page, bridge, [writeDoc('a.pdf', f.bytes)], 1);
    if ((await page.getByTestId('comment-bar').count()) === 0) await button(page, 'Comment').click();
    await button(page, 'Accessibility…').click();
    const dialog = page.getByTestId('accessibility-dialog');
    const issue = (code: string) => dialog.locator(`[data-testid="a11y-issue"][data-code="${code}"]`);
    await issue('figure-no-alt').waitFor();
    const inDialog = () => page.evaluate(() => !!document.activeElement?.closest('[data-testid="accessibility-dialog"]'));
    await issue('figure-no-alt').getByLabel('Alternative text').focus();
    await page.keyboard.type('x');
    await issue('figure-no-alt').getByRole('button', { name: 'Set text' }).focus();
    await page.keyboard.press('Enter');
    await issue('figure-no-alt').waitFor({ state: 'detached' });
    await page.keyboard.press('Tab');
    assert.equal(await inDialog(), true, 'Tab after Set text goes to a control of the dialog');
    await dialog.getByLabel('Document language').focus();
    await page.keyboard.type('de');
    await dialog.getByRole('button', { name: 'Save settings' }).focus();
    await page.keyboard.press('Enter');
    await issue('no-language').waitFor({ state: 'detached' });
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached', timeout: 5000 });
    assert.deepEqual(app.problems, []);
  } finally { await app.close(); }
});
