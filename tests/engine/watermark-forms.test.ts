/**
 * Watermarks inside form XObjects: shared forms, forms drawn twice, forms inside forms, forms with a transform, forms that also hold
 * real content, forms without resources of their own, and a form that draws itself. Oracle as in watermark.test.ts: each case is built
 * with and without the watermark; after removal the pages must render identically to the twin and the words must be gone from the file.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PDFDocument, PDFName, PDFRef, StandardFonts } from 'pdf-lib';
import { applyOperation } from '../../src/engine/edit/operations';
import { findWatermarks } from '../../src/engine/edit/watermark';
import { assertValidPdf } from '../support/edit-assertions';
import { differingPixels, renderPages } from '../support/page-render';
import { assertUnrecoverable, carvedText, extractedText, fileText } from '../support/recovery';

const N = PDFName.of;
const WORDS = 'NESTEDMARK';
const holds = (b: Uint8Array): boolean => `${carvedText(b)}${fileText(b)}`.includes(WORDS);

type Layout = 'per-page-form' | 'shared-template' | 'twice' | 'two-levels' | 'matrix' | 'heuristic-shared' | 'real-only' | 'no-resources' | 'self-draw';

const MARKED = `/Artifact <</Type /Pagination /Subtype /Watermark>> BDC q /GS0 gs 1 0 0 rg BT /F1 36 Tf 0.7071 0.7071 -0.7071 0.7071 40 60 Tm (${WORDS}) Tj ET Q EMC`;
const HEURISTIC = `q /GS0 gs 1 0 0 rg BT /F1 36 Tf 0.7071 0.7071 -0.7071 0.7071 40 60 Tm (${WORDS}) Tj ET Q`;

async function build(layout: Layout, withMark: boolean, pages = 3): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const ctx = doc.context;
  const gs = ctx.register(ctx.obj({ Type: 'ExtGState', ca: 0.25 }));
  const res = ctx.obj({ Font: { F1: font.ref }, ExtGState: { GS0: gs } });
  const form = (content: string, extra: Record<string, unknown> = {}, resources: unknown = res): PDFRef =>
    ctx.register(ctx.flateStream(content, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 300, 400], ...(resources ? { Resources: resources } : {}), ...extra } as never));
  const mark = withMark ? MARKED : '';
  const heur = withMark ? HEURISTIC : '';
  const letterhead = 'BT /F1 14 Tf 20 380 Td (Letterhead Company Ltd) Tj ET';
  const shared = layout === 'shared-template' ? form(`${letterhead}\n${mark}`) : layout === 'heuristic-shared' ? form(`${letterhead}\n${heur}`) : layout === 'real-only' ? form(letterhead + '\nBT /F1 12 Tf 20 20 Td (Footer words) Tj ET') : null;
  const inner = layout === 'two-levels' ? form(mark) : null;
  const outer = layout === 'two-levels' ? form(`${letterhead}\nq /Inner Do Q`, {}, ctx.obj({ Font: { F1: font.ref }, XObject: { Inner: inner! } })) : null;
  const matrixForm = layout === 'matrix' ? form(withMark ? `q /GS0 gs 1 0 0 rg BT /F1 36 Tf 1 0 0 1 100 0 Tm (${WORDS}) Tj ET Q` : '', { Matrix: [0.7071, 0.7071, -0.7071, 0.7071, 60, 40] }) : null;
  const noRes = layout === 'no-resources' ? form(withMark ? MARKED : '', {}, null) : null;
  const selfForm = layout === 'self-draw' ? ctx.nextRef() : null;
  if (selfForm) ctx.assign(selfForm, ctx.flateStream(`BT /F1 12 Tf 20 20 Td (loop) Tj ET\n/Me Do`, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 300, 400], Resources: ctx.obj({ Font: { F1: font.ref }, XObject: { Me: selfForm } }) } as never));
  for (let i = 0; i < pages; i++) {
    const page = doc.addPage([300, 400]);
    const body = `BT /F1 12 Tf 20 340 Td (Body of page ${i + 1}) Tj ET`;
    const xo: Record<string, unknown> = {};
    let draw = '';
    switch (layout) {
      case 'per-page-form':
        xo.Fm0 = form(`${body}\n${mark}`);
        draw = '/Fm0 Do';
        break;
      case 'shared-template':
      case 'heuristic-shared':
      case 'real-only':
        xo.Tpl = shared!;
        draw = `${body}\n/Tpl Do`;
        break;
      case 'twice':
        xo.Wm = form(mark ? `q ${mark} Q` : '');
        draw = `${body}\nq 1 0 0 1 0 0 cm /Wm Do Q\nq 0.5 0 0 0.5 150 200 cm /Wm Do Q`;
        break;
      case 'two-levels':
        xo.Outer = outer!;
        draw = `${body}\n/Outer Do`;
        break;
      case 'matrix':
        xo.Mx = matrixForm!;
        draw = `${body}\n/Mx Do`;
        break;
      case 'no-resources':
        xo.Nr = noRes!;
        draw = `${body}\n/Nr Do`;
        break;
      case 'self-draw':
        xo.Me = selfForm!;
        draw = `${body}\n/Me Do`;
        break;
    }
    page.node.set(N('Resources'), ctx.obj({ Font: { F1: font.ref }, ExtGState: { GS0: gs }, XObject: xo as never }));
    page.node.set(N('Contents'), ctx.register(ctx.flateStream(draw)));
  }
  return doc.save({ useObjectStreams: false });
}

const remove = (bytes: Uint8Array, ids: string[]) => applyOperation(bytes, { kind: 'remove-watermarks', ids });
const same = (a: Uint8Array, b: Uint8Array, where: string): void => {
  const ra = renderPages(a);
  const rb = renderPages(b);
  assert.equal(ra.length, rb.length);
  ra.forEach((x, i) => assert.equal(differingPixels(x, rb[i]!), 0, `${where}: page ${i + 1} differs from the document that never had the watermark`));
};
const shows = (marked: Uint8Array, clean: Uint8Array, where: string): void => {
  const a = renderPages(marked);
  const b = renderPages(clean);
  assert.ok(a.some((x, i) => differingPixels(x, b[i]!) > 50), `${where}: the watermark is not visible`);
};

async function roundTrip(layout: Layout, expected: { confidence: string; occurrences?: number; pages?: number }): Promise<{ marked: Uint8Array; out: Uint8Array }> {
  const marked = await build(layout, true);
  const clean = await build(layout, false);
  assert.ok(holds(marked), `${layout}: precondition`);
  shows(marked, clean, layout);
  const found = findWatermarks(await PDFDocument.load(marked));
  assert.equal(found.candidates.length, 1, `${layout}: ${JSON.stringify(found.candidates.map((c) => [c.kind, c.confidence, c.evidence, c.label, c.occurrences]))}`);
  const c = found.candidates[0]!;
  assert.equal(c.confidence, expected.confidence);
  if (expected.occurrences !== undefined) assert.equal(c.occurrences, expected.occurrences);
  if (expected.pages !== undefined) assert.equal(c.pages.length, expected.pages);
  assert.ok(c.label.includes(WORDS), c.label);
  const out = (await remove(marked, [c.id])).bytes;
  await assertValidPdf(out, 3, layout);
  assert.ok(!holds(out), `${layout}: the words are still in the file`);
  await assertUnrecoverable(out, WORDS, layout);
  same(out, clean, layout);
  assert.equal(findWatermarks(await PDFDocument.load(out)).candidates.length, 0, `${layout}: still listed`);
  return { marked, out };
}

describe('watermarks inside form objects', () => {
  it('a marked watermark inside the form that holds each page (body and mark together): certain, only the mark goes', async () => {
    const { out } = await roundTrip('per-page-form', { confidence: 'certain', pages: 3, occurrences: 3 });
    assert.match(extractedText(out), /Body of page 2/);
  });

  it('a shared template form on every page (letterhead and mark): edited once, letterhead kept on all pages', async () => {
    const { marked, out } = await roundTrip('shared-template', { confidence: 'certain', pages: 3 });
    assert.match(extractedText(out), /Letterhead Company Ltd/);
    // one shared form object, not one per page
    const forms = (s: Uint8Array) => (Buffer.from(s).toString('latin1').match(/\/Subtype\s*\/Form/g) ?? []).length;
    assert.equal(forms(out), forms(marked));
  });

  it('the same watermark form drawn twice on a page at different sizes: both go', async () => {
    await roundTrip('twice', { confidence: 'certain', occurrences: 6 });
  });

  it('a form inside a form: the mark in the inner form is found and removed, the outer letterhead stays', async () => {
    const { out } = await roundTrip('two-levels', { confidence: 'certain' });
    assert.match(extractedText(out), /Letterhead Company Ltd/);
  });

  it('a form with its own transform (rotated by /Matrix): the unmarked translucent text inside is found as likely', async () => {
    await roundTrip('matrix', { confidence: 'likely' });
  });

  it('an unmarked translucent slanted text inside a shared template is likely (repeated), removed, the letterhead stays', async () => {
    const { out } = await roundTrip('heuristic-shared', { confidence: 'likely', pages: 3 });
    assert.match(extractedText(out), /Letterhead Company Ltd/);
  });
});

describe('forms are never taken for watermarks just because they repeat', () => {
  it('a shared form with real content (letterhead and footer), upright and opaque, is not offered', async () => {
    const bytes = await build('real-only', false);
    assert.deepEqual(findWatermarks(await PDFDocument.load(bytes)).candidates, []);
    await assert.rejects(remove(bytes, ['form-00000000']), /no longer in the document/);
  });

  it('a form without resources of its own is not searched (it would draw with the page\'s) and the file is untouched', async () => {
    const marked = await build('no-resources', true);
    const found = findWatermarks(await PDFDocument.load(marked));
    assert.equal(found.candidates.length, 0);
    assert.ok(holds(marked));
  });

  it('a form that draws itself neither hangs nor crashes the search', async () => {
    const bytes = await build('self-draw', true);
    const t = Date.now();
    findWatermarks(await PDFDocument.load(bytes));
    assert.ok(Date.now() - t < 10000);
  });
});

describe('legitimate content survives: same words, annotations, and neighbours', () => {
  it('real body text with the very same words, upright and opaque, in its own q..Q block, stays when the faint slanted copy goes', async () => {
    const make = async (withMark: boolean): Promise<Uint8Array> => {
      const doc = await PDFDocument.create();
      const font = await doc.embedFont(StandardFonts.Helvetica);
      const ctx = doc.context;
      const gs = ctx.register(ctx.obj({ Type: 'ExtGState', ca: 0.25 }));
      for (let i = 0; i < 3; i++) {
        const page = doc.addPage([300, 400]);
        page.node.set(N('Resources'), ctx.obj({ Font: { F1: font.ref }, ExtGState: { GS0: gs } }));
        const real = `q BT /F1 12 Tf 20 300 Td (${WORDS}) Tj ET Q`; // a real heading that happens to say the same thing
        const mark = withMark ? `\nq /GS0 gs 1 0 0 rg BT /F1 36 Tf 0.7071 0.7071 -0.7071 0.7071 40 60 Tm (${WORDS}) Tj ET Q` : '';
        page.node.set(N('Contents'), ctx.register(ctx.flateStream(`${real}${mark}`)));
      }
      return doc.save({ useObjectStreams: false });
    };
    const marked = await make(true);
    const clean = await make(false);
    const found = findWatermarks(await PDFDocument.load(marked));
    assert.equal(found.candidates.length, 1, JSON.stringify(found.candidates.map((c) => [c.label, c.occurrences])));
    assert.equal(found.candidates[0]!.occurrences, 3, 'only the faint slanted copies');
    const out = (await remove(marked, [found.candidates[0]!.id])).bytes;
    same(out, clean, 'same words');
    assert.equal((extractedText(out).match(new RegExp(WORDS, 'g')) ?? []).length, 3, 'the three real headings remain');
  });

  it('comments, links, form fields and stamps on the page are untouched by removal and still render the same', async () => {
    const make = async (withMark: boolean): Promise<Uint8Array> => {
      const doc = await PDFDocument.create();
      const font = await doc.embedFont(StandardFonts.Helvetica);
      const ctx = doc.context;
      const gs = ctx.register(ctx.obj({ Type: 'ExtGState', ca: 0.25 }));
      const page = doc.addPage([300, 400]);
      page.node.set(N('Resources'), ctx.obj({ Font: { F1: font.ref }, ExtGState: { GS0: gs } }));
      page.node.set(N('Contents'), ctx.register(ctx.flateStream(`BT /F1 12 Tf 20 340 Td (Body) Tj ET${withMark ? `\n${MARKED}` : ''}`)));
      const ap = ctx.register(ctx.flateStream('1 1 0 rg 0 0 100 20 re f', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 100, 20] } as never));
      const annots = [
        ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Highlight', Rect: [20, 335, 60, 352], QuadPoints: [20, 352, 60, 352, 20, 335, 60, 335], C: [1, 1, 0], F: 4, Contents: 'a comment' })),
        ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [20, 300, 80, 320], Border: [0, 0, 0], A: { S: 'URI', URI: 'https://example.com/' } })),
        ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Stamp', Rect: [150, 300, 250, 320], F: 4, Name: 'Approved', AP: { N: ap } })),
        ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Square', Rect: [20, 100, 100, 150], C: [0, 0, 1], F: 4 })),
      ];
      page.node.set(N('Annots'), ctx.obj(annots));
      return doc.save({ useObjectStreams: false });
    };
    const marked = await make(true);
    const clean = await make(false);
    const c = findWatermarks(await PDFDocument.load(marked)).candidates[0]!;
    const out = (await remove(marked, [c.id])).bytes;
    same(out, clean, 'annotations');
    const kinds = (b: Uint8Array) => fileText(b).match(/\/Subtype\s*\/(Highlight|Link|Stamp|Square|Watermark)/g)?.filter((v, i, a) => a.indexOf(v) === i).sort().join(',');
    assert.equal(kinds(out), kinds(clean));
    assert.match(kinds(out)!, /Highlight.*Link.*Square.*Stamp/);
  });
});
