/** Creating fields, changing their properties and moving form data in the application. */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import type { Page } from 'playwright';
import { listFormFields } from '../../src/engine/edit/forms';
import { toolbarControl } from '../support/toolbar';
import { assertValidPdf } from '../support/edit-assertions';
import { buildPdf, helvetica } from '../support/text-edit-fixtures';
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
const pageBox = (page: Page) => page.locator('.pw-page-host:not([hidden]) .pw-page[data-page="1"]');
async function bar(page: Page): Promise<void> {
  if ((await page.getByTestId('comment-bar').count()) === 0) await button(page, 'Comment').click();
}
async function dragBox(page: Page, x: number, y: number, w: number, h2: number): Promise<void> {
  const r = (await pageBox(page).boundingBox())!;
  const s = r.width / 612;
  await page.mouse.move(r.x + x * s, r.y + y * s);
  await page.mouse.down();
  await page.mouse.move(r.x + (x + w / 2) * s, r.y + (y + h2 / 2) * s, { steps: 4 });
  await page.mouse.move(r.x + (x + w) * s, r.y + (y + h2) * s, { steps: 4 });
  await page.mouse.up();
}

describe('form creation in the application', () => {
  it('drag a box, name a field, change its properties, export and import its data; the saved file is valid', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('form-create.pdf', await buildPdf([{ content: 'BT /F1 12 Tf 72 740 Td (Application form) Tj ET', fonts: [helvetica()] }]));
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await bar(page);
      await toolbarControl(page, page.getByLabel('Add field')).selectOption('text');
      await page.waitForSelector('.pw-page-host:not([hidden]) .pw-annotlayer');
      await dragBox(page, 100, 120, 180, 24);
      const dialog = page.getByTestId('new-field-dialog');
      await dialog.waitFor();
      await dialog.getByLabel('Field name').fill('city');
      await dialog.getByLabel('Length limit').fill('20');
      await dialog.getByLabel('Required').check();
      await button(page, 'Add field').click();
      await expectDirty(page, true);
      await page.waitForSelector('.pw-formfield[data-field="city"]');

      await toolbarControl(page, page.getByLabel('Add field')).selectOption('dropdown');
      await page.waitForSelector('.pw-page-host:not([hidden]) .pw-annotlayer');
      await dragBox(page, 100, 180, 160, 24);
      await dialog.waitFor();
      await dialog.getByLabel('Field name').fill('size');
      await dialog.getByLabel('Choices').fill('small\nlarge');
      await button(page, 'Add field').click();
      await page.waitForSelector('.pw-formfield[data-field="size"]');

      await page.locator('.pw-formfield[data-field="city"]').fill('Lima');
      await page.locator('.pw-formfield[data-field="city"]').press('Enter');
      await page.waitForTimeout(300);

      // Properties: rename the dropdown and change its choices.
      await button(page, 'Fields…').click();
      const fields = page.getByTestId('fields-dialog');
      await fields.waitFor();
      await fields.getByLabel('Field', { exact: true }).selectOption('size');
      await fields.getByLabel('Name', { exact: true }).fill('shirt');
      await fields.getByLabel('Choices').fill('small\nmedium\nlarge');
      await button(page, 'Apply changes').click();
      await page.waitForSelector('.pw-formfield[data-field="shirt"]', { timeout: 5000 });

      // Data: export shows the values; import changes them.
      await button(page, 'Form data…').click();
      const data = page.getByTestId('form-data-dialog');
      await data.waitFor();
      await page.waitForFunction(() => /Lima/.test((document.querySelector('textarea[aria-label="Form data"]') as HTMLTextAreaElement | null)?.value ?? ''));
      await data.getByRole('textbox', { name: 'Form data' }).fill('{"fields":{"city":"Cusco","shirt":"medium"}}');
      await button(page, 'Fill the form from this text').click();
      await page.waitForTimeout(500);

      await button(page, 'Save').click();
      await expectDirty(page, false);
      const saved = await onDisk(file);
      await assertValidPdf(saved, 1, 'form created in the app');
      const fieldsOut = listFormFields(await PDFDocument.load(saved));
      const get = (n: string) => fieldsOut.find((f) => f.name === n);
      assert.equal(get('city')?.value, 'Cusco');
      assert.equal(get('city')?.required, true);
      assert.equal(get('city')?.maxLength, 20);
      assert.deepEqual(get('shirt')?.options, ['small', 'medium', 'large']);
      assert.equal(get('shirt')?.value, 'medium');
      assert.equal(get('size'), undefined);
      const w = get('city')!.widgets[0]!.rect;
      assert.ok(Math.abs(w.x - 100) < 2 && Math.abs(w.y - 120) < 2 && Math.abs(w.width - 180) < 3, JSON.stringify(w));
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});
