/**
 * PDF portfolios. The fixtures are built by pikepdf (an independent writer) following the PDF specification's collection
 * dictionaries, so what is read back is what a portfolio-aware reader would show.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { applyOperation } from '../../src/engine/edit/operations';
import { extractAttachment, listAttachments, readPortfolio } from '../../src/engine/edit';
import { makeFeatureDoc } from '../support/edit-fixtures';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-portfolio-'));
let n = 0;

const SCRIPT = `
import pikepdf, sys
from pikepdf import Name, Dictionary, Array, String
pdf = pikepdf.new()
pdf.add_blank_page(page_size=(200, 200))
a = pikepdf.AttachedFileSpec(pdf, b'%PDF-1.4 first', mime_type='application/pdf', filename='contract.pdf', description='The contract')
b = pikepdf.AttachedFileSpec(pdf, b'a,b\\n1,2\\n', mime_type='text/csv', filename='figures.csv')
a.obj.CI = Dictionary(Type=Name.CollectionItem, Client=String('ACME'), Pages=7, Due=Dictionary(Type=Name.CollectionSubitem, D=String('D:20261201'), P=String('by ')))
b.obj.CI = Dictionary(Type=Name.CollectionItem, Client=String('Globex'), Pages=2)
pdf.attachments['contract.pdf'] = a
pdf.attachments['figures.csv'] = b
if sys.argv[2] == 'portfolio':
    schema = Dictionary(Type=Name.CollectionSchema,
        Client=Dictionary(Type=Name.CollectionField, Subtype=Name.S, N=String('Client'), O=2),
        Pages=Dictionary(Type=Name.CollectionField, Subtype=Name.N, N=String('Pages'), O=3),
        Due=Dictionary(Type=Name.CollectionField, Subtype=Name.D, N=String('Due date'), O=4, V=False),
        F=Dictionary(Type=Name.CollectionField, Subtype=Name.S, N=String('Name'), O=1))
    pdf.Root.Collection = Dictionary(Type=Name.Collection, Schema=schema, View=Name.T, D=String('figures.csv'), Sort=Dictionary(Type=Name.CollectionSort, S=Array([Name.Pages, Name.Client]), A=Array([False, True])))
elif sys.argv[2] == 'damaged':
    pdf.Root.Collection = Dictionary(Type=Name.Collection, Schema=Array([1, 2]), View=String('x'), Sort=7)
pdf.save(sys.argv[1])
`;

function make(kind: 'portfolio' | 'plain' | 'damaged'): Uint8Array {
  const out = path.join(dir, `p${n++}.pdf`);
  const r = spawnSync('python3', ['-I', '-c', SCRIPT, out, kind], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return new Uint8Array(fs.readFileSync(out));
}

describe('PDF portfolios', () => {
  it('recognizes a portfolio and reads its view, columns, first file, sort order and per-file values', async () => {
    const doc = await PDFDocument.load(make('portfolio'));
    const info = readPortfolio(doc);
    assert.equal(info.isPortfolio, true);
    assert.equal(info.view, 'tile');
    assert.equal(info.initial, 'figures.csv');
    assert.deepEqual(info.fields.map((f) => [f.key, f.name, f.type, f.visible]), [
      ['F', 'Name', 'S', true],
      ['Client', 'Client', 'S', true],
      ['Pages', 'Pages', 'N', true],
      ['Due', 'Due date', 'D', false],
    ]);
    assert.deepEqual(info.sort, [{ key: 'Pages', ascending: false }, { key: 'Client', ascending: true }]);
    const files = listAttachments(doc);
    const byName = Object.fromEntries(files.map((f) => [f.fileName, info.values[f.id]]));
    assert.deepEqual(byName['contract.pdf'], { Client: 'ACME', Pages: '7', Due: 'by D:20261201' });
    assert.deepEqual(byName['figures.csv'], { Client: 'Globex', Pages: '2' });
    // The files themselves come out byte for byte.
    const contract = files.find((f) => f.fileName === 'contract.pdf')!;
    assert.equal(Buffer.from(extractAttachment(doc, contract.id).bytes).toString(), '%PDF-1.4 first');
  });

  it('says a file with attachments but no collection is not a portfolio', async () => {
    const info = readPortfolio(await PDFDocument.load(make('plain')));
    assert.deepEqual(info, { isPortfolio: false, view: null, initial: null, fields: [], values: {}, sort: [] });
    assert.equal(readPortfolio(await PDFDocument.load(await makeFeatureDoc({ pages: 2 }))).isPortfolio, false);
  });

  it('survives a damaged collection dictionary without throwing', async () => {
    const info = readPortfolio(await PDFDocument.load(make('damaged')));
    assert.equal(info.isPortfolio, true);
    assert.deepEqual([info.view, info.fields, info.sort], ['details', [], []]);
  });

  it('makes a portfolio that pikepdf reads as one, changes how it is shown, and makes it an ordinary document again', async () => {
    const look = (bytes: Uint8Array): string => {
      const f = path.join(dir, `made${n++}.pdf`);
      fs.writeFileSync(f, bytes);
      assert.equal(spawnSync('qpdf', ['--check', f]).status, 0);
      const r = spawnSync('python3', ['-I', '-c', "import pikepdf,sys\np=pikepdf.open(sys.argv[1])\nc=p.Root.get('/Collection')\nprint('none' if c is None else '|'.join([str(c.View), str(c.get('/D','-')), ','.join(sorted(k for k in c.Schema.keys())), str(c.Sort.S), ';'.join(sorted(p.attachments.keys()))]))", f], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim();
    };
    const plain = make('plain');
    const id = listAttachments(await PDFDocument.load(plain)).find((a) => a.fileName === 'figures.csv')!.id;
    const made = await applyOperation(plain, { kind: 'portfolio', on: true, view: 'tile', initial: id });
    assert.equal(look(made.bytes), '/T|figures.csv|/Desc,/F,/ModDate,/Size,/Type|/F|contract.pdf;figures.csv');
    assert.equal(readPortfolio(await PDFDocument.load(made.bytes)).initial, 'figures.csv');
    const list = await applyOperation(made.bytes, { kind: 'portfolio', on: true, view: 'details' });
    assert.match(look(list.bytes), /^\/D\|-\|/);
    // the file that opens first is removed, then the last one
    const less = await applyOperation(made.bytes, { kind: 'attachment-remove', ids: [listAttachments(await PDFDocument.load(made.bytes)).find((a) => a.fileName === 'figures.csv')!.id] });
    assert.match(look(less.bytes), /^\/T\|-\|.*\|contract\.pdf$/);
    const empty = await applyOperation(less.bytes, { kind: 'attachment-remove', ids: listAttachments(await PDFDocument.load(less.bytes)).map((a) => a.id) });
    assert.equal(look(empty.bytes), 'none');
    await assert.rejects(applyOperation(empty.bytes, { kind: 'portfolio', on: true }), /no file is attached/);
    const ended = await applyOperation(made.bytes, { kind: 'portfolio', on: false });
    assert.equal(look(ended.bytes), 'none');
    assert.equal(listAttachments(await PDFDocument.load(ended.bytes)).length, 2);
  });

  it('keeps the columns and values of a portfolio when only the way it is shown changes', async () => {
    const r = await applyOperation(make('portfolio'), { kind: 'portfolio', on: true, view: 'details' });
    const info = readPortfolio(await PDFDocument.load(r.bytes));
    assert.equal(info.view, 'details');
    assert.deepEqual(info.fields.map((f) => f.key), ['F', 'Client', 'Pages', 'Due']);
    assert.equal(Object.keys(info.values).length, 2);
  });
});
