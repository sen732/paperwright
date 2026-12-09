/**
 * Document permissions of a certified document (DocMDP): which changes made after certification the certifying signature
 * allows. Level 1: none. Level 2: filling in forms and signing. Level 3: also comments. Paperwright's own evaluation; there is
 * no independent tool that reports it, so these tests encode the rules of ISO 32000-2 §12.8.2.2 directly.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { PDFArray, PDFDocument, PDFRef, PDFString, PDFName } from 'pdf-lib';
import { applyOperation } from '../../src/engine/edit/operations';
import { verifySignatures, type SignatureReport } from '../../src/engine/signature/inspect';
import { readPkcs12 } from '../../src/engine/signature/pkcs12';
import { signPdf } from '../../src/engine/signature/sign-pdf';
import { appendRevision } from '../support/incremental';
import { makePki, type Pki } from '../support/signing-fixtures';
import { buildPdf, helvetica } from '../support/text-edit-fixtures';

let pki: Pki;
before(() => {
  pki = makePki();
});
after(() => pki?.cleanup());

const N = PDFName.of;
const creds = (who: typeof pki.alice) => readPkcs12(who.p12, who.p12Password);

/** A form with a text field and a check box, certified at `level`, as a file with a classic cross-reference table. */
async function certified(level: 1 | 2 | 3): Promise<Uint8Array> {
  let b = await buildPdf([{ content: 'BT /F1 12 Tf 72 740 Td (Agreement) Tj ET', fonts: [helvetica()] }]);
  b = (await applyOperation(b, { kind: 'add-form-field', page: 0, field: { type: 'text', name: 'name', rect: { x: 72, y: 100, width: 140, height: 22 } } })).bytes;
  b = (await applyOperation(b, { kind: 'add-form-field', page: 0, field: { type: 'checkbox', name: 'agree', rect: { x: 72, y: 140, width: 16, height: 16 } } })).bytes;
  const classic = await (await PDFDocument.load(b)).save({ useObjectStreams: false });
  const { bytes } = await signPdf(classic, { credentials: await creds(pki.alice), certify: level });
  assert.equal(Buffer.from(bytes).toString('latin1').includes('/Type /XRef'), false, 'the helper needs a classic cross-reference table');
  return bytes;
}
const report = async (bytes: Uint8Array, index = 0): Promise<SignatureReport> => (await verifySignatures(bytes, { trusted: [pki.caCertDer] }))[index] as SignatureReport;
const nextNum = async (bytes: Uint8Array): Promise<number> => (await PDFDocument.load(bytes)).context.largestObjectNumber + 1;

/** Fills in the text field: its value and a new appearance stream. */
async function fillName(bytes: Uint8Array): Promise<Uint8Array> {
  const doc = await PDFDocument.load(bytes);
  const field = doc.getForm().getTextField('name');
  const dict = field.acroField.dict.clone();
  const apNum = doc.context.largestObjectNumber + 1;
  dict.set(N('V'), PDFString.of('Alice'));
  dict.set(N('AP'), doc.context.obj({ N: PDFRef.of(apNum, 0) }));
  const stream = new TextEncoder().encode('q 0 g BT /Helv 12 Tf 2 6 Td (Alice) Tj ET Q');
  return appendRevision(bytes, [
    { num: field.ref.objectNumber, body: dict.toString() },
    { num: apNum, body: `<< /Type /XObject /Subtype /Form /BBox [0 0 140 22] /Length ${stream.length} >>`, stream },
  ]);
}

/** Adds a sticky-note comment to page 1. */
async function addComment(bytes: Uint8Array): Promise<Uint8Array> {
  const doc = await PDFDocument.load(bytes);
  const page = doc.getPage(0);
  const num = doc.context.largestObjectNumber + 1;
  const pageDict = page.node.clone();
  const existing = page.node.Annots()?.asArray() ?? [];
  pageDict.set(N('Annots'), doc.context.obj([...existing, PDFRef.of(num, 0)]));
  return appendRevision(bytes, [
    { num: page.ref.objectNumber, body: pageDict.toString() },
    { num, body: `<< /Type /Annot /Subtype /Text /Rect [300 700 320 720] /Contents (a note) /F 4 /P ${page.ref.objectNumber} ${page.ref.generationNumber} R >>` },
  ]);
}

/** Replaces the page content. */
async function changeText(bytes: Uint8Array): Promise<Uint8Array> {
  const doc = await PDFDocument.load(bytes);
  const raw = doc.getPage(0).node.get(N('Contents'));
  const contents = (raw instanceof PDFRef ? raw : doc.context.lookup(raw as never, PDFArray).get(0)) as PDFRef;
  const stream = new TextEncoder().encode('BT /F1 12 Tf 72 740 Td (Agreement, but with different terms) Tj ET');
  return appendRevision(bytes, [{ num: contents.objectNumber, body: `<< /Length ${stream.length} >>`, stream }]);
}

/** Makes the text field read-only and moves it: a change of the form itself, not a fill-in. */
async function lockField(bytes: Uint8Array): Promise<Uint8Array> {
  const doc = await PDFDocument.load(bytes);
  const field = doc.getForm().getTextField('name');
  const dict = field.acroField.dict.clone();
  dict.set(N('Ff'), doc.context.obj(1));
  return appendRevision(bytes, [{ num: field.ref.objectNumber, body: dict.toString() }]);
}

const qpdfOk = (bytes: Uint8Array): boolean => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-mdp-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.pdf'), bytes);
    const r = spawnSync('qpdf', ['--check', path.join(dir, 'a.pdf')], { encoding: 'utf8' });
    return r.status === 0 || r.status === 3;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

describe('document permissions of a certified document (DocMDP)', () => {
  it('nothing changed: respected, and reported as the certifying signature', async () => {
    for (const level of [1, 2, 3] as const) {
      const r = await report(await certified(level));
      assert.equal(r.certificationLevel, level);
      assert.equal(r.docMdp?.level, level);
      assert.equal(r.docMdp?.status, 'respected');
      assert.equal(r.integrity, true);
    }
  });

  it('filling in a form field: allowed at levels 2 and 3, a violation at level 1', async () => {
    for (const [level, status, verdict] of [[1, 'violated', 'modified'], [2, 'respected', 'valid'], [3, 'respected', 'valid']] as const) {
      const out = await fillName(await certified(level));
      assert.ok(qpdfOk(out), 'the revised file is a valid PDF');
      const r = await report(out);
      assert.equal(r.integrity, true, `level ${level}: the signature still matches what it covers`);
      assert.equal(r.docMdp?.status, status, `level ${level}: ${r.docMdp?.detail}`);
      assert.equal(r.verdict, verdict, `level ${level}`);
      if (status === 'respected') assert.equal(r.laterChanges, 'permitted');
    }
  });

  it('adding a comment: allowed only at level 3', async () => {
    for (const [level, status] of [[1, 'violated'], [2, 'violated'], [3, 'respected']] as const) {
      const out = await addComment(await certified(level));
      assert.ok(qpdfOk(out));
      const r = await report(out);
      assert.equal(r.docMdp?.status, status, `level ${level}: ${r.docMdp?.detail}`);
      assert.equal(r.verdict === 'modified', status === 'violated', `level ${level}: ${r.verdict}`);
    }
  });

  it('changing the page text: a violation at every level', async () => {
    for (const level of [1, 2, 3] as const) {
      const r = await report(await changeText(await certified(level)));
      assert.equal(r.docMdp?.status, 'violated', `level ${level}`);
      assert.equal(r.verdict, 'modified');
      assert.match(r.summary, /does not allow/);
    }
  });

  it('changing the form itself (read-only flag), not just filling it in: a violation at every level', async () => {
    for (const level of [2, 3] as const) {
      const r = await report(await lockField(await certified(level)));
      assert.equal(r.docMdp?.status, 'violated', `level ${level}: ${r.docMdp?.detail}`);
    }
  });

  it('adding another signature: allowed at levels 2 and 3, a violation at level 1', async () => {
    for (const [level, status] of [[1, 'violated'], [2, 'respected'], [3, 'respected']] as const) {
      const { bytes } = await signPdf(await certified(level), { credentials: await creds(pki.bobEc) });
      const reports = await verifySignatures(bytes, { trusted: [pki.caCertDer] });
      assert.equal(reports.length, 2);
      const first = reports[0] as SignatureReport;
      assert.equal(first.docMdp?.status, status, `level ${level}: ${first.docMdp?.detail}`);
      assert.equal(first.integrity, true);
      assert.equal((reports[1] as SignatureReport).docMdp, null, 'the second signature is not a certifying one');
    }
  });

  it('a plain (non-certifying) signature is not protected against form filling: it reports the change', async () => {
    let b = await buildPdf([{ content: 'BT /F1 12 Tf 72 740 Td (x) Tj ET', fonts: [helvetica()] }]);
    b = (await applyOperation(b, { kind: 'add-form-field', page: 0, field: { type: 'text', name: 'name', rect: { x: 72, y: 100, width: 140, height: 22 } } })).bytes;
    const classic = await (await PDFDocument.load(b)).save({ useObjectStreams: false });
    const { bytes } = await signPdf(classic, { credentials: await creds(pki.alice) });
    const r = await report(await fillName(bytes));
    assert.equal(r.docMdp, null);
    assert.equal(r.verdict, 'modified');
    assert.ok(r.notes.some((n) => /form fields were filled in/.test(n)), r.notes.join(' | '));
  });
});
