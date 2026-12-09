/**
 * Redaction security: the redacted words must not be recoverable from the output by text extraction, by reading the decompressed
 * file (plain, hex and UTF-16 forms), after a reopen and save, or from objects other than the page content. Where removal cannot
 * be guaranteed the redaction is refused and the document is unchanged.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFRef, PDFString } from 'pdf-lib';
import { applyOperation } from '../../src/engine/edit/operations';
import type { EditOperation } from '../../src/engine/edit/types';
import { assertUnrecoverable, extractedText } from '../support/recovery';
import { buildPdf, helvetica, latin1 } from '../support/text-edit-fixtures';

const SECRET = 'ZEBRAFISH42';
const N = PDFName.of;
const line = (text: string, x = 72, y = 700) => `BT /F1 14 Tf ${x} ${y} Td (${text}) Tj ET`;
/** The area (displayed points from the top-left) around a line written at (x, baseline y) with the given width. */
const area = (x: number, y: number, width: number, size = 14) => ({ x: x - 1, y: 792 - y - size * 0.3, width: width + 2, height: size * 1.1 });
const redactAt = (page: number, rects: Array<{ x: number; y: number; width: number; height: number }>): EditOperation => ({ kind: 'redact', areas: [{ page, rects }] });
const wide = (n: number) => n * 8.2; // generous width for n characters of 14 pt Helvetica
const SECRET_AREA = area(72, 700, wide(SECRET.length));
const content = (extra = '') => `${line(SECRET)}\n${line('visible neighbour words', 72, 650)}\n${extra}`;

async function modify(bytes: Uint8Array, change: (doc: PDFDocument) => void | Promise<void>): Promise<Uint8Array> {
  const doc = await PDFDocument.load(bytes);
  await change(doc);
  return doc.save({ useObjectStreams: false });
}
const sameBytes = (a: Uint8Array, b: Uint8Array) => Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;

describe('redaction security: page content', () => {
  it('text is unrecoverable from the file, from extraction and after reopen and save', async () => {
    const bytes = await buildPdf([{ content: content(), fonts: [helvetica()] }]);
    const out = await applyOperation(bytes, redactAt(0, [SECRET_AREA]));
    await assertUnrecoverable(out.bytes, SECRET, 'text');
    assert.ok(extractedText(out.bytes).includes('visible neighbour words'));
  });

  it('a content stream shared by two pages: the redacted page loses the text, the other keeps its own copy, and marking both removes it everywhere', async () => {
    const one = await buildPdf([{ content: content(), fonts: [helvetica()] }]);
    const shared = await modify(one, (doc) => {
      const first = doc.getPage(0);
      const second = doc.addPage([612, 792]);
      second.node.set(N('Resources'), first.node.get(N('Resources'))!);
      second.node.set(N('Contents'), first.node.get(N('Contents'))!);
    });
    const only = await applyOperation(shared, redactAt(0, [SECRET_AREA]));
    assert.ok(!extractedText(only.bytes, 1).includes(SECRET), 'page 1 redacted');
    assert.ok(extractedText(only.bytes, 2).includes(SECRET), 'page 2 is not marked and keeps its text');
    const both = await applyOperation(shared, { kind: 'redact', areas: [{ page: 0, rects: [SECRET_AREA] }, { page: 1, rects: [SECRET_AREA] }] });
    await assertUnrecoverable(both.bytes, SECRET, 'shared stream, both pages');
  });

  it('text in an optional-content layer that is switched off is removed too', async () => {
    const hidden = `/OC /Hid BDC ${line(SECRET)} EMC\n${line('visible neighbour words', 72, 650)}`;
    const bytes = await modify(await buildPdf([{ content: hidden, fonts: [helvetica()] }]), (doc) => {
      const ctx = doc.context;
      const ocg = ctx.register(ctx.obj({ Type: 'OCG', Name: 'Hidden layer' }));
      const res = doc.getPage(0).node.Resources()!;
      res.set(N('Properties'), ctx.obj({ Hid: ocg }));
      doc.catalog.set(N('OCProperties'), ctx.obj({ OCGs: [ocg], D: { OFF: [ocg] } }));
    });
    const out = await applyOperation(bytes, redactAt(0, [SECRET_AREA]));
    await assertUnrecoverable(out.bytes, SECRET, 'hidden layer');
  });

  it('invisible text (render mode 3) and text with unusual spacing is removed', async () => {
    const tricky = `BT /F1 14 Tf 3 Tr 72 700 Td (${SECRET}) Tj ET\nBT /F1 14 Tf 0 Tr 2 Tc 5 Tw 72 650 Td [(${SECRET.slice(0, 4)}) -300 (${SECRET.slice(4)})] TJ ET`;
    const bytes = await buildPdf([{ content: tricky, fonts: [helvetica()] }]);
    const out = await applyOperation(bytes, { kind: 'redact', areas: [{ page: 0, rects: [SECRET_AREA, area(72, 650, wide(SECRET.length) + 30)] }] });
    await assertUnrecoverable(out.bytes, SECRET, 'invisible and spaced');
    await assertUnrecoverable(out.bytes, SECRET.slice(0, 4) + SECRET.slice(4), 'joined');
  });
});

describe('redaction security: groups of drawing (form objects) and pictures', () => {
  const formObject = (doc: PDFDocument): PDFRef => {
    const ctx = doc.context;
    const fonts = doc.getPage(0).node.Resources()!.get(N('Font'));
    return ctx.register(ctx.stream(latin1(`BT /F1 14 Tf 0 0 Td (${SECRET}) Tj ET`), { Type: 'XObject', Subtype: 'Form', BBox: [0, -5, 120, 15], Resources: ctx.obj({ Font: fonts as PDFDict }) }));
  };
  const withForm = async (placement: string): Promise<Uint8Array> => {
    const first = await buildPdf([{ content: `${placement}\n${line('visible neighbour words', 72, 650)}`, fonts: [helvetica()] }]);
    return modify(first, (doc) => {
      doc.getPage(0).node.Resources()!.set(N('XObject'), doc.context.obj({ Fm1: formObject(doc) }));
    });
  };

  it('a form object entirely under the area is removed with its text', async () => {
    const bytes = await withForm('q 1 0 0 1 72 700 cm /Fm1 Do Q');
    const out = await applyOperation(bytes, redactAt(0, [{ x: 60, y: 792 - 720, width: 200, height: 40 }]));
    await assertUnrecoverable(out.bytes, SECRET, 'whole form object');
  });

  it('a form object only partly under the area is refused and the document is not changed', async () => {
    const bytes = await withForm('q 1 0 0 1 72 700 cm /Fm1 Do Q');
    await assert.rejects(applyOperation(bytes, redactAt(0, [{ x: 72, y: 792 - 712, width: 40, height: 16 }])), /form object/);
  });

  it('a picture used by two pages is blacked out only on the marked page, and no original of it stays on that page', async () => {
    const png = (await import('../support/fixtures')).encodePng;
    void png;
    const bytes = await buildPdf([{ content: 'q 200 0 0 100 72 600 cm /Im1 Do Q', fonts: [helvetica()], xobjects: { Im1: (doc) => doc.context.register(doc.context.flateStream(new Uint8Array(40 * 20 * 3).fill(200), { Type: 'XObject', Subtype: 'Image', Width: 40, Height: 20, ColorSpace: 'DeviceRGB', BitsPerComponent: 8 })) } }]);
    const two = await modify(bytes, (doc) => {
      const second = doc.addPage([612, 792]);
      second.node.set(N('Resources'), doc.getPage(0).node.get(N('Resources'))!);
      second.node.set(N('Contents'), doc.context.register(doc.context.flateStream(latin1('q 200 0 0 100 72 600 cm /Im1 Do Q'))));
    });
    const out = await applyOperation(two, redactAt(0, [{ x: 100, y: 792 - 660, width: 60, height: 40 }]));
    const doc = await PDFDocument.load(out.bytes);
    const img = (page: number) => {
      const xo = doc.getPage(page).node.Resources()!.lookup(N('XObject'), PDFDict);
      return [...xo.entries()].map(([, v]) => doc.context.lookup(v));
    };
    assert.equal(img(0).length, 1, 'page 1 draws exactly one picture, the redacted copy');
    assert.equal(img(1).length, 1);
    assert.notEqual(img(0)[0], img(1)[0], 'the pages no longer share the picture');
  });
});

describe('redaction security: the same words elsewhere in the document are refused, not left behind', () => {
  const base = () => buildPdf([{ content: content(), fonts: [helvetica()] }]);
  const refused = async (bytes: Uint8Array, where: RegExp): Promise<void> => {
    await assert.rejects(applyOperation(bytes, redactAt(0, [SECRET_AREA])), where);
  };
  it('document information', async () => refused(await modify(await base(), (d) => d.setTitle(`Notes about ${SECRET}`)), /document information/));
  it('XMP metadata', async () =>
    refused(
      await modify(await base(), (d) => {
        const ctx = d.context;
        d.catalog.set(N('Metadata'), ctx.register(ctx.stream(latin1(`<x:xmpmeta><rdf:Description dc:title="${SECRET}"/></x:xmpmeta>`), { Type: 'Metadata', Subtype: 'XML' })));
      }),
      /XMP metadata/,
    ));
  it('a bookmark title', async () =>
    refused(
      await modify(await base(), (d) => {
        const ctx = d.context;
        const item = ctx.register(ctx.obj({ Title: PDFString.of(`See ${SECRET}`), Dest: [d.getPage(0).ref, 'Fit'] }));
        const root = ctx.register(ctx.obj({ Type: 'Outlines', First: item, Last: item, Count: 1 }));
        (ctx.lookup(item) as PDFDict).set(N('Parent'), root);
        d.catalog.set(N('Outlines'), root);
      }),
      /bookmark/,
    ));
  it('a form field value', async () =>
    refused(
      await modify(await base(), (d) => {
        d.getForm().createTextField('f').setText(SECRET);
        d.getForm().getTextField('f').addToPage(d.getPage(0), { x: 300, y: 300, width: 100, height: 20 });
      }),
      /form field|appearance/,
    ));
  it('a comment on another place of the page', async () =>
    refused(
      await modify(await base(), (d) => {
        const ctx = d.context;
        const annot = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Text', Rect: [400, 400, 420, 420], Contents: PDFHexString.fromText(`${SECRET} again`) }));
        d.getPage(0).node.set(N('Annots'), ctx.obj([annot]));
      }),
      /Text comment/,
    ));
  it('replacement text in the tags of the document', async () =>
    refused(
      await modify(await base(), (d) => {
        const ctx = d.context;
        const root = ctx.register(ctx.obj({ Type: 'StructTreeRoot' }));
        const el = ctx.register(ctx.obj({ Type: 'StructElem', S: 'P', P: root, Alt: PDFString.of(SECRET) }));
        (ctx.lookup(root) as PDFDict).set(N('K'), el);
        d.catalog.set(N('StructTreeRoot'), root);
      }),
      /structure/,
    ));
  it('an attached file', async () =>
    refused(
      await modify(await base(), (d) => {
        const ctx = d.context;
        const file = ctx.register(ctx.stream(latin1(`secret list: ${SECRET}`), { Type: 'EmbeddedFile' }));
        const spec = ctx.register(ctx.obj({ Type: 'Filespec', F: PDFString.of('list.txt'), EF: { F: file } }));
        d.catalog.set(N('Names'), ctx.obj({ EmbeddedFiles: { Names: [PDFString.of('list.txt'), spec] } }));
      }),
      /attached file/,
    ));

  it('once the other copy is removed, the redaction goes through and the result is clean', async () => {
    const bytes = await modify(await base(), (d) => d.setTitle(`Notes about ${SECRET}`));
    await assert.rejects(applyOperation(bytes, redactAt(0, [SECRET_AREA])));
    const cleaned = await applyOperation(bytes, { kind: 'sanitize', metadata: true, attachments: false, javascript: false, thumbnails: false, comments: false, bookmarks: false });
    const out = await applyOperation(cleaned.bytes, redactAt(0, [SECRET_AREA]));
    await assertUnrecoverable(out.bytes, SECRET, 'after removing the metadata');
  });
});

describe('redaction security: structures that cannot be proven safe are refused', () => {
  it('a detailed drawing partly under the area is refused; a plain line across it is kept', async () => {
    const outline = 'q 72 700 m 80 710 l 90 700 l 95 705 l 100 700 l 105 712 l 110 700 l 115 708 l 120 700 c 125 701 126 702 127 703 h f Q';
    const bytes = await buildPdf([{ content: `${outline}\n${line('visible neighbour words', 72, 650)}`, fonts: [helvetica()] }]);
    await assert.rejects(applyOperation(bytes, redactAt(0, [{ x: 70, y: 792 - 705, width: 25, height: 20 }])), /detailed drawing/);
    const lineOnly = await buildPdf([{ content: `q 72 705 m 400 705 l S Q\n${line(SECRET)}`, fonts: [helvetica()] }]);
    const out = await applyOperation(lineOnly, redactAt(0, [SECRET_AREA]));
    await assertUnrecoverable(out.bytes, SECRET, 'line across the area');
  });

  it('a page with more drawing objects than can be inspected is refused', async () => {
    const many = Array.from({ length: 4100 }, (_, i) => `${i % 500} ${Math.floor(i / 500) * 5} 3 3 re f`).join('\n');
    const bytes = await buildPdf([{ content: `${line(SECRET)}\n${many}`, fonts: [helvetica()] }]);
    await assert.rejects(applyOperation(bytes, redactAt(0, [SECRET_AREA])), /could not be read safely/);
  });

  it('text tagged with replacement text is refused', async () => {
    const bytes = await buildPdf([{ content: `/Span << /ActualText (${SECRET}) >> BDC ${line(SECRET)} EMC`, fonts: [helvetica()] }]);
    await assert.rejects(applyOperation(bytes, redactAt(0, [SECRET_AREA])), /replacement text/);
  });

  it('an old revision appended to the file does not survive: only the current content is written', async () => {
    const original = await buildPdf([{ content: content(), fonts: [helvetica()] }]);
    // Append a new revision that replaces the page content (the old stream stays in the file as a dead revision).
    const doc = await PDFDocument.load(original);
    const contents = doc.getPage(0).node.get(N('Contents')) as PDFRef;
    const text = Buffer.from(original).toString('latin1');
    const startxref = Number(/startxref\s+(\d+)\s+%%EOF\s*$/.exec(text)![1]);
    const size = Number(/\/Size (\d+)/.exec(text)![1]);
    const body = `${line(SECRET)}\n${line('revised words here', 72, 650)}`;
    const obj = `${contents.objectNumber} 0 obj\n<< /Length ${body.length} >>\nstream\n${body}\nendstream\nendobj\n`;
    const offset = original.length + 1;
    const xref = `xref\n${contents.objectNumber} 1\n${String(offset).padStart(10, '0')} 00000 n \ntrailer\n<< /Size ${size} /Root ${/\/Root (\d+ 0 R)/.exec(text)![1]} /Prev ${startxref} >>\nstartxref\n${offset + obj.length}\n%%EOF\n`;
    const incremental = Buffer.concat([Buffer.from(original), Buffer.from(`\n${obj}${xref}`, 'latin1')]);
    const out = await applyOperation(new Uint8Array(incremental), redactAt(0, [SECRET_AREA]));
    await assertUnrecoverable(out.bytes, SECRET, 'incremental file');
    assert.ok(extractedText(out.bytes).includes('revised words here'));
    assert.ok(!extractedText(out.bytes).includes('visible neighbour words'), 'the dead revision is gone too');
    void PDFArray;
    void sameBytes;
  });
});
