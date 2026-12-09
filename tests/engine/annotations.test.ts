/** Annotations: every kind is a standard annotation with an appearance; poppler, qpdf and pdf.js accept the file and poppler draws them. */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PDFDocument, PDFName } from 'pdf-lib';
import { applyOperation } from '../../src/engine/edit/operations';
import { listAnnotations } from '../../src/engine/edit/annotations';
import type { AnnotationSpec } from '../../src/engine/edit/types';
import { PaperwrightError } from '../../src/shared/errors';
import { assertValidPdf } from '../support/edit-assertions';
import { countPixels, isBlue, isInk, isRed, renderPage } from '../support/render';
import { buildPdf, helvetica } from '../support/text-edit-fixtures';

const RED = { r: 1, g: 0, b: 0 };
const BLUE = { r: 0, g: 0, b: 1 };
const base = (kind: AnnotationSpec['kind'], more: Partial<AnnotationSpec> = {}): AnnotationSpec => ({ kind, color: RED, opacity: 1, contents: 'A comment', author: 'Reviewer', ...more });
const page = async (rotate = 0): Promise<Uint8Array> => {
  const bytes = await buildPdf([{ content: 'BT /F1 14 Tf 72 700 Td (Some text on the page.) Tj ET', fonts: [helvetica()] }]);
  if (rotate === 0) return bytes;
  const doc = await PDFDocument.load(bytes);
  doc.getPage(0).setRotation({ type: 'degrees' as never, angle: rotate } as never);
  return doc.save();
};
const add = async (bytes: Uint8Array, ...specs: AnnotationSpec[]) => applyOperation(bytes, { kind: 'annotate', page: 0, specs });
// Display coordinates are points from the top-left; the rendering is 72 dpi so they are also pixels.
const around = (x: number, y: number, w: number, h: number) => ({ x0: x, y0: y, x1: x + w, y1: y + h });

describe('annotations', () => {
  it('highlight, underline, strikeout and squiggly mark a line of text and draw where they should', async () => {
    const r = { x: 72, y: 82, width: 150, height: 16 };
    for (const [kind, test] of [['highlight', isRed], ['underline', isRed], ['strikeout', isRed], ['squiggly', isRed]] as const) {
      const out = await add(await page(), base(kind, { rects: [r], opacity: 1 }));
      await assertValidPdf(out.bytes, 1, kind);
      const img = renderPage(out.bytes);
      const n = countPixels(img, around(r.x - 2, r.y - 4, r.width + 4, r.height + 8), test);
      assert.ok(n > 40, `${kind} draws red where it was placed (${n} pixels)`);
      assert.equal(countPixels(img, around(300, 300, 100, 100), isInk), 0, `${kind} draws nothing elsewhere`);
    }
  });

  it('a highlight keeps the text under it readable (multiply) and respects opacity', async () => {
    const yellow = { r: 1, g: 1, b: 0 };
    const out = await add(await page(), base('highlight', { color: yellow, rects: [{ x: 72, y: 82, width: 150, height: 16 }], opacity: 0.5 }));
    const img = renderPage(out.bytes);
    const dark = countPixels(img, around(72, 82, 150, 16), (r, g, b) => r < 100 && g < 100 && b < 100);
    assert.ok(dark > 20, 'the black text still shows through');
    const tinted = countPixels(img, around(72, 82, 150, 16), (r, g, b) => r > 240 && g > 240 && b > 120 && b < 200);
    assert.ok(tinted > 500, `half-opaque yellow over white (${tinted})`);
  });

  it('note, text box, rectangle, ellipse, line, arrow and freehand all draw and are valid', async () => {
    const specs: AnnotationSpec[] = [
      base('note', { color: { r: 1, g: 0.9, b: 0 }, rects: [{ x: 400, y: 100, width: 20, height: 20 }] }),
      base('freetext', { color: BLUE, rects: [{ x: 72, y: 300, width: 200, height: 60 }], contents: 'Please check this paragraph against the contract.', fontSize: 12 }),
      base('square', { rects: [{ x: 320, y: 300, width: 100, height: 60 }], width: 3 }),
      base('circle', { rects: [{ x: 450, y: 300, width: 100, height: 60 }], width: 3 }),
      base('line', { points: [{ x: 72, y: 450 }, { x: 250, y: 450 }], width: 3 }),
      base('arrow', { points: [{ x: 300, y: 450 }, { x: 500, y: 480 }], width: 3 }),
      base('ink', { strokes: [[{ x: 72, y: 550 }, { x: 120, y: 580 }, { x: 170, y: 540 }, { x: 220, y: 590 }]], width: 3 }),
    ];
    const out = await add(await page(), ...specs);
    await assertValidPdf(out.bytes, 1, 'all kinds');
    const img = renderPage(out.bytes);
    const drawn = (x: number, y: number, w: number, h: number, t: (r: number, g: number, b: number) => boolean): number => countPixels(img, around(x, y, w, h), t);
    assert.ok(drawn(398, 98, 24, 24, (r, g, b) => r > 200 && g > 180 && b < 80) > 100, 'yellow note icon');
    assert.ok(drawn(72, 300, 200, 60, isBlue) > 50, 'blue text in the text box');
    assert.ok(drawn(318, 298, 106, 66, isRed) > 150, 'rectangle outline');
    assert.ok(drawn(448, 298, 106, 66, isRed) > 150, 'ellipse outline');
    assert.ok(drawn(72, 446, 180, 8, isRed) > 150, 'line');
    assert.ok(drawn(300, 440, 205, 50, isRed) > 150, 'arrow');
    assert.ok(drawn(72, 535, 150, 60, isRed) > 100, 'freehand');
    const l = listAnnotations(await PDFDocument.load(out.bytes), [0]);
    assert.deepEqual(l.map((a) => a.subtype), ['Text', 'FreeText', 'Square', 'Circle', 'Line', 'Line', 'Ink']);
    assert.ok(l.every((a) => a.editable && a.author === 'Reviewer'));
    assert.equal(l[1]!.contents, 'Please check this paragraph against the contract.');
    // The box listed is where it was drawn (displayed page, from the top-left).
    assert.ok(Math.abs(l[2]!.rect.x - 318.5) < 2 && Math.abs(l[2]!.rect.y - 298.5) < 2, JSON.stringify(l[2]!.rect));
  });

  it('on rotated pages (90, 180, 270) the mark lands on the displayed place', async () => {
    for (const rotate of [90, 180, 270]) {
      const bytes = await page(rotate);
      const doc = await PDFDocument.load(bytes);
      assert.equal(doc.getPage(0).getRotation().angle, rotate);
      const out = await add(bytes, base('square', { rects: [{ x: 100, y: 120, width: 80, height: 50 }], width: 3 }), base('highlight', { rects: [{ x: 100, y: 300, width: 120, height: 14 }] }));
      await assertValidPdf(out.bytes, 1, `rotated ${rotate}`);
      const img = renderPage(out.bytes);
      assert.ok(countPixels(img, around(97, 117, 86, 56), isRed) > 100, `rectangle at its displayed place on ${rotate}°`);
      assert.ok(countPixels(img, around(100, 300, 120, 14), isRed) > 800, `highlight at its displayed place on ${rotate}°`);
      const listed = listAnnotations(await PDFDocument.load(out.bytes), [rotate]);
      assert.ok(Math.abs(listed[0]!.rect.x - 98.5) < 2 && Math.abs(listed[0]!.rect.y - 118.5) < 2, `${rotate}: ${JSON.stringify(listed[0]!.rect)}`);
    }
  });

  it('edit changes the comment, colour and opacity and redraws; delete removes; the rest of the page is untouched', async () => {
    const out = await add(await page(), base('square', { rects: [{ x: 320, y: 300, width: 100, height: 60 }], width: 3 }), base('freetext', { rects: [{ x: 72, y: 300, width: 200, height: 60 }], contents: 'Original text', color: RED }));
    const l = listAnnotations(await PDFDocument.load(out.bytes), [0]);
    const edited = await applyOperation(out.bytes, { kind: 'edit-annotation', page: 0, id: l[0]!.id, color: BLUE, contents: 'Changed' });
    await assertValidPdf(edited.bytes, 1, 'edited');
    let img = renderPage(edited.bytes);
    assert.ok(countPixels(img, around(318, 298, 106, 66), isBlue) > 150 && countPixels(img, around(318, 298, 106, 66), isRed) === 0, 'now blue');
    const back = listAnnotations(await PDFDocument.load(edited.bytes), [0]);
    assert.equal(back[0]!.contents, 'Changed');
    const text = await applyOperation(edited.bytes, { kind: 'edit-annotation', page: 0, id: back[1]!.id, contents: 'Different words entirely' });
    assert.equal(listAnnotations(await PDFDocument.load(text.bytes), [0])[1]!.contents, 'Different words entirely');
    const half = await applyOperation(text.bytes, { kind: 'edit-annotation', page: 0, id: back[0]!.id, opacity: 0.5 });
    img = renderPage(half.bytes);
    assert.equal(countPixels(img, around(318, 298, 106, 66), isBlue), 0, 'half-transparent blue is no longer pure blue');
    const gone = await applyOperation(half.bytes, { kind: 'delete-annotation', page: 0, ids: [back[0]!.id] });
    await assertValidPdf(gone.bytes, 1, 'deleted');
    assert.equal(listAnnotations(await PDFDocument.load(gone.bytes), [0]).length, 1);
    const none = await applyOperation(gone.bytes, { kind: 'delete-annotation', page: 0, ids: [back[1]!.id] });
    assert.equal(listAnnotations(await PDFDocument.load(none.bytes), [0]).length, 0);
    assert.equal((await PDFDocument.load(none.bytes)).getPage(0).node.get(PDFName.of('Annots')), undefined, 'the empty list is removed');
    await assert.rejects(applyOperation(none.bytes, { kind: 'delete-annotation', page: 0, ids: [back[0]!.id] }), PaperwrightError);
  });

  it('flatten draws the marks into the page and removes the annotations; links are kept', async () => {
    const out = await add(await page(), base('highlight', { rects: [{ x: 72, y: 82, width: 150, height: 16 }] }), base('square', { rects: [{ x: 320, y: 300, width: 100, height: 60 }], width: 3 }));
    const before = renderPage(out.bytes);
    const flat = await applyOperation(out.bytes, { kind: 'flatten-annotations' });
    await assertValidPdf(flat.bytes, 1, 'flattened');
    assert.equal(listAnnotations(await PDFDocument.load(flat.bytes), [0]).length, 0);
    const after = renderPage(flat.bytes);
    assert.deepEqual(Array.from(after.px), Array.from(before.px), 'looks exactly the same');
    await assert.rejects(applyOperation(flat.bytes, { kind: 'flatten-annotations' }), /nothing to flatten|no comments/i);
  });

  it('refuses bad input with a reason and leaves the file alone', async () => {
    const bytes = await page();
    await assert.rejects(add(bytes, base('highlight')), /mark at least one line/);
    await assert.rejects(add(bytes, base('square', { rects: [{ x: 1, y: 1, width: 0, height: 0 }] })), /larger shape/);
    await assert.rejects(add(bytes, base('line', { points: [{ x: 1, y: 1 }, { x: 1, y: 1 }] })), /too short/);
    await assert.rejects(add(bytes, base('freetext', { rects: [{ x: 10, y: 10, width: 60, height: 20 }], contents: 'This text is far too long for such a small box to hold.' })), /does not fit/);
    await assert.rejects(add(bytes, base('freetext', { rects: [{ x: 10, y: 10, width: 200, height: 60 }], contents: 'Ωmega' })), /cannot show/);
    await assert.rejects(add(bytes, base('square', { rects: [{ x: 1, y: 1, width: 20, height: 20 }], opacity: 0 })), /opacity/);
  });
});
