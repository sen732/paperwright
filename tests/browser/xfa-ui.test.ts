/** XFA forms, in the application: opening one that exists only as XFA says so; filling in one with ordinary fields works and saves. */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { listFormFields } from '../../src/engine/edit/forms';
import { XFA_MARK, xfaForm } from '../support/xfa-fixtures';
import { button, expectDirty, onDisk, openEditorApp, openOnDisk, useHarness, writeDoc } from './editor-app';
import { startHarness, waitForPageRendered, type Harness } from './harness';

let h: Harness;
before(async () => {
  h = await startHarness();
  useHarness(h);
});
after(async () => h?.close());

describe('XFA forms, in the application', () => {
  it('names a form it cannot show, and fills in one that has ordinary fields', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      await openOnDisk(page, bridge, [writeDoc('only.pdf', await xfaForm('only'))], 1);
      await page.getByText(/only\.pdf: This form exists only as an XFA form/).waitFor();
      await page.getByRole('button', { name: 'Dismiss message' }).click();

      const file = writeDoc('copy.pdf', await xfaForm('copy'));
      await openOnDisk(page, bridge, [file], 2);
      await waitForPageRendered(page, 1);
      if ((await page.getByTestId('comment-bar').count()) === 0) await button(page, 'Comment').click();
      await button(page, 'Fill form').click();
      await page.locator('.pw-formfield[data-field="name"]').fill('Ada');
      await page.keyboard.press('Tab');
      await expectDirty(page, true);
      await page.getByText(/also carried an XFA copy of itself/).waitFor();
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const saved = await onDisk(file);
      assert.equal(listFormFields(await PDFDocument.load(saved)).find((f) => f.name === 'name')?.value, 'Ada');
      assert.equal(Buffer.from(saved).includes(XFA_MARK), false);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});
