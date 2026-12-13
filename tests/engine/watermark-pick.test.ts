/**
 * Removing a watermark by clicking it: what a page lists as clickable (exact outlines for turned text, opacity, paint order,
 * forms and what they draw), and removing selected / matching-on-page / matching-in-document, one use or every use of a shared
 * form, through nested forms, with the rest of each page left exactly as it was. Oracle: each document is also built without
 * the watermark; after removal the pages must render identically to that twin, and the words must be gone from the file.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PDFDocument, PDFName, PDFRef, PDFString, StandardFonts } from 'pdf-lib';
import { loadForEdit } from '../../src/engine/edit/analyze';
import { applyOperation } from '../../src/engine/edit/operations';
import { countMarkMatches, listPageMarks, type MarkInfo } from '../../src/engine/edit/watermark-pick';
import { assertValidPdf } from '../support/edit-assertions';
import { differingPixels, renderPages } from '../support/page-render';
import { assertUnrecoverable, extractedText as rawText, fileText } from '../support/recovery';

const N = PDFName.of;
const WM = 'DRAFTCOPY';
/** pdftotext puts turned letters on lines of their own: compare without white space. */
const extractedText = (bytes: Uint8Array, page?: number): string => rawText(bytes, page).replace(/\s+/g, '');

async function marksOf(bytes: Uint8Array, page = 0): Promise<MarkInfo[]> {
  const { doc } = await loadForEdit(bytes);
  const listing = listPageMarks(doc, page);
  assert.equal(listing.problem, null);
  return listing.marks;
}
const find = (marks: MarkInfo[], words: string): MarkInfo => {
  const m = marks.find((x) => x.kind !== 'form' && x.label.includes(words)) ?? marks.find((x) => x.label.includes(words));
  assert.ok(m, `"${words}" is listed: ${marks.map((x) => x.label).join(' | ')}`);
  return m;
};
const inside = (p: [number, number], poly: Array<[number, number]>): boolean => {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i]!;
    const [xj, yj] = poly[j]!;
    if (yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
};
const remove = async (bytes: Uint8Array, page: number, ids: string[], scope: 'selected' | 'page' | 'document', forms: 'instance' | 'all' = 'instance'): Promise<Uint8Array> =>
  (await applyOperation(bytes, { kind: 'remove-objects', page, ids, scope, forms })).bytes;
const sameAs = (a: Uint8Array, b: Uint8Array, pages: number[]): void => {
  const x = renderPages(a);
  const y = renderPages(b);
  for (const i of pages) assert.equal(differingPixels(x[i]!, y[i]!), 0, `page ${i + 1} renders like the twin`);
};

/** Pages with body text and a translucent text watermark at 45° (drawn after the body, so on top). */
async function plain(withMark: boolean[], opts: { rotate?: number; leaky?: boolean } = {}): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const ctx = doc.context;
  const gs = ctx.register(ctx.obj({ Type: 'ExtGState', ca: 0.3 }));
  withMark.forEach((mark, i) => {
    const page = doc.addPage([300, 400]);
    if (opts.rotate) page.setRotation({ type: 'degrees', angle: opts.rotate } as never);
    page.node.set(N('Resources'), ctx.obj({ Font: { F1: font.ref }, ExtGState: { GS0: gs } }));
    const body = `BT /F1 12 Tf 20 200 Td (Body text of page ${i + 1} stays) Tj ET`;
    let wm = '';
    if (mark) wm = opts.leaky ? `/GS0 gs BT /F1 40 Tf 0.7071 0.7071 -0.7071 0.7071 60 80 Tm (${WM}) Tj ET` : `q /GS0 gs 1 0 0 rg BT /F1 40 Tf 0.7071 0.7071 -0.7071 0.7071 60 80 Tm (${WM}) Tj ET Q`;
    // leaky: the watermark block sets the transparency and font that the body (which sets neither) then uses
    else if (opts.leaky) wm = '/GS0 gs BT /F1 40 Tf ET';
    page.node.set(N('Contents'), ctx.register(ctx.flateStream(opts.leaky ? `${wm}\n${body.replace('/F1 12 Tf ', '')}` : `${body}\n${wm}`)));
  });
  return doc.save({ useObjectStreams: false });
}

describe('Direct watermark selection: what a page offers', () => {
  it('lists the turned translucent text with its exact outline, opacity, angle and paint order', async () => {
    const marks = await marksOf(await plain([true]));
    const wm = find(marks, WM);
    const body = find(marks, 'Body text');
    assert.equal(wm.kind, 'text');
    assert.equal(wm.angle, 45);
    assert.equal(wm.opacity, 0.3);
    assert.ok(wm.removable);
    assert.ok(wm.order > body.order, 'the watermark is drawn after the body, so it is on top');
    assert.equal(wm.outline.length, 4);
    // a turned rectangle: its sides are not axis-aligned, and it is much smaller than its bounding box
    const [a, b] = wm.outline as [[number, number], [number, number]];
    assert.ok(Math.abs(a[0] - b[0]) > 5 && Math.abs(a[1] - b[1]) > 5, 'the outline is turned');
    const box = wm.rect.width * wm.rect.height;
    let area = 0;
    for (let i = 0; i < 4; i++) {
      const p = wm.outline[i]!;
      const q = wm.outline[(i + 1) % 4]!;
      area += p[0] * q[1] - q[0] * p[1];
    }
    assert.ok(Math.abs(area) / 2 < box * 0.6, 'the outline covers the text, not its whole bounding box');
    // a corner of the bounding box is outside the turned outline: clicking there must not select it
    assert.ok(!inside([wm.rect.x + 1, wm.rect.y + 1], wm.outline));
  });

  it('follows the page rotation: outlines are on the page as shown', async () => {
    const upright = await marksOf(await plain([true]));
    const turned = await marksOf(await plain([true], { rotate: 90 }));
    const a = find(upright, 'Body text').rect;
    const b = find(turned, 'Body text').rect;
    assert.ok(Math.abs(a.width - b.height) < 0.5 && Math.abs(a.height - b.width) < 0.5, `body text is turned with the page (${JSON.stringify(a)} vs ${JSON.stringify(b)})`);
  });

  it('a page-filling opaque picture (a scan) is offered but cannot be removed, with the reason', async () => {
    const doc = await PDFDocument.create();
    const ctx = doc.context;
    const img = ctx.register(ctx.flateStream(new Uint8Array(4 * 4 * 3).fill(200), { Type: 'XObject', Subtype: 'Image', Width: 4, Height: 4, ColorSpace: 'DeviceRGB', BitsPerComponent: 8 } as never));
    const page = doc.addPage([300, 400]);
    page.node.set(N('Resources'), ctx.obj({ XObject: { Scan: img } }));
    page.node.set(N('Contents'), ctx.register(ctx.flateStream('q 300 0 0 400 0 0 cm /Scan Do Q')));
    const marks = await marksOf(await doc.save());
    const scan = marks.find((m) => m.kind === 'image')!;
    assert.equal(scan.removable, false);
    assert.match(scan.reason ?? '', /part of its pixels cannot be removed/);
  });
});

describe('Direct watermark selection: removing', () => {
  it('removes the clicked watermark only: body stays, resources only it used are gone, renders like the twin', async () => {
    const bytes = await plain([true, true]);
    const wm = find(await marksOf(bytes), WM);
    const out = await remove(bytes, 0, [wm.id], 'selected');
    await assertValidPdf(out, 2, 'selected removed');
    sameAs(out, await plain([false, true]), [0, 1]);
    assert.ok(extractedText(out, 2).includes(WM), 'the other page keeps its watermark');
    assert.ok(extractedText(out, 1).includes('Bodytextofpage1stays'));
  });

  it('matching on this page vs throughout the document', async () => {
    const bytes = await plain([true, true, true]);
    const wm = find(await marksOf(bytes, 1), WM);
    const { doc } = await loadForEdit(bytes);
    const counts = countMarkMatches(doc, 1, [wm.id]);
    assert.deepEqual({ onPage: counts.onPage, inDocument: counts.inDocument, pages: counts.documentPages }, { onPage: 1, inDocument: 3, pages: 3 });
    const pageOnly = await remove(bytes, 1, [wm.id], 'page');
    sameAs(pageOnly, await plain([true, false, true]), [0, 1, 2]);
    const all = await remove(bytes, 1, [wm.id], 'document');
    sameAs(all, await plain([false, false, false]), [0, 1, 2]);
    await assertUnrecoverable(all, WM, 'removed throughout the document');
  });

  it('regression (Windows, Merged2): the same mark on a /Rotate 180 page, drawn turned back so it shows at 45° too, matches', async () => {
    // Merged2.pdf page 2 has /Rotate 180 and draws CONFIDENTIAL with -0.7071 -0.7071 0.7071 -0.7071: 225° on the page, 45° on screen
    const build = async (marks: boolean[]): Promise<Uint8Array> => {
      const doc = await PDFDocument.create();
      const font = await doc.embedFont(StandardFonts.Helvetica);
      const ctx = doc.context;
      const gs = ctx.register(ctx.obj({ Type: 'ExtGState', ca: 0.3 }));
      marks.forEach((m, i) => {
        const page = doc.addPage([300, 400]);
        const turned = i === 1;
        if (turned) page.setRotation({ type: 'degrees', angle: 180 } as never);
        page.node.set(N('Resources'), ctx.obj({ Font: { F1: font.ref }, ExtGState: { GS0: gs } }));
        const tm = turned ? '-0.7071 -0.7071 0.7071 -0.7071 240 320' : '0.7071 0.7071 -0.7071 0.7071 60 80';
        const wm = m ? `q /GS0 gs 1 0 0 rg BT /F1 40 Tf ${tm} Tm (${WM}) Tj ET Q` : '';
        page.node.set(N('Contents'), ctx.register(ctx.flateStream(`BT /F1 12 Tf 20 200 Td (Body text of page ${i + 1} stays) Tj ET\n${wm}`)));
      });
      return doc.save({ useObjectStreams: false });
    };
    const bytes = await build([true, true, true]);
    const onTurned = find(await marksOf(bytes, 1), WM);
    assert.equal(onTurned.angle, 45, 'shown at 45° on the turned page');
    const wm = find(await marksOf(bytes, 0), WM);
    const { doc } = await loadForEdit(bytes);
    const counts = countMarkMatches(doc, 0, [wm.id]);
    assert.deepEqual({ inDocument: counts.inDocument, pages: counts.documentPages }, { inDocument: 3, pages: 3 });
    const all = await remove(bytes, 0, [wm.id], 'document');
    sameAs(all, await build([false, false, false]), [0, 1, 2]);
    await assertUnrecoverable(all, WM, 'turned page included');
  });

  it('a watermark whose block sets state the next text uses: only its text is taken out, the body keeps its look', async () => {
    const bytes = await plain([true], { leaky: true });
    const marks = await marksOf(bytes);
    const out = await remove(bytes, 0, [find(marks, WM).id], 'selected');
    await assertValidPdf(out, 1, 'leaky');
    assert.ok(!extractedText(out).includes(WM));
    assert.ok(extractedText(out).includes('Bodytext'));
    sameAs(out, await plain([false], { leaky: true }), [0]);
  });

  it('overlapping objects at one point are all listed, so the reader can choose', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const ctx = doc.context;
    const gs = ctx.register(ctx.obj({ Type: 'ExtGState', ca: 0.3 }));
    const page = doc.addPage([300, 400]);
    page.node.set(N('Resources'), ctx.obj({ Font: { F1: font.ref }, ExtGState: { GS0: gs } }));
    page.node.set(N('Contents'), ctx.register(ctx.flateStream(`q 0.9 0.9 0.9 rg 10 150 280 100 re f Q\nBT /F1 14 Tf 20 200 Td (Underneath words) Tj ET\nq /GS0 gs BT /F1 40 Tf 1 0 0 1 20 190 Tm (${WM}) Tj ET Q`)));
    const marks = await marksOf(await doc.save());
    const here: [number, number] = [40, 400 - 203];
    const hits = marks.filter((m) => inside(here, m.outline)).sort((a, b) => b.order - a.order);
    assert.deepEqual(hits.map((m) => m.kind), ['text', 'text', 'shape']);
    assert.match(hits[0]!.label, new RegExp(WM));
  });
});

/** A template form object drawn on every page: a letterhead and a watermark, optionally one level deeper. */
async function templated(withMark: boolean[], nested = false): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const ctx = doc.context;
  const gs = ctx.register(ctx.obj({ Type: 'ExtGState', ca: 0.3 }));
  const res = { Font: { F1: font.ref }, ExtGState: { GS0: gs } };
  const mark = `q /GS0 gs 1 0 0 rg BT /F1 36 Tf 0.7071 0.7071 -0.7071 0.7071 40 60 Tm (${WM}) Tj ET Q`;
  const form = (content: string, resources: Record<string, unknown>): PDFRef => ctx.register(ctx.flateStream(content, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 300, 400], Resources: ctx.obj(resources as never) } as never));
  const letterhead = 'BT /F1 14 Tf 20 380 Td (Letterhead Company Ltd) Tj ET';
  // one template with and one without the mark, so that the twin of "removed on page 2 only" can be built
  const make = (m: boolean): PDFRef => {
    if (!nested) return form(`${letterhead}\n${m ? mark : ''}`, res);
    const inner = form(`BT /F1 10 Tf 20 20 Td (Inner footer) Tj ET\n${m ? mark : ''}`, res);
    return form(`${letterhead}\nq /In Do Q`, { ...res, XObject: { In: inner } });
  };
  const tplWith = make(true);
  const tplWithout = withMark.every(Boolean) ? null : make(false);
  withMark.forEach((m, i) => {
    const page = doc.addPage([300, 400]);
    page.node.set(N('Resources'), ctx.obj({ Font: { F1: font.ref }, XObject: { Tpl: m ? tplWith : tplWithout! } } as never));
    page.node.set(N('Contents'), ctx.register(ctx.flateStream(`BT /F1 12 Tf 20 300 Td (Body of page ${i + 1}) Tj ET\n/Tpl Do`)));
  });
  return doc.save({ useObjectStreams: false });
}

describe('Direct watermark selection: shared and nested form objects', () => {
  it('inside a shared template: "this place only" copies the form for that page; "every place" changes the form', async () => {
    const bytes = await templated([true, true, true]);
    const marks = await marksOf(bytes, 1);
    const wm = find(marks, WM);
    assert.equal(wm.depth, 1);
    const group = marks.find((m) => m.id === wm.parent)!;
    assert.equal(group.kind, 'form');
    assert.ok(group.note, 'the group warns that it also holds other content');
    const { doc } = await loadForEdit(bytes);
    assert.equal(countMarkMatches(doc, 1, [wm.id]).instances, 3);

    const one = await remove(bytes, 1, [wm.id], 'selected', 'instance');
    await assertValidPdf(one, 3, 'one use');
    sameAs(one, await templated([true, false, true]), [0, 1, 2]);
    assert.ok(extractedText(one, 2).includes('LetterheadCompanyLtd'), 'the letterhead stays where the mark was removed');

    const every = await remove(bytes, 1, [wm.id], 'selected', 'all');
    sameAs(every, await templated([false, false, false]), [0, 1, 2]);
    await assertUnrecoverable(every, WM, 'shared form, every use');
  });

  it('two levels down: one use only copies both forms on the way; every use edits the inner form', async () => {
    const bytes = await templated([true, true], true);
    const wm = find(await marksOf(bytes, 0), WM);
    assert.equal(wm.depth, 2);
    const one = await remove(bytes, 0, [wm.id], 'selected', 'instance');
    await assertValidPdf(one, 2, 'nested one use');
    sameAs(one, await templated([false, true], true), [0, 1]);
    assert.ok(extractedText(one, 1).includes('Innerfooter'));
    const every = await remove(bytes, 0, [wm.id], 'selected', 'all');
    sameAs(every, await templated([false, false], true), [0, 1]);
    assert.ok(!fileText(every).includes(WM));
  });

  it('a whole watermark form drawn on every page: remove one use, or every use (and the form leaves the file)', async () => {
    const build = async (on: boolean[]): Promise<Uint8Array> => {
      const doc = await PDFDocument.create();
      const font = await doc.embedFont(StandardFonts.Helvetica);
      const ctx = doc.context;
      const gs = ctx.register(ctx.obj({ Type: 'ExtGState', ca: 0.3 }));
      const wmForm = ctx.register(ctx.flateStream(`q /GS0 gs BT /F1 36 Tf 0.7071 0.7071 -0.7071 0.7071 40 60 Tm (${WM}) Tj ET Q`, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 300, 400], Resources: ctx.obj({ Font: { F1: font.ref }, ExtGState: { GS0: gs } }) } as never));
      on.forEach((m, i) => {
        const page = doc.addPage([300, 400]);
        page.node.set(N('Resources'), ctx.obj({ Font: { F1: font.ref }, XObject: { W: wmForm } } as never));
        page.node.set(N('Contents'), ctx.register(ctx.flateStream(`BT /F1 12 Tf 20 300 Td (Body of page ${i + 1}) Tj ET\n${m ? 'q /W Do Q' : ''}`)));
      });
      return doc.save({ useObjectStreams: false });
    };
    const bytes = await build([true, true, true]);
    const group = (await marksOf(bytes, 0)).find((m) => m.kind === 'form')!;
    assert.match(group.label, new RegExp(WM));
    const one = await remove(bytes, 0, [group.id], 'selected', 'instance');
    sameAs(one, await build([false, true, true]), [0, 1, 2]);
    const every = await remove(bytes, 0, [group.id], 'selected', 'all');
    sameAs(every, await build([false, false, false]), [0, 1, 2]);
    await assertUnrecoverable(every, WM, 'whole form, every use');
  });

  it('annotations: a watermark annotation is clickable and removed with its appearance; other annotations stay', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const ctx = doc.context;
    const ap = ctx.register(ctx.flateStream(`BT /F1 30 Tf 10 10 Td (${WM}) Tj ET`, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 200, 50], Resources: ctx.obj({ Font: { F1: font.ref } }) } as never));
    const page = doc.addPage([300, 400]);
    page.node.set(N('Annots'), ctx.obj([ctx.obj({ Type: 'Annot', Subtype: 'Watermark', Rect: [20, 100, 220, 150], AP: { N: ap } } as never), ctx.obj({ Type: 'Annot', Subtype: 'Text', Rect: [250, 350, 270, 370], Contents: PDFString.of('a note') } as never)]));
    page.node.set(N('Contents'), ctx.register(ctx.flateStream('')));
    const bytes = await doc.save({ useObjectStreams: false });
    const marks = await marksOf(bytes);
    const w = marks.find((m) => m.kind === 'annotation' && m.marked)!;
    assert.ok(w);
    const out = await remove(bytes, 0, [w.id], 'selected');
    const after = await marksOf(out);
    assert.deepEqual(after.filter((m) => m.kind === 'annotation').map((m) => m.label), ['text annotation “a note”']);
    assert.ok(!fileText(out).includes(WM));
  });
});
