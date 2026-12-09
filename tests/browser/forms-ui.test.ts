/** Filling in forms in the application: type into fields, tick boxes, pick options, tab between fields; save; the values are in the file. */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import type { Page } from 'playwright';
import { listFormFields } from '../../src/engine/edit/forms';
import { assertValidPdf } from '../support/edit-assertions';
import { button, expectDirty, onDisk, openEditorApp, openOnDisk, useHarness, writeDoc } from './editor-app';
import { startHarness, waitForPageRendered, type Harness } from './harness';

let h: Harness;
before(async () => {
  h = await startHarness();
  useHarness(h);
});
after(async () => {
  await h?.close();
});

async function formPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const form = doc.getForm();
  form.createTextField('first').addToPage(page, { x: 72, y: 700, width: 200, height: 24 });
  form.createTextField('last').addToPage(page, { x: 72, y: 660, width: 200, height: 24 });
  form.createCheckBox('agree').addToPage(page, { x: 72, y: 620, width: 18, height: 18 });
  const radio = form.createRadioGroup('size');
  radio.addOptionToPage('small', page, { x: 72, y: 580, width: 16, height: 16 });
  radio.addOptionToPage('large', page, { x: 120, y: 580, width: 16, height: 16 });
  const drop = form.createDropdown('country');
  drop.addOptions(['France', 'Japan', 'Peru']);
  drop.addToPage(page, { x: 72, y: 530, width: 150, height: 24 });
  const locked = form.createTextField('id');
  locked.setText('LOCKED');
  locked.enableReadOnly();
  locked.addToPage(page, { x: 72, y: 490, width: 100, height: 24 });
  return doc.save();
}
async function openForm(page: Page): Promise<void> {
  if ((await page.getByTestId('comment-bar').count()) === 0) await button(page, 'Comment').click();
  await button(page, 'Fill form').click();
  await page.waitForSelector('.pw-formfield');
}

describe('filling in forms', () => {
  it('typed, ticked and chosen values are saved; Tab goes on to the next field; read-only fields cannot be changed', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('form-ui.pdf', await formPdf());
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await openForm(page);
      assert.equal(await page.locator('.pw-formfield').count(), 7);
      assert.equal(await page.locator('.pw-formfield[data-field="id"]').isDisabled(), true);

      const first = page.locator('.pw-formfield[data-field="first"]');
      await first.click();
      await page.keyboard.type('Ada');
      await page.keyboard.press('Tab');
      await expectDirty(page, true);
      // The next field is focused and typing goes there.
      await page.waitForFunction(() => (document.activeElement as HTMLElement | null)?.dataset?.field === 'last');
      await page.keyboard.type('Lovelace');
      await page.locator('.pw-formfield[data-field="agree"]').check();
      await page.locator('.pw-formfield[data-field="size"]').nth(1).check();
      await page.locator('.pw-formfield[data-field="country"]').selectOption('Japan');
      await page.waitForTimeout(400);

      await button(page, 'Save').click();
      await expectDirty(page, false);
      const saved = await onDisk(file);
      await assertValidPdf(saved, 1, 'filled in the app');
      const fields = listFormFields(await PDFDocument.load(saved));
      const v = (n: string) => fields.find((f) => f.name === n)!.value;
      assert.equal(v('first'), 'Ada');
      assert.equal(v('last'), 'Lovelace');
      assert.equal(v('agree'), true);
      assert.equal(v('size'), 'large');
      assert.equal(v('country'), 'Japan');
      assert.equal(v('id'), 'LOCKED');
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });

  it('Flatten form removes the fields from the page and the file', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('form-flat.pdf', await formPdf());
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await openForm(page);
      await page.locator('.pw-formfield[data-field="first"]').fill('Grace');
      await page.locator('.pw-formfield[data-field="first"]').press('Enter');
      await expectDirty(page, true);
      await page.waitForTimeout(300);
      await button(page, 'Flatten form').click();
      await page.waitForFunction(() => document.querySelectorAll('.pw-formfield').length === 0);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const saved = await onDisk(file);
      await assertValidPdf(saved, 1, 'flattened in the app');
      assert.deepEqual(listFormFields(await PDFDocument.load(saved)), []);
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});
