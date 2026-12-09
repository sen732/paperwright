/**
 * Adversarial redaction, second set: nested form objects, resources shared between pages, content that is hidden (invisible
 * text, clipped text, text on a switched-off layer) and information kept in earlier revisions of the file (incremental updates)
 * or in objects the live document no longer uses. Each case proves the secret is recoverable from the input, then demands a
 * refusal (file unchanged) or a result from which independent recovery attempts find nothing.
 *
 * Passing these does not make redaction "secure": they cover the listed constructions only.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRef } from 'pdf-lib';
import { applyOperation } from '../../src/engine/edit/operations';
import type { EditOperation } from '../../src/engine/edit/types';
import { appendRevision } from '../support/incremental';
import { assertUnrecoverable, carvedText, extractedText, fileText } from '../support/recovery';
import { buildPdf, helvetica, latin1 } from '../support/text-edit-fixtures';

const SECRET = 'QUOKKAHAT73';
const N = PDFName.of;
const line = (text: string, x = 72, y = 700) => `BT /F1 14 Tf ${x} ${y} Td (${text}) Tj ET`;
const NEIGHBOUR = line('visible neighbour words', 72, 600);
const box = (x: number, y: number, width: number, height: number) => ({ x, y: 792 - y - height, width, height });
const AROUND = box(60, 700, 200, 20);
const redactAt = (rects: Array<{ x: number; y: number; width: number; height: number }>, page = 0): EditOperation => ({ kind: 'redact', areas: [{ page, rects }] });

async function modify(bytes: Uint8Array, change: (doc: PDFDocument) => void | Promise<void>): Promise<Uint8Array> {
  const doc = await PDFDocument.load(bytes);
  await change(doc);
  return doc.save({ useObjectStreams: false });
}
const recoverable = (bytes: Uint8Array): boolean => `${fileText(bytes)}${carvedText(bytes)}`.toLowerCase().includes(SECRET.toLowerCase()) || extractedText(bytes).replace(/\s+/g, '').toLowerCase().includes(SECRET.toLowerCase());

async function safely(bytes: Uint8Array, op: EditOperation, where: string, mustRedact = false): Promise<'refused' | 'redacted'> {
  assert.ok(recoverable(bytes), `${where}: the test is meaningless unless the secret is recoverable from the input`);
  let out: Uint8Array;
  try {
    out = (await applyOperation(bytes, op)).bytes;
  } catch (error) {
    assert.ok(!mustRedact, `${where}: expected the redaction to go through, but it was refused: ${(error as Error).message}`);
    return 'refused';
  }
  await assertUnrecoverable(out, SECRET, where);
  return 'redacted';
}

const fontsOf = (doc: PDFDocument) => doc.getPage(0).node.Resources()!.get(N('Font')) as PDFDict;

describe('adversarial redaction: nested form objects', () => {
  /** Page -> Fm1 -> Fm2, where the secret is drawn by the innermost form. */
  const nested = async (innerBox = [0, -5, 120, 15], outerBox = [0, -5, 200, 40]) =>
    modify(await buildPdf([{ content: `q 1 0 0 1 72 700 cm /Fm1 Do Q\n${NEIGHBOUR}`, fonts: [helvetica()] }]), (doc) => {
      const ctx = doc.context;
      const fm2 = ctx.register(ctx.stream(latin1(`BT /F1 14 Tf 0 0 Td (${SECRET}) Tj ET`), { Type: 'XObject', Subtype: 'Form', BBox: innerBox, Resources: ctx.obj({ Font: fontsOf(doc) }) }));
      const fm1 = ctx.register(ctx.stream(latin1('q 1 0 0 1 0 0 cm /Fm2 Do Q'), { Type: 'XObject', Subtype: 'Form', BBox: outerBox, Resources: ctx.obj({ XObject: ctx.obj({ Fm2: fm2 }) }) }));
      doc.getPage(0).node.Resources()!.set(N('XObject'), ctx.obj({ Fm1: fm1 }));
    });

  it('the whole nested form lies under the marked area: it is removed together with what it draws', async () => {
    assert.equal(await safely(await nested(), redactAt([box(60, 690, 260, 50)]), 'nested form, whole', true), 'redacted');
  });
  it('the marked area covers only part of the nested form: refused or cleanly removed', async () => {
    await safely(await nested(), redactAt([box(60, 700, 40, 20)]), 'nested form, partly');
  });
  it('three levels deep', async () => {
    const bytes = await modify(await nested(), (doc) => {
      const ctx = doc.context;
      const res = doc.getPage(0).node.Resources()!;
      const fm1 = (res.get(N('XObject')) as PDFDict).get(N('Fm1')) as PDFRef;
      const fm0 = ctx.register(ctx.stream(latin1('/Fm1 Do'), { Type: 'XObject', Subtype: 'Form', BBox: [0, -5, 200, 40], Resources: ctx.obj({ XObject: ctx.obj({ Fm1: fm1 }) }) }));
      res.set(N('XObject'), ctx.obj({ Fm0: fm0 }));
      doc.getPage(0).node.set(N('Contents'), ctx.register(ctx.flateStream(latin1(`q 1 0 0 1 72 700 cm /Fm0 Do Q\n${NEIGHBOUR}`))));
    });
    await safely(bytes, redactAt([box(60, 690, 260, 50)]), 'three levels deep', false);
  });
  it('marking only the neighbour: the unmarked nested form is left alone and still shows its text', async () => {
    const out = (await applyOperation(await nested(), redactAt([box(60, 590, 200, 30)]))).bytes;
    assert.ok(extractedText(out).includes(SECRET));
    assert.ok(!extractedText(out).includes('neighbour'));
  });
  it('a form whose resources are shared with the page: nothing is left through the shared font', async () => {
    const bytes = await modify(await buildPdf([{ content: `q 1 0 0 1 72 700 cm /Fm1 Do Q`, fonts: [helvetica()] }]), (doc) => {
      const ctx = doc.context;
      const fm = ctx.register(ctx.stream(latin1(`BT /F1 14 Tf 0 0 Td (${SECRET}) Tj ET`), { Type: 'XObject', Subtype: 'Form', BBox: [0, -5, 120, 15], Resources: doc.getPage(0).node.Resources()! }));
      doc.getPage(0).node.Resources()!.set(N('XObject'), ctx.obj({ Fm1: fm }));
    });
    await safely(bytes, redactAt([box(60, 690, 260, 50)]), 'form sharing page resources');
  });
});

describe('adversarial redaction: resources and content shared between pages', () => {
  it('two pages share one content stream and one resource dictionary: the marked page is clean, the other keeps its text', async () => {
    const bytes = await modify(await buildPdf([{ content: `${line(SECRET)}\n${NEIGHBOUR}`, fonts: [helvetica()] }, { content: 'BT ET', fonts: [helvetica()] }]), (doc) => {
      const [p0, p1] = [doc.getPage(0).node, doc.getPage(1).node];
      p1.set(N('Contents'), p0.get(N('Contents'))!);
      p1.set(N('Resources'), p0.get(N('Resources'))!);
    });
    assert.ok(extractedText(bytes, 2).includes(SECRET), 'the second page really shows the secret before');
    let out: Uint8Array;
    try {
      out = (await applyOperation(bytes, redactAt([AROUND]))).bytes;
    } catch {
      return; // refusing is safe
    }
    assert.ok(!extractedText(out, 1).includes(SECRET), 'the marked page is clean');
    assert.ok(extractedText(out, 2).includes(SECRET), 'the unmarked page was not damaged by the edit of the shared stream');
  });
  it('a font shared by two pages is not damaged for the other page', async () => {
    const two = await buildPdf([
      { content: `${line(SECRET)}\n${NEIGHBOUR}`, fonts: [helvetica()] },
      { content: line('second page text'), fonts: [helvetica()] },
    ]);
    const bytes = await modify(two, (doc) => {
      doc.getPage(1).node.Resources()!.set(N('Font'), fontsOf(doc));
    });
    const out = (await applyOperation(bytes, redactAt([AROUND]))).bytes;
    assert.ok(!extractedText(out, 1).includes(SECRET));
    assert.ok(extractedText(out, 2).includes('second page text'));
  });
  it('a form object used by two pages: the marked page is clean and the other keeps the drawing', async () => {
    const bytes = await modify(await buildPdf([{ content: 'q 1 0 0 1 72 700 cm /Fm1 Do Q', fonts: [helvetica()] }, { content: 'q 1 0 0 1 72 700 cm /Fm1 Do Q', fonts: [helvetica()] }]), (doc) => {
      const ctx = doc.context;
      const fm = ctx.register(ctx.stream(latin1(`BT /F1 14 Tf 0 0 Td (${SECRET}) Tj ET`), { Type: 'XObject', Subtype: 'Form', BBox: [0, -5, 120, 15], Resources: ctx.obj({ Font: fontsOf(doc) }) }));
      for (const i of [0, 1]) doc.getPage(i).node.Resources()!.set(N('XObject'), ctx.obj({ Fm1: fm }));
    });
    let out: Uint8Array;
    try {
      out = (await applyOperation(bytes, redactAt([box(60, 690, 260, 50)]))).bytes;
    } catch {
      return;
    }
    assert.ok(!extractedText(out, 1).includes(SECRET));
    assert.ok(extractedText(out, 2).includes(SECRET), 'the other page still shows its drawing');
  });
});

describe('adversarial redaction: hidden content', () => {
  const base = (content: string) => buildPdf([{ content: `${content}\n${NEIGHBOUR}`, fonts: [helvetica()] }]);
  it('invisible text (render mode 3, as left by OCR) under the area', async () => {
    assert.equal(await safely(await base(`BT /F1 14 Tf 3 Tr 72 700 Td (${SECRET}) Tj ET`), redactAt([AROUND]), 'invisible text', true), 'redacted');
  });
  it('text clipped away so that nothing shows, under the area', async () => {
    await safely(await base(`q 0 0 1 1 re W n BT /F1 14 Tf 72 700 Td (${SECRET}) Tj ET Q`), redactAt([AROUND]), 'clipped text');
  });
  it('text drawn in white under the area', async () => {
    assert.equal(await safely(await base(`q 1 g BT /F1 14 Tf 72 700 Td (${SECRET}) Tj ET Q`), redactAt([AROUND]), 'white text', true), 'redacted');
  });
  it('text of size zero or scaled to nothing under the area', async () => {
    await safely(await base(`BT /F1 0 Tf 72 700 Td (${SECRET}) Tj ET`), redactAt([AROUND]), 'zero-size text');
    await safely(await base(`BT /F1 14 Tf 0 Tw 0.0001 Tz 72 700 Td (${SECRET}) Tj ET`), redactAt([AROUND]), 'zero-scale text');
  });
  it('text in a marked-content section on a layer that is switched off', async () => {
    const bytes = await modify(await base(`/OC /MC0 BDC ${line(SECRET)} EMC`), (doc) => {
      const ctx = doc.context;
      const ocg = ctx.register(ctx.obj({ Type: 'OCG', Name: 'hidden layer' }));
      doc.getPage(0).node.Resources()!.set(N('Properties'), ctx.obj({ MC0: ocg }));
      doc.catalog.set(N('OCProperties'), ctx.obj({ OCGs: [ocg], D: { OFF: [ocg] } }));
    });
    assert.ok(!extractedText(bytes).includes(SECRET), 'hidden before already: invisible to text extraction');
    assert.equal(await safely(bytes, redactAt([AROUND]), 'hidden layer', true), 'redacted');
  });
  it('text at the same place in two separate content streams of the page', async () => {
    const bytes = await buildPdf([{ content: [line(SECRET), line(SECRET), NEIGHBOUR], fonts: [helvetica()] }]);
    assert.equal(await safely(bytes, redactAt([AROUND]), 'several streams', true), 'redacted');
  });
  it('text split across two content streams in the middle of an operation sequence', async () => {
    const bytes = await buildPdf([{ content: [`BT /F1 14 Tf 72 700 Td (QUOKKA`, `HAT73) Tj ET`, NEIGHBOUR].map((s, i) => (i === 0 ? s : ` ${s}`)), fonts: [helvetica()] }]);
    await safely(bytes, redactAt([AROUND]), 'split stream');
  });
});

describe('adversarial redaction: earlier revisions and deleted information', () => {
  /** A classic-xref file whose live page shows only the neighbour, while the first revision still holds the secret. */
  async function deletedInRevision(): Promise<Uint8Array> {
    const first = await buildPdf([{ content: `${line(SECRET)}\n${NEIGHBOUR}`, fonts: [helvetica()] }]);
    const doc = await PDFDocument.load(first);
    const contents = doc.getPage(0).node.get(N('Contents')) as PDFRef;
    const stream = latin1(NEIGHBOUR);
    return appendRevision(first, [{ num: contents.objectNumber, body: `<< /Length ${stream.length} >>`, stream }]);
  }
  it('the live page no longer shows the secret, but an earlier revision of the file does: any edit drops the history', async () => {
    const bytes = await deletedInRevision();
    assert.ok(!extractedText(bytes).includes(SECRET), 'the live document does not show it');
    assert.ok(carvedText(bytes).includes(SECRET), 'the file still holds it in the earlier revision (found by carving the raw streams)');
    const out = (await applyOperation(bytes, redactAt([box(60, 600, 250, 20)]))).bytes;
    await assertUnrecoverable(out, SECRET, 'earlier revision');
  });
  it('the secret is live and also in an earlier revision: both are gone', async () => {
    const first = await buildPdf([{ content: `${line(SECRET)}\n${NEIGHBOUR}`, fonts: [helvetica()] }]);
    const doc = await PDFDocument.load(first);
    const contents = doc.getPage(0).node.get(N('Contents')) as PDFRef;
    const stream = latin1(`${line(SECRET)}\n${NEIGHBOUR}\n0 0 1 rg`);
    const bytes = appendRevision(first, [{ num: contents.objectNumber, body: `<< /Length ${stream.length} >>`, stream }]);
    assert.equal(await safely(bytes, redactAt([AROUND]), 'live and in history', true), 'redacted');
  });
  it('an annotation deleted in a later revision (its object is still in the file)', async () => {
    const first = await modify(await buildPdf([{ content: NEIGHBOUR, fonts: [helvetica()] }]), (doc) => {
      const ctx = doc.context;
      const annot = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Text', Rect: [300, 700, 320, 720], Contents: `note about ${SECRET}`.replace(/./g, (c) => c) }));
      doc.getPage(0).node.set(N('Annots'), ctx.obj([annot]));
    });
    const doc = await PDFDocument.load(first);
    const page = doc.getPage(0);
    const bytes = appendRevision(first, [{ num: page.ref.objectNumber, body: (() => { const d = page.node.clone(); d.delete(N('Annots')); return d.toString(); })() }]);
    assert.ok(carvedText(bytes).includes(SECRET));
    const out = (await applyOperation(bytes, redactAt([box(60, 600, 250, 20)]))).bytes;
    await assertUnrecoverable(out, SECRET, 'deleted annotation');
  });
  it('an object stream and a cross-reference stream hold an old copy (file saved with object streams, then edited)', async () => {
    const doc = await PDFDocument.load(await buildPdf([{ content: `${line(SECRET)}\n${NEIGHBOUR}`, fonts: [helvetica()] }]));
    doc.setTitle(`draft about ${SECRET}`);
    const packed = await doc.save({ useObjectStreams: true });
    assert.equal(await safely(packed, redactAt([AROUND]), 'object streams with title', false) !== undefined, true);
  });
  it('the output is a single revision: one end-of-file marker, no previous cross-reference section', async () => {
    const bytes = await deletedInRevision();
    const out = (await applyOperation(bytes, redactAt([box(60, 600, 250, 20)]))).bytes;
    const text = Buffer.from(out).toString('latin1');
    assert.equal((text.match(/%%EOF/g) ?? []).length, 1);
    assert.ok(!/\/Prev\s+\d+/.test(text));
  });
});
