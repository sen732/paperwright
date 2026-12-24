/** Signature fields, formats and calculations in the application. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import type { Page } from 'playwright';
import { listFormFields, type NewField } from '../../src/engine/edit/forms';
import { applyOperation } from '../../src/engine/edit/operations';
import { toolbarControl } from '../support/toolbar';
import { assertValidPdf } from '../support/edit-assertions';
import { makePki, type Pki } from '../support/signing-fixtures';
import { buildPdf, helvetica } from '../support/text-edit-fixtures';
import { button, expectDirty, onDisk, openEditorApp, openOnDisk, useHarness, writeDoc } from './editor-app';
import { startHarness, waitForPageRendered, waitForTabCount, type Harness } from './harness';

let h: Harness;
let pki: Pki;
before(async () => {
  h = await startHarness();
  useHarness(h);
  pki = makePki();
});
after(async () => {
  await h?.close();
  pki?.cleanup();
});

const pageBox = (page: Page) => page.locator('.pw-page-host:not([hidden]) .pw-page[data-page="1"]');
async function dragBox(page: Page, x: number, y: number, w: number, h2: number): Promise<void> {
  const r = (await pageBox(page).boundingBox())!;
  const s = r.width / 612;
  await page.mouse.move(r.x + x * s, r.y + y * s);
  await page.mouse.down();
  await page.mouse.move(r.x + (x + w / 2) * s, r.y + (y + h2 / 2) * s, { steps: 4 });
  await page.mouse.move(r.x + (x + w) * s, r.y + (y + h2) * s, { steps: 4 });
  await page.mouse.up();
}
const rect = (x: number, y: number, width = 140, height = 22) => ({ x, y, width, height });
async function form(): Promise<Uint8Array> {
  let b = await buildPdf([{ content: 'BT /F1 12 Tf 72 740 Td (Order) Tj ET', fonts: [helvetica()] }]);
  const add = async (field: NewField): Promise<void> => {
    b = (await applyOperation(b, { kind: 'add-form-field', page: 0, field })).bytes;
  };
  await add({ type: 'text', name: 'a', rect: rect(72, 80) });
  await add({ type: 'text', name: 'b', rect: rect(72, 120) });
  await add({ type: 'text', name: 'total', rect: rect(72, 160) });
  return b;
}
const pdfsig = (bytes: Uint8Array): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-flui-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.pdf'), bytes);
    const r = spawnSync('pdfsig', [path.join(dir, 'a.pdf')], { encoding: 'utf8' });
    return `${r.stdout}${r.stderr}`;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

describe('formats and calculations in the application', () => {
  it('set a calculation and a format in Fields…, fill the sources, and the saved total is the formatted sum', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('calc.pdf', await form());
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await button(page, 'Comment').click();
      await button(page, 'Fields…').click();
      const fields = page.getByTestId('fields-dialog');
      await fields.waitFor();
      await fields.getByLabel('Field', { exact: true }).selectOption('total');
      await fields.getByLabel('Format', { exact: true }).selectOption('number');
      await fields.getByLabel('Currency symbol').fill('$');
      await fields.getByLabel('Calculation', { exact: true }).selectOption('sum');
      await fields.getByLabel('Calculation fields').selectOption(['a', 'b']);
      await fields.getByLabel('Smallest value').fill('5');
      await fields.getByLabel('Largest value').fill('1');
      await fields.getByText('smallest value is larger than the largest').waitFor();
      assert.equal(await button(page, 'Apply changes').isDisabled(), true);
      await fields.getByLabel('Largest value').fill('');
      await fields.getByLabel('Smallest value').fill('');
      await button(page, 'Apply changes').click();
      await expectDirty(page, true);

      await button(page, 'Fill form').click();
      await page.waitForSelector('.pw-formfield[data-field="a"]');
      await page.locator('.pw-formfield[data-field="a"]').fill('1200');
      await page.locator('.pw-formfield[data-field="a"]').press('Tab');
      await page.waitForTimeout(300);
      await page.locator('.pw-formfield[data-field="b"]').fill('34.5');
      await page.locator('.pw-formfield[data-field="b"]').press('Tab');
      await page.waitForTimeout(500);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const saved = await onDisk(file);
      await assertValidPdf(saved, 1, 'calculated form');
      const out = listFormFields(await PDFDocument.load(saved));
      assert.equal(out.find((f) => f.name === 'total')?.value, '1234.5');
      assert.deepEqual(out.find((f) => f.name === 'total')?.logic.calculation, { op: 'sum', fields: ['a', 'b'] });
      assert.equal(out.find((f) => f.name === 'total')?.logic.format.kind, 'number');
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});

describe('signature fields in the application', () => {
  it('add a signature field, save, then sign into that field; the copy is valid and the field is the one that was added', async () => {
    const { app, page, bridge } = await openEditorApp();
    try {
      const file = writeDoc('sigfield.pdf', await buildPdf([{ content: 'BT /F1 12 Tf 72 740 Td (Contract) Tj ET', fonts: [helvetica()] }]));
      await openOnDisk(page, bridge, [file], 1);
      await waitForPageRendered(page, 1);
      await button(page, 'Comment').click();
      await toolbarControl(page, page.getByLabel('Add field')).selectOption('signature');
      await page.waitForSelector('.pw-page-host:not([hidden]) .pw-annotlayer');
      await dragBox(page, 100, 150, 220, 60);
      const dialog = page.getByTestId('new-field-dialog');
      await dialog.waitFor();
      await dialog.getByLabel('Field name').fill('client_signature');
      await button(page, 'Add field').click();
      await expectDirty(page, true);
      await button(page, 'Save').click();
      await expectDirty(page, false);
      const saved = await onDisk(file);
      assert.equal(listFormFields(await PDFDocument.load(saved)).find((f) => f.name === 'client_signature')?.type, 'signature');

      await button(page, 'Sign invisibly…').click();
      const sign = page.getByTestId('sign-dialog');
      await sign.getByLabel('Signature field').selectOption('client_signature');
      await sign.getByLabel('Certificate file').setInputFiles({ name: 'alice.p12', mimeType: 'application/x-pkcs12', buffer: Buffer.from(pki.alice.p12) });
      await sign.getByLabel('Certificate password').fill(pki.alice.p12Password);
      const out = path.join(h.tmpDir, 'sigfield-signed.pdf');
      bridge.nextSave = out;
      await sign.getByRole('button', { name: 'Sign and save a copy…' }).click();
      await waitForTabCount(page, 2);
      const signed = await onDisk(out);
      const report = pdfsig(signed);
      assert.match(report, /Signature Field Name: client_signature/);
      assert.match(report, /Signature is Valid/);
      assert.equal((report.match(/Signature #/g) ?? []).length, 1, 'no second field was added');
      assert.deepEqual(app.problems, []);
    } finally {
      await app.close();
    }
  });
});
