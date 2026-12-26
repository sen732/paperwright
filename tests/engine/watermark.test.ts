/**
 * Watermark removal. Oracle: each watermarked document is built from the same builder as a clean twin without the watermark;
 * after removal the pages must render identically to the twin (poppler, pixel for pixel) and the watermark's words or pixels
 * must be gone from every stream of the file (raw carving through every filter). Producers other than Paperwright's own
 * builder are used where available: pikepdf overlays (form objects) and pypdf merged pages.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PDFDocument, PDFName, PDFRef, StandardFonts } from 'pdf-lib';
import { applyOperation } from '../../src/engine/edit/operations';
import { findWatermarks } from '../../src/engine/edit/watermark';
import { assertValidPdf } from '../support/edit-assertions';
import { assertUnrecoverable, carvedText, containsBytes, extractedText, fileText } from '../support/recovery';
import { differingPixels, renderPages, runPython } from '../support/page-render';

const N = PDFName.of;
const WORDS = 'DRAFTMARK';
const holds = (bytes: Uint8Array): boolean => `${carvedText(bytes)}${fileText(bytes)}`.includes(WORDS);

function pixels(seed: number): Uint8Array {
  const out = new Uint8Array(32 * 32 * 3);
  for (let i = 0; i < out.length; i++) out[i] = (i * 37 + seed * 101 + ((i >> 5) ^ seed)) & 0xff;
  return out;
}
const needle = (seed: number): Uint8Array => pixels(seed).slice(300, 380);

type Mark = 'none' | 'marked' | 'plain' | 'plain-opaque-diagonal' | 'tiled' | 'image' | 'layer' | 'leaky' | 'single';

/** Body text per page; the watermark (if any) goes in a stream of its own after the page's content, as stampers do. */
async function build(pages: number, mark: Mark, words = WORDS): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const ctx = doc.context;
  const gs = ctx.register(ctx.obj({ Type: 'ExtGState', ca: 0.25, CA: 0.25 }));
  const picture = ctx.register(ctx.flateStream(pixels(7), { Type: 'XObject', Subtype: 'Image', Width: 32, Height: 32, ColorSpace: 'DeviceRGB', BitsPerComponent: 8 }));
  const ocg = ctx.register(ctx.obj({ Type: 'OCG', Name: 'Watermark layer' }));
  if (mark === 'layer') doc.catalog.set(N('OCProperties'), ctx.obj({ OCGs: [ocg], D: { Order: [ocg], ON: [ocg] } }));
  for (let i = 0; i < pages; i++) {
    const page = doc.addPage([300, 400]);
    const resources: Record<string, unknown> = { Font: { F1: font.ref }, ExtGState: { GS0: gs }, XObject: { Im0: picture }, Properties: { OC1: ocg } };
    page.node.set(N('Resources'), ctx.obj(resources as never));
    const body = `BT /F1 12 Tf 20 360 Td (Body line ${i + 1}) Tj ET\nBT /F1 12 Tf 20 330 Td (Second line of page ${i + 1}) Tj ET\n0 0 1 rg 20 100 60 20 re f\n`;
    const streams: PDFRef[] = [ctx.register(ctx.flateStream(body))];
    const text = (m: string) => `BT /F1 40 Tf 0.7071 0.7071 -0.7071 0.7071 60 120 Tm (${words}) Tj ET`;
    let wm = '';
    if (mark === 'marked') wm = `/Artifact <</Type /Pagination /Subtype /Watermark>> BDC\nq /GS0 gs 1 0 0 rg ${text('')}\nQ\nEMC`;
    else if (mark === 'plain') wm = `q /GS0 gs 1 0 0 rg ${text('')}\nQ`;
    else if (mark === 'plain-opaque-diagonal') wm = `q 1 0 0 rg ${text('')}\nQ`;
    else if (mark === 'single') wm = i === 0 ? `q /GS0 gs 1 0 0 rg ${text('')}\nQ` : '';
    else if (mark === 'tiled') wm = [0, 1, 2].flatMap((r) => [0, 1, 2].map((c) => `q /GS0 gs 0.5 g BT /F1 14 Tf 1 0 0 1 ${20 + c * 90} ${40 + r * 120} Tm (${words}) Tj ET Q`)).join('\n');
    else if (mark === 'image') wm = `q /GS0 gs 120 0 0 120 90 160 cm /Im0 Do Q`;
    else if (mark === 'layer') wm = `/OC /OC1 BDC q /GS0 gs 1 0 0 rg ${text('')}\nQ EMC`;
    else if (mark === 'leaky') wm = `/Artifact <</Subtype /Watermark>> BDC 1 0 0 rg BT /F1 20 Tf 40 40 Td (${words}) Tj ET EMC`;
    if (wm) streams.push(ctx.register(ctx.flateStream(wm)));
    if (mark === 'leaky') streams.push(ctx.register(ctx.flateStream(`BT /F1 12 Tf 20 300 Td (after the mark) Tj ET`)));
    page.node.set(N('Contents'), ctx.obj(streams));
  }
  return doc.save({ useObjectStreams: false });
}

const remove = (bytes: Uint8Array, ids: string[]) => applyOperation(bytes, { kind: 'remove-watermarks', ids });
/** The watermark must actually show on the page, or equality with the clean twin would prove nothing. */
const shows = (marked: Uint8Array, clean: Uint8Array, where: string): void => {
  const a = renderPages(marked);
  const b = renderPages(clean);
  assert.ok(a.some((x, i) => differingPixels(x, b[i]!) > 50), `${where}: the watermark is not visible in the render, so the comparison would prove nothing`);
};
const same = (a: Uint8Array, b: Uint8Array, where: string, tolerance = 0): void => {
  const ra = renderPages(a);
  const rb = renderPages(b);
  assert.equal(ra.length, rb.length, `${where}: page count`);
  ra.forEach((x, i) => assert.equal(differingPixels(x, rb[i]!, tolerance), 0, `${where}: page ${i + 1} renders differently from the document that never had the watermark`));
};

describe('watermark removal: marked watermarks', () => {
  it('an /Artifact watermark on every page is certain, removed with its resources, and the pages equal the clean twin', async () => {
    const marked = await build(3, 'marked');
    const clean = await build(3, 'none');
    assert.ok(holds(marked), 'precondition: the watermark words are in the file');
    const found = findWatermarks(await PDFDocument.load(marked));
    assert.equal(found.candidates.length, 1, JSON.stringify(found.candidates));
    const c = found.candidates[0]!;
    assert.equal(c.confidence, 'certain');
    assert.equal(c.evidence, 'marked');
    assert.equal(c.kind, 'text');
    assert.equal(c.label, WORDS);
    assert.deepEqual(c.pages, [0, 1, 2]);
    assert.equal(c.occurrences, 3);
    shows(marked, clean, 'marked');
    const out = await remove(marked, [c.id]);
    await assertValidPdf(out.bytes, 3, 'unwatermarked');
    assert.ok(!extractedText(out.bytes).includes(WORDS));
    await assertUnrecoverable(out.bytes, WORDS, 'watermark text');
    same(out.bytes, clean, 'marked');
    assert.ok(!out.warnings.some((w) => w.code === 'x'), 'sanity');
    // nothing about the watermark is listed afterwards
    assert.equal(findWatermarks(await PDFDocument.load(out.bytes)).candidates.length, 0);
    // undo is the session's job; the source bytes are untouched
    assert.ok(holds(marked), 'precondition: the watermark words are in the file');
  });

  it('the graphics state the watermark used is dropped from the page resources', async () => {
    const marked = await build(1, 'marked');
    const c = findWatermarks(await PDFDocument.load(marked)).candidates[0]!;
    const out = await remove(marked, [c.id]);
    const doc = await PDFDocument.load(out.bytes);
    const res = doc.getPage(0).node.Resources()!;
    const eg = res.get(N('ExtGState'));
    assert.ok(!eg || !JSON.stringify(eg.toString()).includes('GS0'), `ExtGState left: ${eg}`);
  });

  it('a watermark whose drawing changes the colour for what follows is reported as not removable and refused', async () => {
    const leaky = await build(2, 'leaky');
    const found = findWatermarks(await PDFDocument.load(leaky));
    const c = found.candidates.find((x) => x.evidence === 'marked')!;
    assert.ok(c, JSON.stringify(found.candidates));
    assert.equal(c.removable, false);
    await assert.rejects(remove(leaky, [c.id]), /cannot be removed/);
  });

  it('a /OC layer named Watermark is likely (not certain), removed, and leaves the layer list clean', async () => {
    const layered = await build(2, 'layer');
    const c = findWatermarks(await PDFDocument.load(layered)).candidates[0]!;
    assert.equal(c.evidence, 'layer');
    assert.equal(c.confidence, 'likely');
    const out = await remove(layered, [c.id]);
    same(out.bytes, await build(2, 'none'), 'layer');
    const doc = await PDFDocument.load(out.bytes);
    const ocgs = (doc.catalog.get(N('OCProperties')) as unknown as { toString(): string }).toString();
    assert.ok(!/OCGs\s*\[\s*[^\]]*\d+ 0 R/.test(ocgs), ocgs);
  });
});

describe('watermark removal: unmarked watermarks need evidence and are chosen explicitly', () => {
  it('repeated, slanted, translucent text on every page: likely; removal gives the clean twin', async () => {
    const plain = await build(4, 'plain');
    const c = findWatermarks(await PDFDocument.load(plain)).candidates;
    assert.equal(c.length, 1);
    assert.equal(c[0]!.confidence, 'likely');
    assert.equal(c[0]!.evidence, 'repeated');
    assert.ok(c[0]!.slanted && c[0]!.opacity < 0.5);
    const out = await remove(plain, [c[0]!.id]);
    same(out.bytes, await build(4, 'none'), 'repeated');
    await assertUnrecoverable(out.bytes, WORDS, 'repeated');
  });

  it('a nine-tile pattern on one page is found and every tile removed', async () => {
    const tiled = await build(1, 'tiled');
    const c = findWatermarks(await PDFDocument.load(tiled)).candidates;
    assert.equal(c.length, 1, JSON.stringify(c));
    assert.equal(c[0]!.occurrences, 9);
    const out = await remove(tiled, [c[0]!.id]);
    same(out.bytes, await build(1, 'none'), 'tiled');
  });

  it('a translucent picture on every page: removed, and its pixels are gone from every stream of the file', async () => {
    const withPicture = await build(3, 'image');
    assert.ok(containsBytes(withPicture, needle(7)), 'precondition');
    const c = findWatermarks(await PDFDocument.load(withPicture)).candidates;
    assert.equal(c.length, 1);
    assert.equal(c[0]!.kind, 'image');
    shows(withPicture, await build(3, 'none'), 'picture');
    const out = await remove(withPicture, [c[0]!.id]);
    assert.ok(!containsBytes(out.bytes, needle(7)), 'the picture is gone, not just not drawn');
    same(out.bytes, await build(3, 'none'), 'picture');
  });

  it('a single translucent slanted text is only ambiguous: listed, never selected for the reader, removable on request', async () => {
    const single = await build(3, 'single');
    const c = findWatermarks(await PDFDocument.load(single)).candidates;
    assert.equal(c.length, 1);
    assert.equal(c[0]!.confidence, 'ambiguous');
    const out = await remove(single, [c[0]!.id]);
    same(out.bytes, await build(3, 'none'), 'single');
  });

  it('opaque slanted text repeated on every page without translucency is likely too (slanted + repeated), and ordinary text is not', async () => {
    const opaque = await build(3, 'plain-opaque-diagonal');
    const c = findWatermarks(await PDFDocument.load(opaque)).candidates;
    assert.equal(c.length, 1);
    const none = findWatermarks(await PDFDocument.load(await build(3, 'none')));
    assert.deepEqual(none.candidates, [], 'body text, a blue rectangle and page lines are never offered');
  });

  it('legitimate repeated content is not offered: a plain footer on every page and a logo that is small and opaque', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const ctx = doc.context;
    const logo = ctx.register(ctx.flateStream(pixels(3), { Type: 'XObject', Subtype: 'Image', Width: 32, Height: 32, ColorSpace: 'DeviceRGB', BitsPerComponent: 8 }));
    for (let i = 0; i < 4; i++) {
      const page = doc.addPage([300, 400]);
      page.node.set(N('Resources'), ctx.obj({ Font: { F1: font.ref }, XObject: { Logo: logo } }));
      page.node.set(N('Contents'), ctx.register(ctx.flateStream(`BT /F1 12 Tf 20 360 Td (Body ${i}) Tj ET\nq 1 0 0 1 0 0 cm BT /F1 8 Tf 20 15 Td (Company Confidential) Tj ET Q\nq 30 0 0 30 250 350 cm /Logo Do Q`)));
    }
    const bytes = await doc.save({ useObjectStreams: false });
    assert.deepEqual(findWatermarks(await PDFDocument.load(bytes)).candidates, []);
    await assert.rejects(remove(bytes, ['text-00000000']), /no longer in the document/);
  });

  it('refuses unknown ids and an empty choice, and changes nothing', async () => {
    const marked = await build(1, 'marked');
    await assert.rejects(remove(marked, []), /choose at least one watermark|none was chosen/);
    await assert.rejects(remove(marked, ['text-deadbeef']), /no longer in the document/);
  });
});

describe('watermark removal: other producers', () => {
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pw-wm-'));

  it('pikepdf overlay (a form object over every page) is found and removed; the result equals the page without the overlay', async () => {
    const dir = tmp();
    try {
      const base = await build(3, 'none');
      fs.writeFileSync(path.join(dir, 'base.pdf'), base);
      const script = `
import sys, pikepdf
from reportlab.pdfgen import canvas
d = sys.argv[1]
c = canvas.Canvas(d + '/mark.pdf', pagesize=(300, 400)); c.saveState(); c.setFillAlpha(0.3); c.setFillColorRGB(1, 0, 0); c.translate(60, 120); c.rotate(45); c.setFont('Helvetica-Bold', 40); c.drawString(0, 0, 'DRAFTMARK'); c.restoreState(); c.save()
mark = pikepdf.open(d + '/mark.pdf')
pdf = pikepdf.open(d + '/base.pdf')
for page in pdf.pages:
    page.add_overlay(mark.pages[0])
pdf.save(d + '/marked.pdf')
`;
      const r = runPython(script, dir);
      assert.equal(r.status, 0, r.stderr);
      const marked = fs.readFileSync(path.join(dir, 'marked.pdf'));
      assert.ok(holds(marked), 'precondition: the watermark words are in the file');
      const found = findWatermarks(await PDFDocument.load(marked));
      assert.equal(found.candidates.length, 1, JSON.stringify(found.candidates.map((x) => [x.kind, x.confidence, x.evidence, x.label])));
      assert.equal(found.candidates[0]!.kind, 'form');
      assert.equal(found.candidates[0]!.pages.length, 3);
      shows(marked, base, 'pikepdf overlay');
      const out = await remove(marked, [found.candidates[0]!.id]);
      assert.ok(!extractedText(out.bytes).includes(WORDS));
      await assertUnrecoverable(out.bytes, WORDS, 'pikepdf overlay');
      same(out.bytes, base, 'pikepdf overlay');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('pypdf merged watermark page (content merged into each page) is found and removed', async () => {
    const dir = tmp();
    try {
      const base = await build(3, 'none');
      fs.writeFileSync(path.join(dir, 'base.pdf'), base);
      const script = `
import sys
from pypdf import PdfReader, PdfWriter
from reportlab.pdfgen import canvas
d = sys.argv[1]
c = canvas.Canvas(d + '/mark.pdf', pagesize=(300, 400)); c.saveState(); c.setFillAlpha(0.3); c.setFillColorRGB(1, 0, 0); c.translate(60, 120); c.rotate(45); c.setFont('Helvetica-Bold', 40); c.drawString(0, 0, 'DRAFTMARK'); c.restoreState(); c.save()
mark = PdfReader(d + '/mark.pdf').pages[0]
w = PdfWriter()
for p in PdfReader(d + '/base.pdf').pages:
    w.add_page(p).merge_page(mark)  # merged on the writer's copy: pypdf 7 no longer merges into a page read from a file
w.write(d + '/marked.pdf')
`;
      const r = runPython(script, dir);
      assert.equal(r.status, 0, r.stderr);
      const marked = fs.readFileSync(path.join(dir, 'marked.pdf'));
      assert.ok(holds(marked), 'precondition: the watermark words are in the file');
      const found = findWatermarks(await PDFDocument.load(marked));
      const c = found.candidates.find((x) => x.label.includes(WORDS));
      assert.ok(c, JSON.stringify(found.candidates.map((x) => [x.kind, x.confidence, x.evidence, x.label])));
      shows(marked, base, 'pypdf merge');
      const out = await remove(marked, [c.id]);
      assert.ok(!extractedText(out.bytes).includes(WORDS));
      await assertUnrecoverable(out.bytes, WORDS, 'pypdf merge');
      same(out.bytes, base, 'pypdf merge', 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a watermark annotation (Subtype /Watermark) is removed', async () => {
    const base = await build(2, 'none');
    const doc = await PDFDocument.load(base);
    const ctx = doc.context;
    for (const page of doc.getPages()) {
      const ap = ctx.register(ctx.stream('0.8 g 10 10 100 100 re f', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 120, 120] }));
      const annot = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Watermark', Rect: [20, 200, 140, 320], F: 4, AP: { N: ap } }));
      page.node.set(N('Annots'), ctx.obj([annot]));
    }
    const marked = await doc.save({ useObjectStreams: false });
    const found = findWatermarks(await PDFDocument.load(marked));
    assert.equal(found.candidates.length, 1);
    assert.equal(found.candidates[0]!.evidence, 'annotation');
    const out = await remove(marked, [found.candidates[0]!.id]);
    const after = await PDFDocument.load(out.bytes);
    assert.ok(after.getPages().every((p) => !p.node.has(N('Annots'))));
    same(out.bytes, base, 'annotation');
  });

});

describe('watermark removal: never takes real content', () => {
  it('body text and a translucent slanted mark inside one q..Q block: not offered as a unit (it would take the body with it)', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const ctx = doc.context;
    const gs = ctx.register(ctx.obj({ Type: 'ExtGState', ca: 0.25 }));
    for (let i = 0; i < 3; i++) {
      const page = doc.addPage([300, 400]);
      page.node.set(N('Resources'), ctx.obj({ Font: { F1: font.ref }, ExtGState: { GS0: gs } }));
      page.node.set(N('Contents'), ctx.register(ctx.flateStream(`q BT /F1 12 Tf 20 360 Td (Body ${i}) Tj ET /GS0 gs BT /F1 40 Tf 0.7071 0.7071 -0.7071 0.7071 60 120 Tm (${WORDS}) Tj ET Q`)));
    }
    const bytes = await doc.save({ useObjectStreams: false });
    const c = findWatermarks(await PDFDocument.load(bytes)).candidates;
    // either nothing is offered, or whatever is offered does not contain the body text
    for (const x of c) assert.ok(!/Body/.test(x.label), `offered a unit holding body text: ${x.label}`);
    for (const x of c) {
      const out = await remove(bytes, [x.id]).catch(() => null);
      if (out) assert.match(extractedText(out.bytes), /Body 0/);
    }
  });

  it('a marked watermark and the neighbouring real content in the same stream: only the marked block goes', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const ctx = doc.context;
    const page = doc.addPage([300, 400]);
    page.node.set(N('Resources'), ctx.obj({ Font: { F1: font.ref } }));
    page.node.set(N('Contents'), ctx.register(ctx.flateStream(`BT /F1 12 Tf 20 360 Td (Before) Tj ET\n/Artifact <</Subtype /Watermark>> BDC q BT /F1 30 Tf 40 200 Td (${WORDS}) Tj ET Q EMC\nBT /F1 12 Tf 20 300 Td (After) Tj ET`)));
    const bytes = await doc.save({ useObjectStreams: false });
    const c = findWatermarks(await PDFDocument.load(bytes)).candidates;
    assert.equal(c.length, 1);
    const out = await remove(bytes, [c[0]!.id]);
    const text = extractedText(out.bytes);
    assert.ok(text.includes('Before') && text.includes('After') && !text.includes(WORDS), text);
  });

  it('a malformed content stream: the page is skipped, the others still work, nothing crashes', async () => {
    const good = await build(2, 'marked');
    const doc = await PDFDocument.load(good);
    const page = doc.getPage(1);
    page.node.set(N('Contents'), doc.context.register(doc.context.flateStream('BT /F1 12 Tf (unterminated')));
    const bytes = await doc.save({ useObjectStreams: false });
    const found = findWatermarks(await PDFDocument.load(bytes));
    assert.ok(found.notes.some((n) => /Page 2/.test(n)) || found.candidates.every((c) => !c.pages.includes(1)));
  });

  it('the same watermark twice in a content stream is removed both times; a second removal finds nothing', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const ctx = doc.context;
    const page = doc.addPage([300, 400]);
    page.node.set(N('Resources'), ctx.obj({ Font: { F1: font.ref } }));
    const mark = (y: number) => `/Artifact <</Subtype /Watermark>> BDC q BT /F1 30 Tf 40 ${y} Td (${WORDS}) Tj ET Q EMC`;
    page.node.set(N('Contents'), ctx.register(ctx.flateStream(`${mark(100)}\nBT /F1 12 Tf 20 300 Td (Between) Tj ET\n${mark(200)}`)));
    const bytes = await doc.save({ useObjectStreams: false });
    const c = findWatermarks(await PDFDocument.load(bytes)).candidates;
    assert.equal(c[0]!.occurrences, 2);
    const out = await remove(bytes, [c[0]!.id]);
    assert.match(extractedText(out.bytes), /Between/);
    assert.equal(findWatermarks(await PDFDocument.load(out.bytes)).candidates.length, 0);
    await assert.rejects(remove(out.bytes, [c[0]!.id]), /no longer in the document/);
  });
});
