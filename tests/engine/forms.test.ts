/** Interactive forms: listing fields, filling them, drawing them in other readers and flattening. */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { applyOperation } from '../../src/engine/edit/operations';
import { listFormFields } from '../../src/engine/edit/forms';
import { assertValidPdf } from '../support/edit-assertions';
import { countPixels, isInk, renderPage } from '../support/render';

async function formPdf(rotate = 0): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  if (rotate) page.setRotation({ type: 'degrees' as never, angle: rotate } as never);
  const form = doc.getForm();
  const text = form.createTextField('name');
  text.addToPage(page, { x: 72, y: 700, width: 200, height: 24 });
  const multi = form.createTextField('notes');
  multi.enableMultiline();
  multi.addToPage(page, { x: 72, y: 600, width: 250, height: 80 });
  const limited = form.createTextField('code');
  limited.setMaxLength(4);
  limited.addToPage(page, { x: 72, y: 560, width: 80, height: 24 });
  const check = form.createCheckBox('agree');
  check.addToPage(page, { x: 72, y: 520, width: 18, height: 18 });
  const radio = form.createRadioGroup('size');
  radio.addOptionToPage('small', page, { x: 72, y: 480, width: 16, height: 16 });
  radio.addOptionToPage('large', page, { x: 120, y: 480, width: 16, height: 16 });
  const drop = form.createDropdown('country');
  drop.addOptions(['France', 'Japan', 'Peru']);
  drop.addToPage(page, { x: 72, y: 430, width: 150, height: 24 });
  const list = form.createOptionList('tags');
  list.addOptions(['red', 'green', 'blue']);
  list.enableMultiselect();
  list.addToPage(page, { x: 300, y: 430, width: 100, height: 60 });
  const locked = form.createTextField('id');
  locked.setText('LOCKED');
  locked.enableReadOnly();
  locked.addToPage(page, { x: 72, y: 380, width: 100, height: 24 });
  return doc.save();
}
const find = (list: ReturnType<typeof listFormFields>, name: string) => list.find((f) => f.name === name)!;

describe('forms', () => {
  it('lists every field with type, options, flags and where it is on the displayed page', async () => {
    const fields = listFormFields(await PDFDocument.load(await formPdf()));
    assert.deepEqual(fields.map((f) => f.type), ['text', 'text', 'text', 'checkbox', 'radio', 'dropdown', 'list', 'text']);
    assert.equal(find(fields, 'notes').multiline, true);
    assert.equal(find(fields, 'code').maxLength, 4);
    assert.equal(find(fields, 'id').readOnly, true);
    assert.equal(find(fields, 'id').value, 'LOCKED');
    assert.deepEqual(find(fields, 'country').options, ['France', 'Japan', 'Peru']);
    assert.deepEqual(find(fields, 'size').options.sort(), ['large', 'small']);
    assert.equal(find(fields, 'size').widgets.length, 2);
    const w = find(fields, 'name').widgets[0]!;
    // pdf-lib grows the widget by half its border width on every side.
    assert.equal(w.page, 0);
    for (const [got, want] of [[w.rect.x, 72], [w.rect.y, 792 - 700 - 24], [w.rect.width, 200], [w.rect.height, 24]] as const) assert.ok(Math.abs(got - want) <= 1.01, `${got} vs ${want}`);
  });

  it('fills every kind of field and the values read back', async () => {
    const out = await applyOperation(await formPdf(), { kind: 'fill-form', values: { name: 'Ada Lovelace', notes: 'line one\nline two', agree: true, size: 'large', country: 'Japan', tags: ['red', 'blue'] } });
    await assertValidPdf(out.bytes, 1, 'filled');
    const fields = listFormFields(await PDFDocument.load(out.bytes));
    assert.equal(find(fields, 'name').value, 'Ada Lovelace');
    assert.equal(find(fields, 'notes').value, 'line one\nline two');
    assert.equal(find(fields, 'agree').value, true);
    assert.equal(find(fields, 'size').value, 'large');
    assert.equal(find(fields, 'country').value, 'Japan');
    assert.deepEqual(find(fields, 'tags').value, ['red', 'blue']);
    assert.match(out.warnings.map((x) => x.message).join(' '), /Filled in 6 fields/);
  });

  it('draws the filled values so another reader shows them (ink appears in the field)', async () => {
    const blank = await formPdf();
    const out = await applyOperation(blank, { kind: 'fill-form', values: { name: 'Ada Lovelace', agree: true } });
    const listed = listFormFields(await PDFDocument.load(out.bytes));
    const field = (name: string) => find(listed, name).widgets[0]!.rect;
    const before = renderPage(blank);
    const after = renderPage(out.bytes);
    const r = field('name');
    const box = { x0: r.x, y0: r.y, x1: r.x + r.width, y1: r.y + r.height };
    assert.ok(countPixels(after, box, isInk) > countPixels(before, box, isInk) + 40, 'text drawn in the name field');
    const c = field('agree');
    const cb = { x0: c.x, y0: c.y, x1: c.x + c.width, y1: c.y + c.height };
    assert.ok(countPixels(after, cb, isInk) > countPixels(before, cb, isInk) + 10, 'check mark drawn');
  });

  it('refuses read-only fields, unknown names, over-long text and wrong value types, and says why', async () => {
    const bytes = await formPdf();
    await assert.rejects(applyOperation(bytes, { kind: 'fill-form', values: { id: 'x' } }), /read-only/);
    await assert.rejects(applyOperation(bytes, { kind: 'fill-form', values: { nothing: 'x' } }), /not a field/);
    await assert.rejects(applyOperation(bytes, { kind: 'fill-form', values: { code: '12345' } }), /limited to 4/);
    await assert.rejects(applyOperation(bytes, { kind: 'fill-form', values: { agree: 'yes' as never } }), /checked or unchecked/);
    await assert.rejects(applyOperation(bytes, { kind: 'fill-form', values: { country: 'Mars' } }));
    // One good value with one bad one: the good one is kept and the bad one reported.
    const partly = await applyOperation(bytes, { kind: 'fill-form', values: { name: 'Kept', id: 'x' } });
    assert.match(partly.warnings.map((x) => x.message).join(' '), /"id" is read-only/);
    assert.equal(find(listFormFields(await PDFDocument.load(partly.bytes)), 'name').value, 'Kept');
  });

  it('clears values and works on a rotated page', async () => {
    const filled = await applyOperation(await formPdf(90), { kind: 'fill-form', values: { name: 'Temp', size: 'small' } });
    const cleared = await applyOperation(filled.bytes, { kind: 'fill-form', values: { name: '', size: '' } });
    const fields = listFormFields(await PDFDocument.load(cleared.bytes));
    assert.equal(find(fields, 'name').value, '');
    assert.equal(find(fields, 'size').value, '');
    const w = find(fields, 'name').widgets[0]!.rect;
    // Rotated by 90: the displayed page is 792 wide and 612 tall.
    assert.ok(w.x >= 0 && w.x + w.width <= 792 && w.y >= 0 && w.y + w.height <= 612, JSON.stringify(w));
  });

  it('flattening draws the fields into the page and removes the form', async () => {
    const filled = await applyOperation(await formPdf(), { kind: 'fill-form', values: { name: 'Ada Lovelace', agree: true } });
    const flat = await applyOperation(filled.bytes, { kind: 'flatten-form' });
    await assertValidPdf(flat.bytes, 1, 'flattened');
    const doc = await PDFDocument.load(flat.bytes);
    assert.deepEqual(listFormFields(doc), []);
    assert.equal(doc.getForm().getFields().length, 0);
    const reference = renderPage(filled.bytes);
    const flatImg = renderPage(flat.bytes);
    const box = { x0: 72, y0: 792 - 724, x1: 272, y1: 792 - 700 };
    assert.ok(Math.abs(countPixels(flatImg, box, isInk) - countPixels(reference, box, isInk)) < 30, 'looks the same as before flattening');
    await assert.rejects(applyOperation(flat.bytes, { kind: 'flatten-form' }), /no form fields/);
  });
});
