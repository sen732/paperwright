/** Signature fields, number/date formats, range checks and calculations on form fields. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { PDFDocument, PDFName, PDFString } from 'pdf-lib';
import { listFormFields, type NewField } from '../../src/engine/edit/forms';
import { applyLogic, formatNumber, parseDate, parseNumber } from '../../src/engine/edit/forms-logic';
import { applyOperation } from '../../src/engine/edit/operations';
import { findSignatures } from '../../src/engine/signature/inspect';
import { readPkcs12 } from '../../src/engine/signature/pkcs12';
import { signPdf } from '../../src/engine/signature/sign-pdf';
import { assertValidPdf } from '../support/edit-assertions';
import { countPixels, isRed, renderPage } from '../support/render';
import { makePki, type Pki } from '../support/signing-fixtures';
import { buildPdf, helvetica } from '../support/text-edit-fixtures';

let pki: Pki;
before(() => {
  pki = makePki();
});
after(() => pki?.cleanup());

const blank = () => buildPdf([{ content: 'BT /F1 12 Tf 72 740 Td (Order form) Tj ET', fonts: [helvetica()] }]);
const rect = (x: number, y: number, width = 120, height = 22) => ({ x, y, width, height });
const add = (b: Uint8Array, field: NewField) => applyOperation(b, { kind: 'add-form-field', page: 0, field }).then((r) => r.bytes);
const fill = (b: Uint8Array, values: Record<string, string | boolean>) => applyOperation(b, { kind: 'fill-form', values }).then((r) => r.bytes);
const edit = (b: Uint8Array, name: string, changes: object) => applyOperation(b, { kind: 'edit-form-field', name, changes } as never).then((r) => r.bytes);
const info = async (b: Uint8Array, n: string) => listFormFields(await PDFDocument.load(b)).find((f) => f.name === n)!;
const valueOf = async (b: Uint8Array, n: string) => (await info(b, n)).value;
const tool = (cmd: string, args: string[], bytes: Uint8Array) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-fl-'));
  try {
    const f = path.join(dir, 'a.pdf');
    fs.writeFileSync(f, bytes);
    const r = spawnSync(cmd, args.map((a) => (a === '@' ? f : a)), { encoding: 'utf8', maxBuffer: 1 << 26 });
    return `${r.stdout}${r.stderr}`;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};
/** The page content of every widget appearance, as another tool (qpdf) decodes it. */
const appearanceText = (b: Uint8Array): string =>
  tool('qpdf', ['--qdf', '--object-streams=disable', '@', '-'], b).replace(/<([0-9A-Fa-f]+)> Tj/g, (_m, hex: string) => `(${Buffer.from(hex, 'hex').toString('latin1')}) Tj`);

describe('signature fields', () => {
  it('adds an empty signature field that qpdf, poppler and Paperwright accept, and it can be signed later', async () => {
    let b = await add(await blank(), { type: 'signature', name: 'approval', rect: rect(72, 600, 220, 60) });
    await assertValidPdf(b, 1, 'signature field');
    const f = await info(b, 'approval');
    assert.equal(f.type, 'signature');
    assert.equal(f.value, '', 'an empty field is not a signature');
    assert.match(tool('qpdf', ['--check', '@'], b), /No syntax or stream encoding errors/);
    assert.match(tool('pdfsig', ['@'], b), /signature form field is not signed/i);
    // The field box is drawn (light fill and border), so the place to sign is visible when printed.
    const img = renderPage(b, 1, 72);
    assert.ok(countPixels(img, { x0: 72, y0: 600, x1: 292, y1: 660 }, (r, g, bl) => !(r > 245 && g > 245 && bl > 245)) > 200);
    // A second field with the same name is refused; the name rules apply.
    await assert.rejects(add(b, { type: 'signature', name: 'approval', rect: rect(72, 500) }), /already exists/);
    await assert.rejects(add(b, { type: 'signature', name: '', rect: rect(72, 500) }), /name/);
    // Fill and flatten leave it alone or refuse it clearly.
    await assert.rejects(fill(b, { approval: 'x' }), /cannot be filled in/);
    // Signing the existing field uses that field instead of adding another one.
    const signed = await signPdf(b, { credentials: await readPkcs12(pki.alice.p12, pki.alice.p12Password), fieldName: 'approval' });
    assert.match(tool('pdfsig', ['@'], signed.bytes), /Signature is Valid/);
    const found = await findSignatures(signed.bytes);
    assert.equal(found.length, 1);
    assert.equal(found[0]?.fieldName, 'approval');
    assert.equal(found[0]?.page, 0);
    b = signed.bytes;
    assert.equal((await info(b, 'approval')).value, 'signed');
  });
});

describe('number, percent, date and time formats', () => {
  it('number: the value stays plain, the page shows the formatted text (separators, currency, negatives); another tool reads the same script', async () => {
    let b = await add(await blank(), { type: 'text', name: 'price', rect: rect(72, 100), format: { kind: 'number', decimals: 2, separator: 'comma-dot', negative: 'parens', currency: '$' } });
    const f = await info(b, 'price');
    assert.deepEqual(f.logic.format, { kind: 'number', decimals: 2, separator: 'comma-dot', negative: 'parens', currency: '$', currencyBefore: true });
    b = await fill(b, { price: '1234.5' });
    assert.equal(await valueOf(b, 'price'), '1234.5', 'the stored value is plain');
    assert.match(appearanceText(b), /\(\$1,234\.50\) Tj/);
    b = await fill(b, { price: '-1,200' });
    assert.equal(await valueOf(b, 'price'), '-1200');
    assert.match(appearanceText(b), /\(\(\$1,200\.00\)\) Tj/);
    // The script text is the standard Acrobat call, visible to qpdf (and so to any reader).
    assert.match(tool('qpdf', ['--json', '@'], b), /AFNumber_Format\(2, 0, 2, 0, \\"\$\\", true\)/);
    await assert.rejects(fill(b, { price: 'abc' }), /is not a number/);
    await assertValidPdf(b, 1, 'formatted number');
  });

  it('red negative style draws the number in red', async () => {
    let b = await add(await blank(), { type: 'text', name: 'bal', rect: rect(72, 100, 140, 30), fontSize: 18, format: { kind: 'number', decimals: 0, separator: 'none-dot', negative: 'red' } });
    b = await fill(b, { bal: '-45' });
    const img = renderPage(b, 1, 72);
    assert.ok(countPixels(img, { x0: 72, y0: 100, x1: 212, y1: 130 }, isRed) > 10, 'red ink in the field');
    b = await fill(b, { bal: '45' });
    assert.equal(countPixels(renderPage(b, 1, 72), { x0: 72, y0: 100, x1: 212, y1: 130 }, isRed), 0, 'no red for a positive number');
  });

  it('percent, date and time: typed text is checked, normalised and refused when it does not fit', async () => {
    let b = await blank();
    b = await add(b, { type: 'text', name: 'rate', rect: rect(72, 100), format: { kind: 'percent', decimals: 1, separator: 'comma-dot' } });
    b = await add(b, { type: 'text', name: 'due', rect: rect(72, 140), format: { kind: 'date', pattern: 'dd/mm/yyyy' } });
    b = await add(b, { type: 'text', name: 'at', rect: rect(72, 180), format: { kind: 'time', pattern: 'h:MM tt' } });
    b = await fill(b, { rate: '12.5%', due: '5/3/2026', at: '14:05' });
    assert.equal(await valueOf(b, 'rate'), '0.125');
    assert.equal(await valueOf(b, 'due'), '05/03/2026');
    assert.equal(await valueOf(b, 'at'), '2:05 pm');
    assert.match(appearanceText(b), /\(12\.5%\) Tj/);
    for (const [name, bad] of [['due', '31/02/2026'], ['due', '2026-01-01'], ['at', '25:00'], ['rate', 'lots']] as const) {
      await assert.rejects(fill(b, { [name]: bad }), /not a (date|time|number)/, `${name}=${bad}`);
    }
    // A bad value does not change the stored one.
    assert.equal(await valueOf(b, 'due'), '05/03/2026');
  });

  it('range check: values outside the limits are refused with the limit named; the limits read back', async () => {
    let b = await add(await blank(), { type: 'text', name: 'qty', rect: rect(72, 100), format: { kind: 'number', decimals: 0, separator: 'none-dot', negative: 'minus' }, validation: { min: 1, max: 10 } });
    assert.deepEqual((await info(b, 'qty')).logic.validation, { min: 1, max: 10 });
    b = await fill(b, { qty: '7' });
    await assert.rejects(fill(b, { qty: '0' }), /at least 1/);
    await assert.rejects(fill(b, { qty: '11' }), /at most 10/);
    assert.equal(await valueOf(b, 'qty'), '7');
    b = await edit(b, 'qty', { validation: null });
    assert.equal((await info(b, 'qty')).logic.validation, null);
    b = await fill(b, { qty: '11' });
  });

  it('changing a format re-draws the value already in the field, and refuses a format the value cannot take', async () => {
    let b = await add(await blank(), { type: 'text', name: 'x', rect: rect(72, 100) });
    b = await fill(b, { x: '1500' });
    b = await edit(b, 'x', { format: { kind: 'number', decimals: 2, separator: 'dot-comma', negative: 'minus' } });
    assert.match(appearanceText(b), /\(1\.500,00\) Tj/);
    await assert.rejects(edit(b, 'x', { format: { kind: 'date', pattern: 'yyyy-mm-dd' } }), /is not a date/);
    b = await edit(b, 'x', { format: { kind: 'none' } });
    assert.deepEqual((await info(b, 'x')).logic.format, { kind: 'none' });
    assert.ok(!tool('qpdf', ['--json', '@'], b).includes('AFNumber_Format'), 'the script is removed');
  });

  it('parsers and formatters (unit)', () => {
    assert.equal(parseNumber('1,234.5', 'comma-dot'), 1234.5);
    assert.equal(parseNumber('1.234,5', 'dot-comma'), 1234.5);
    assert.equal(parseNumber('(12)', 'comma-dot'), -12);
    assert.equal(parseNumber('$9.99', 'comma-dot', { currency: '$' }), 9.99);
    assert.equal(parseNumber('1e3', 'comma-dot'), null);
    assert.equal(parseNumber('', 'comma-dot'), null);
    assert.equal(formatNumber(1234567.891, { decimals: 2, separator: 'comma-dot' }), '1,234,567.89');
    assert.equal(formatNumber(0.5, { decimals: 0, separator: 'none-dot' }), '1');
    assert.deepEqual(parseDate('29 Feb 2024', 'd mmm yyyy'), { y: 2024, m: 2, d: 29 });
    assert.equal(parseDate('29 Feb 2023', 'd mmm yyyy'), null);
    assert.equal(parseDate('March 5, 2026', 'mmmm d, yyyy')?.m, 3);
    assert.equal(applyLogic('-0.001', { format: { kind: 'number', decimals: 2, separator: 'comma-dot', negative: 'parens' }, validation: null }).text, '0.00', 'a negative that rounds to zero is not shown as negative');
  });
});

describe('calculations', () => {
  async function invoice(): Promise<Uint8Array> {
    let b = await blank();
    b = await add(b, { type: 'text', name: 'a', rect: rect(72, 100) });
    b = await add(b, { type: 'text', name: 'b', rect: rect(72, 140), format: { kind: 'number', decimals: 2, separator: 'comma-dot', negative: 'minus' } });
    b = await add(b, { type: 'text', name: 'total', rect: rect(72, 180), format: { kind: 'number', decimals: 2, separator: 'comma-dot', negative: 'minus', currency: '£' }, calculation: { op: 'sum', fields: ['a', 'b'] } });
    return b;
  }

  it('the total is recomputed when a source changes, drawn in its own format, and stored in /CO order', async () => {
    let b = await invoice();
    assert.deepEqual((await info(b, 'total')).logic.calculation, { op: 'sum', fields: ['a', 'b'] });
    b = await fill(b, { a: '10', b: '2.5' });
    assert.equal(await valueOf(b, 'total'), '12.5');
    assert.match(appearanceText(b), /\(£12\.50\) Tj/);
    b = await fill(b, { a: '100' });
    assert.equal(await valueOf(b, 'total'), '102.5');
    const json = tool('qpdf', ['--json', '@'], b);
    assert.match(json, /AFSimple_Calculate\(\\"SUM\\", new Array \(\\"a\\", \\"b\\"\)\)/);
    assert.match(json, /"\/CO"/);
    await assertValidPdf(b, 1, 'calculated form');
    await assert.rejects(fill(b, { total: '5' }), /calculated/);
  });

  it('every operation: product, average, min, max; empty sources are skipped', async () => {
    for (const [op, expected] of [['product', '6'], ['average', '3'], ['min', '2'], ['max', '4']] as const) {
      let b = await blank();
      for (const [i, n] of ['p', 'q', 'r'].entries()) b = await add(b, { type: 'text', name: n, rect: rect(72, 100 + i * 40) });
      b = await add(b, { type: 'text', name: 'out', rect: rect(72, 260), calculation: { op, fields: ['p', 'q', 'r'] } });
      b = await fill(b, { p: '2', q: '3' });
      if (op === 'average' || op === 'max') b = await fill(b, { r: '4' });
      const got = await valueOf(b, 'out');
      const want = op === 'product' ? '6' : op === 'average' ? '3' : op === 'min' ? '2' : '4';
      assert.equal(got, want, `${op} (${expected} for the full set)`);
    }
  });

  it('chains calculate in dependency order; circles, self-reference and unknown sources are refused and change nothing', async () => {
    let b = await invoice();
    b = await add(b, { type: 'text', name: 'double', rect: rect(72, 220), calculation: { op: 'product', fields: ['total', 'a'] } });
    b = await fill(b, { a: '2', b: '1' });
    assert.equal(await valueOf(b, 'total'), '3');
    assert.equal(await valueOf(b, 'double'), '6', 'computed after total');
    const before = b;
    await assert.rejects(edit(b, 'total', { calculation: { op: 'sum', fields: ['double'] } }), /circle/);
    await assert.rejects(edit(b, 'total', { calculation: { op: 'sum', fields: ['total'] } }), /itself/);
    await assert.rejects(edit(b, 'a', { calculation: { op: 'sum', fields: ['nope'] } }), /not a field/);
    assert.deepEqual(b, before);
    b = await edit(b, 'double', { calculation: null });
    assert.equal((await info(b, 'double')).logic.calculation, null);
  });

  it('a script Paperwright does not understand is kept untouched, flagged, and never run', async () => {
    let b = await add(await blank(), { type: 'text', name: 'custom', rect: rect(72, 100) });
    const doc = await PDFDocument.load(b);
    const field = doc.getForm().getTextField('custom').acroField.dict;
    const ctx = doc.context;
    field.set(PDFName.of('AA'), ctx.obj({ C: ctx.register(ctx.obj({ S: 'JavaScript', JS: PDFString.of('event.value = app.alert("hi");') })) }));
    b = await doc.save({ useObjectStreams: false });
    const f = await info(b, 'custom');
    assert.equal(f.logic.customScript, true);
    assert.equal(f.logic.calculation, null);
    b = await fill(b, { custom: 'typed' });
    assert.equal(await valueOf(b, 'custom'), 'typed');
    assert.match(tool('qpdf', ['--json', '@'], b), /app\.alert/, 'the unknown script is still there');
  });
});
