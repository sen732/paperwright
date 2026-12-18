/**
 * Repair of damaged files. Damage is done to the bytes directly (a broken cross-reference table, a missing tail, a wrong
 * startxref, later object versions with no table); the rebuilt file is then read by qpdf, poppler and the editor.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { salvageDocument } from '../../src/engine/edit/salvage';
import { analyzeDocument } from '../../src/engine/edit/analyze';
import { assertValidPdf } from '../support/edit-assertions';
import { encryptWithQpdf, haveQpdf, makeFeatureDoc, qpdfCheck } from '../support/edit-fixtures';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-salvage-'));
let n = 0;
const latin1 = (b: Uint8Array): string => Buffer.from(b).toString('latin1');
const bytesOf = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'latin1'));

function popplerText(bytes: Uint8Array): string {
  const file = path.join(dir, `t${n++}.pdf`);
  fs.writeFileSync(file, bytes);
  return spawnSync('pdftotext', ['-layout', file, '-'], { encoding: 'utf8' }).stdout.replace(/\f/g, '\n').replace(/\s+/g, ' ').trim();
}

/** The same document written without object streams, so the damage below hits a classic cross-reference table. */
function classic(bytes: Uint8Array): Uint8Array {
  const input = path.join(dir, `c${n++}.pdf`);
  const output = `${input}.out.pdf`;
  fs.writeFileSync(input, bytes);
  execFileSync('qpdf', ['--object-streams=disable', '--stream-data=uncompress', input, output]);
  return new Uint8Array(fs.readFileSync(output));
}

const PAGES = 5;
const canRun = haveQpdf();

describe('repair of damaged files', { skip: !canRun }, () => {
  it('rebuilds a file whose cross-reference table and startxref are destroyed, with every page and the same text', async () => {
    const original = classic(await makeFeatureDoc({ pages: PAGES }));
    const text = latin1(original);
    const xref = text.lastIndexOf('xref\n0 ');
    assert.ok(xref > 0);
    const damaged = bytesOf(text.slice(0, xref) + 'xref\n0 3\nGARBAGE GARBAGE GARBAGE\n' + 'startxref\n12\n%%EOF\n');
    const out = await salvageDocument(damaged);
    assert.ok(out, 'repaired');
    assert.equal(out.report.pages, PAGES);
    assert.equal(out.report.lost, 0);
    await assertValidPdf(out.bytes, PAGES, 'repaired');
    assert.ok([0, 3].includes(qpdfCheck(out.bytes).status), qpdfCheck(out.bytes).output);
    assert.equal(popplerText(out.bytes), popplerText(original), 'every page reads the same');
    assert.equal((await analyzeDocument(out.bytes)).analysis.refusals.length, 0, 'the editor accepts the repaired file');
  });

  it('rebuilds a file with object streams and a cross-reference stream when its tail is cut off', async () => {
    const original = await makeFeatureDoc({ pages: PAGES });
    assert.match(latin1(original), /\/Type\s*\/ObjStm/, 'the fixture really uses object streams');
    // Cut the file where its cross-reference stream starts: the table and startxref are gone, the objects before it are intact.
    const text = latin1(original);
    const xrefObject = [...text.matchAll(/\d+ 0 obj\s*<<[^>]*\/Type\s*\/XRef/g)].pop();
    assert.ok(xrefObject?.index, 'the fixture ends with a cross-reference stream');
    const damaged = original.slice(0, xrefObject.index);
    const out = await salvageDocument(damaged);
    assert.ok(out, 'repaired');
    assert.ok(out.report.fromObjectStreams > 0, 'objects were taken out of object streams');
    assert.equal(out.report.root, 'catalog', 'with no trailer left, the catalog was found by scanning');
    assert.equal(out.report.pages, PAGES);
    await assertValidPdf(out.bytes, PAGES, 'repaired');
    assert.equal(popplerText(out.bytes), popplerText(original));
  });

  it('uses the latest copy of an object when updates were appended without a table', async () => {
    const original = classic(await makeFeatureDoc({ pages: 2 }));
    const text = latin1(original);
    // Find a content stream holding page text, and append a changed copy of it under the same object number.
    const all = [...text.matchAll(/(\d+) 0 obj\n(<<[^]*?>>)\nstream\n([^]*?)\nendstream\nendobj/g)];
    const target = all.find((m) => /<[0-9a-f]+> Tj/.test(m[3]!));
    assert.ok(target, 'found a content stream with text');
    const hex = Buffer.from('CHANGED-LATER').toString('hex');
    const changed = target[3]!.replace(/<[0-9a-f]+> Tj/, `<${hex}> Tj`);
    assert.notEqual(changed, target[3]);
    const head = target[2]!.replace(/\/Length \d+/, `/Length ${changed.length}`);
    const damaged = bytesOf(text.slice(0, text.lastIndexOf('startxref')) + `${target[1]} 0 obj\n${head}\nstream\n${changed}\nendstream\nendobj\n`);
    const out = await salvageDocument(damaged);
    assert.ok(out);
    assert.match(popplerText(out.bytes), /CHANGED-LATER/);
  });

  it('corrects a stream length that is wrong, and still returns every page', async () => {
    const original = classic(await makeFeatureDoc({ pages: 3 }));
    const text = latin1(original).replace(/\/Length (\d+)/, (_m, v) => `/Length ${Number(v) + 37}`).replace('startxref', 'startxref\n0\nxx');
    const out = await salvageDocument(bytesOf(text));
    assert.ok(out);
    await assertValidPdf(out.bytes, 3, 'repaired');
  });

  it('refuses what it cannot honestly repair: encrypted files, non-PDF data, and files with no document in them', async () => {
    assert.equal(await salvageDocument(encryptWithQpdf(await makeFeatureDoc({ pages: 2 }))), null, 'encrypted');
    assert.equal(await salvageDocument(new Uint8Array(Buffer.from('just some text, nothing like a PDF at all'))), null);
    assert.equal(await salvageDocument(bytesOf('%PDF-1.4\n1 0 obj\n<< /Type /Font >>\nendobj\n')), null, 'no catalog');
    assert.equal(await salvageDocument(new Uint8Array(0)), null);
    const doc = await PDFDocument.create();
    doc.addPage([100, 100]);
    const fine = await doc.save();
    assert.ok(await salvageDocument(fine), 'an undamaged file passes through the rebuild too');
  });

  it('rebuilds the page tree from the page objects when the catalog and tree are gone, and says so', async () => {
    const original = classic(await makeFeatureDoc({ pages: 6 }));
    const text = latin1(original);
    // Remove the catalog and page-tree objects entirely, as a file cut off before its end might.
    const catalog = /\d+ 0 obj\n<<[^>]*\/Type \/Catalog[^>]*>>\nendobj\n/.exec(text);
    const tree = /\d+ 0 obj\n<<[^>]*\/Type \/Pages[^>]*>>\nendobj\n/.exec(text);
    assert.ok(catalog && tree, 'found both');
    const damaged = bytesOf(text.replace(catalog[0], '').replace(tree[0], '').slice(0, text.lastIndexOf('xref') - catalog[0].length - tree[0].length));
    const out = await salvageDocument(damaged);
    assert.ok(out, 'repaired');
    assert.equal(out.report.root, 'pages');
    assert.equal(out.report.pages, 6);
    assert.ok([0, 3].includes(qpdfCheck(out.bytes).status), qpdfCheck(out.bytes).output);
    assert.equal(popplerText(out.bytes), popplerText(original), 'the six pages read the same, in the same order');
  });

  it('gives nothing back for a file cut off so early that no page survives', async () => {
    const original = await makeFeatureDoc({ pages: 6 });
    assert.equal(await salvageDocument(original.slice(0, 300)), null);
  });
});
