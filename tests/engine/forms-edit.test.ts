/** Creating, changing and removing form fields, tab order, and form data in and out (JSON, XFDF, FDF). */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { listFormFields } from '../../src/engine/edit/forms';
import { exportFormData, parseFormData } from '../../src/engine/edit/forms-data';
import { applyOperation } from '../../src/engine/edit/operations';
import type { NewField } from '../../src/engine/edit/forms';
import { assertValidPdf } from '../support/edit-assertions';
import { countPixels, isInk, renderPage } from '../support/render';
import { buildPdf, helvetica } from '../support/text-edit-fixtures';

const blank = () => buildPdf([{ content: 'BT /F1 12 Tf 72 740 Td (Application form) Tj ET', fonts: [helvetica()] }]);
const add = (bytes: Uint8Array, field: NewField, page = 0) => applyOperation(bytes, { kind: 'add-form-field', page, field });
const rect = (x: number, y: number, width = 150, height = 22) => ({ x, y, width, height });
const find = (list: ReturnType<typeof listFormFields>, n: string) => list.find((f) => f.name === n)!;

async function sample(): Promise<Uint8Array> {
  let b = await blank();
  b = (await add(b, { type: 'text', name: 'person.name', rect: rect(72, 100), required: true, tooltip: 'Full name' })).bytes;
  b = (await add(b, { type: 'multiline', name: 'notes', rect: rect(72, 140, 250, 70) })).bytes;
  b = (await add(b, { type: 'checkbox', name: 'agree', rect: rect(72, 230, 16, 16) })).bytes;
  b = (await add(b, { type: 'radio', name: 'size', option: 'small', rect: rect(72, 260, 16, 16) })).bytes;
  b = (await add(b, { type: 'radio', name: 'size', option: 'large', rect: rect(120, 260, 16, 16) })).bytes;
  b = (await add(b, { type: 'dropdown', name: 'country', rect: rect(72, 290), options: ['France', 'Japan'] })).bytes;
  b = (await add(b, { type: 'list', name: 'tags', rect: rect(300, 290, 100, 60), options: ['a', 'b', 'c'] })).bytes;
  return b;
}

describe('creating form fields', () => {
  it('adds every kind at the place asked, valid file, listed with its properties, drawn by another reader', async () => {
    const bytes = await sample();
    await assertValidPdf(bytes, 1, 'form built');
    const fields = listFormFields(await PDFDocument.load(bytes));
    assert.deepEqual(fields.map((f) => f.type), ['text', 'text', 'checkbox', 'radio', 'dropdown', 'list']);
    const name = find(fields, 'person.name');
    assert.equal(name.required, true);
    assert.equal(find(fields, 'notes').multiline, true);
    assert.deepEqual(find(fields, 'size').options.sort(), ['large', 'small']);
    const w = name.widgets[0]!.rect;
    assert.ok(Math.abs(w.x - 72) < 1.1 && Math.abs(w.y - 100) < 1.1 && Math.abs(w.width - 150) < 2.1 && Math.abs(w.height - 22) < 2.1, JSON.stringify(w));
    const img = renderPage(bytes);
    assert.ok(countPixels(img, { x0: 72, y0: 100, x1: 222, y1: 122 }, (r, g, b) => b > r + 15) > 100, 'the field is drawn with its background');
  });

  it('refuses a duplicate name, a bad name, a field off the page, a tiny field, empty choices and a rotated page', async () => {
    const b = await sample();
    const bad = async (f: NewField, re: RegExp, bytes = b) => assert.rejects(add(bytes, f), re);
    await bad({ type: 'text', name: 'agree', rect: rect(10, 10) }, /already exists/);
    await bad({ type: 'text', name: '', rect: rect(10, 10) }, /name/);
    await bad({ type: 'text', name: 'a..b', rect: rect(10, 10) }, /full stop/);
    await bad({ type: 'text', name: 'x', rect: rect(600, 10) }, /lie on the page/);
    await bad({ type: 'text', name: 'x', rect: { x: 10, y: 10, width: 2, height: 2 } }, /too small/);
    await bad({ type: 'dropdown', name: 'x', rect: rect(10, 10), options: [] }, /at least one choice/);
    await bad({ type: 'dropdown', name: 'x', rect: rect(10, 10), options: ['a', 'a'] }, /different/);
    await bad({ type: 'radio', name: 'size', option: 'small', rect: rect(10, 10) }, /already has a button/);
    const rotated = await buildPdf([{ content: 'BT /F1 12 Tf 72 700 Td (x) Tj ET', fonts: [helvetica()], rotate: 90 }]);
    await bad({ type: 'text', name: 'x', rect: rect(10, 10) }, /rotated/, rotated);
  });
});

describe('changing and removing form fields', () => {
  it('changes name, flags, limit, tooltip, default, choices, font size and alignment; refuses what does not fit', async () => {
    const b = await sample();
    const edit = (name: string, changes: object, bytes = b) => applyOperation(bytes, { kind: 'edit-form-field', name, changes });
    const r = await edit('agree', { required: true, readOnly: true });
    let f = find(listFormFields(await PDFDocument.load(r.bytes)), 'agree');
    assert.deepEqual([f.required, f.readOnly], [true, true]);
    const t = await edit('notes', { maxLength: 50, tooltip: 'Anything', defaultValue: 'none', fontSize: 11, alignment: 'center', name: 'comments' });
    f = find(listFormFields(await PDFDocument.load(t.bytes)), 'comments');
    assert.equal(f.maxLength, 50);
    const d = await edit('country', { options: ['Peru', 'Chile', 'Cuba'] });
    assert.deepEqual(find(listFormFields(await PDFDocument.load(d.bytes)), 'country').options, ['Peru', 'Chile', 'Cuba']);
    await assert.rejects(edit('agree', { maxLength: 4 }), /only text fields/);
    await assert.rejects(edit('person.name', { name: 'agree' }), /already exists/);
    await assert.rejects(edit('nothing', { required: true }), /not a field/);
    await assert.rejects(edit('country', { fontSize: 500 }), /font size/);
    const filled = await applyOperation(b, { kind: 'fill-form', values: { 'person.name': 'Longer than ten' } });
    await assert.rejects(edit('person.name', { maxLength: 10 }, filled.bytes), /longer than 10/);
  });

  it('deletes a field and its widgets; the file stays valid', async () => {
    const b = await sample();
    const out = await applyOperation(b, { kind: 'delete-form-field', name: 'size' });
    await assertValidPdf(out.bytes, 1, 'field removed');
    const fields = listFormFields(await PDFDocument.load(out.bytes));
    assert.ok(!fields.some((f) => f.name === 'size'));
    assert.equal(fields.length, 5);
    await assert.rejects(applyOperation(out.bytes, { kind: 'delete-form-field', name: 'size' }), /not a field/);
  });

  it('sets the tab order of pages', async () => {
    const out = await applyOperation(await sample(), { kind: 'form-tab-order', pages: [0], order: 'column' });
    assert.equal((await PDFDocument.load(out.bytes)).getPage(0).node.get((await import('pdf-lib')).PDFName.of('Tabs'))?.toString(), '/C');
    await assert.rejects(applyOperation(out.bytes, { kind: 'form-tab-order', pages: [0], order: 'zigzag' as never }));
  });
});

describe('form data in and out', () => {
  const fill = async () =>
    (await applyOperation(await sample(), { kind: 'fill-form', values: { 'person.name': 'Zoë <Ünïcode> & "quotes" (parens) \\ back', notes: 'a\nb', agree: true, size: 'large', country: 'Japan', tags: ['a', 'c'] } })).bytes;

  for (const format of ['json', 'xfdf', 'fdf'] as const) {
    it(`${format}: exporting a filled form and importing it into an empty copy gives the same values`, async () => {
      const filled = await fill();
      const text = exportFormData(listFormFields(await PDFDocument.load(filled)), format);
      assert.ok(text.length > 50);
      const imported = await applyOperation(await sample(), { kind: 'import-form-data', format, text });
      const a = listFormFields(await PDFDocument.load(filled));
      const b = listFormFields(await PDFDocument.load(imported.bytes));
      for (const f of a) assert.deepEqual(find(b, f.name).value, f.value, `${format}: ${f.name}`);
    });
  }

  it('XFDF written here is well-formed XML and nests field names', async () => {
    const text = exportFormData(listFormFields(await PDFDocument.load(await fill())), 'xfdf');
    assert.match(text, /<field name="person">\s*<field name="name"><value>Zoë &lt;Ünïcode&gt; &amp; &quot;quotes&quot;/);
    const { spawnSync } = await import('node:child_process');
    const r = spawnSync('python3', ['-c', 'import sys,xml.dom.minidom as m; m.parseString(sys.stdin.buffer.read())'], { input: text });
    assert.equal(r.status, 0, String(r.stderr));
  });

  it('reads files from other tools (XFDF with entities, flat FDF) and reports names the form does not have', async () => {
    const fields = listFormFields(await PDFDocument.load(await sample()));
    const x = parseFormData('<?xml version="1.0"?><xfdf xmlns="http://ns.adobe.com/xfdf/"><fields><field name="notes"><value>A &#233;&amp;B</value></field><field name="ghost"><value>x</value></field><field name="agree"><value>Off</value></field></fields></xfdf>', 'xfdf', fields);
    assert.deepEqual(x.values, { notes: 'A é&B', agree: false });
    assert.deepEqual(x.skipped, ['ghost']);
    const f = parseFormData('%FDF-1.2\n1 0 obj\n<< /FDF << /Fields [ << /T (person) /Kids [ << /T (name) /V (Ann \\(A\\)) >> ] >> << /T (agree) /V /Yes >> ] >> >>\nendobj', 'fdf', fields);
    assert.deepEqual(f.values, { 'person.name': 'Ann (A)', agree: true });
  });

  it('hostile and broken data files are refused or ignored safely', async () => {
    const fields = listFormFields(await PDFDocument.load(await sample()));
    assert.throws(() => parseFormData('{ nope', 'json', fields), /not valid JSON/);
    assert.throws(() => parseFormData('nothing here', 'fdf', fields), /not a form data/);
    assert.throws(() => parseFormData('', 'xfdf', fields), /empty/);
    const bomb = '<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;">]><xfdf><fields><field name="notes"><value>&b;</value></field></fields></xfdf>';
    const r = parseFormData(bomb, 'xfdf', fields);
    assert.ok((r.values.notes as string).length < 20, 'entities declared in the file are not expanded');
    const deep = `%FDF-1.2 /Fields [ ${'<< /T (a) /Kids [ '.repeat(100)}`;
    assert.throws(() => parseFormData(deep, 'fdf', fields), /nested too deeply/);
    await assert.rejects(applyOperation(await sample(), { kind: 'import-form-data', format: 'json', text: '{"fields":{"ghost":"x"}}' }), /none of the fields/);
  });
});
