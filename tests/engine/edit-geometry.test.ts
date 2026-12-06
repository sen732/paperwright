/**
 * Cropping and resizing pages. Results are checked with readers that are not the code that wrote them: pdf.js (visible
 * box, text positions in the displayed page, link rectangles), poppler's pdfinfo (the boxes as stored), and qpdf.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PDFArray, PDFDocument, PDFName, PDFNumber } from 'pdf-lib';
import { applyOperation } from '../../src/engine/edit/operations';
import { EditSession } from '../../src/engine/edit/session';
import type { EditOperation } from '../../src/engine/edit/types';
import { createNodePdfEngine } from '../../src/engine/node/node-engine';
import { PaperwrightError } from '../../src/shared/errors';
import { assertValidPdf } from '../support/edit-assertions';
import { requireTool } from '../support/tools';
import { lineText, makeTextBlockPdf } from '../support/text-fixtures';

const engine = createNodePdfEngine();

interface Seen {
  width: number;
  height: number;
  /** Displayed position (top-left origin, points) of the first text run of each line, keyed by its text. */
  runs: Map<string, { x: number; y: number }>;
  links: Array<{ x0: number; y0: number; x1: number; y1: number }>;
}

async function see(bytes: Uint8Array, pageIndex = 0): Promise<Seen> {
  const session = await engine.open(bytes);
  try {
    const proxy = (session as unknown as { proxy: { getPage(n: number): Promise<any> } }).proxy;
    const page = await proxy.getPage(pageIndex + 1);
    const viewport = page.getViewport({ scale: 1 });
    const content = await page.getTextContent();
    const runs = new Map<string, { x: number; y: number }>();
    for (const item of content.items as Array<{ str: string; transform: number[] }>) {
      if (!item.str.trim()) continue;
      // Displayed position: apply the page's viewport transform to the run's origin.
      const t = viewport.transform as number[];
      const x = t[0]! * item.transform[4]! + t[2]! * item.transform[5]! + t[4]!;
      const y = t[1]! * item.transform[4]! + t[3]! * item.transform[5]! + t[5]!;
      runs.set(item.str, { x, y });
    }
    const links = ((await page.getAnnotations()) as Array<{ rect: number[] }>).map((a) => {
      const t = viewport.transform as number[];
      const at = (x: number, y: number): [number, number] => [t[0]! * x + t[2]! * y + t[4]!, t[1]! * x + t[3]! * y + t[5]!];
      const [p0, p1] = [at(a.rect[0]!, a.rect[1]!), at(a.rect[2]!, a.rect[3]!)];
      return { x0: Math.min(p0[0], p1[0]), y0: Math.min(p0[1], p1[1]), x1: Math.max(p0[0], p1[0]), y1: Math.max(p0[1], p1[1]) };
    });
    return { width: viewport.width, height: viewport.height, runs, links };
  } finally {
    await session.destroy();
  }
}

/** The boxes exactly as stored, from poppler (a separate implementation). */
function popplerBoxes(bytes: Uint8Array, pageNumber = 1): { media: number[]; crop: number[] } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-box-'));
  try {
    const file = path.join(dir, 'x.pdf');
    fs.writeFileSync(file, bytes);
    const out = execFileSync(requireTool('pdfinfo'), ['-box', '-f', String(pageNumber), '-l', String(pageNumber), file], { encoding: 'utf8', windowsHide: true });
    const read = (name: string): number[] => {
      const m = new RegExp(`^Page\\s+${pageNumber}\\s+${name}:\\s+([\\-\\d.]+)\\s+([\\-\\d.]+)\\s+([\\-\\d.]+)\\s+([\\-\\d.]+)`, 'm').exec(out);
      assert.ok(m, `pdfinfo reports ${name}`);
      return [1, 2, 3, 4].map((i) => Number(m![i]));
    };
    return { media: read('MediaBox'), crop: read('CropBox') };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const near = (a: number, b: number, tolerance = 0.6): boolean => Math.abs(a - b) <= tolerance;
function assertNear(a: number, b: number, what: string, tolerance = 0.6): void {
  assert.ok(near(a, b, tolerance), `${what}: ${a} vs ${b}`);
}

async function doc(options: Parameters<typeof makeTextBlockPdf>[0][number] = {}): Promise<Uint8Array> {
  return makeTextBlockPdf([{ tag: 'G', fontSize: 12, leading: 24, lines: 10, ...options }]);
}

describe('crop', () => {
  it('sets the CropBox from margins and keeps all content', async () => {
    const bytes = await doc();
    const before = await see(bytes);
    const result = await applyOperation(bytes, { kind: 'crop', pages: [0], margins: { top: 50, right: 30, bottom: 40, left: 20 } });
    await assertValidPdf(result.bytes, 1, 'cropped');
    const after = await see(result.bytes);
    assertNear(after.width, before.width - 30 - 20, 'visible width');
    assertNear(after.height, before.height - 50 - 40, 'visible height');
    const key = lineText('G', 0);
    assertNear(after.runs.get(key)!.x, before.runs.get(key)!.x - 20, 'text x moves by the left margin');
    assertNear(after.runs.get(key)!.y, before.runs.get(key)!.y - 50, 'text y moves by the top margin');
    assert.equal(after.runs.size, before.runs.size, 'no text was removed');
    const boxes = popplerBoxes(result.bytes);
    assert.deepEqual(boxes.media, [0, 0, 612, 792], 'MediaBox is untouched');
    assert.deepEqual(boxes.crop, [20, 40, 582, 742]);
    assert.deepEqual(result.pageMap, [0]);
    assert.deepEqual(result.changedPages, [0]);
  });

  for (const rotate of [90, 180, 270] as const) {
    it(`margins mean what the reader sees on a page rotated ${rotate} degrees`, async () => {
      const bytes = await doc({ rotate });
      const before = await see(bytes);
      const m = { top: 50, right: 30, bottom: 40, left: 20 };
      const result = await applyOperation(bytes, { kind: 'crop', pages: [0], margins: m });
      await assertValidPdf(result.bytes, 1, `cropped ${rotate}`);
      const after = await see(result.bytes);
      assertNear(after.width, before.width - m.left - m.right, 'displayed width');
      assertNear(after.height, before.height - m.top - m.bottom, 'displayed height');
      for (const [text, b] of before.runs) {
        const a = after.runs.get(text)!;
        assertNear(a.x, b.x - m.left, `${text} x`);
        assertNear(a.y, b.y - m.top, `${text} y`);
      }
    });
  }

  it('crops compose, and removing the crop restores the whole page', async () => {
    const bytes = await doc();
    const first = await applyOperation(bytes, { kind: 'crop', pages: [0], margins: { top: 10, right: 10, bottom: 10, left: 10 } });
    const second = await applyOperation(first.bytes, { kind: 'crop', pages: [0], margins: { top: 10, right: 10, bottom: 10, left: 10 } });
    const seen = await see(second.bytes);
    assertNear(seen.width, 612 - 40, 'two crops of 10 on each side');
    const reset = await applyOperation(second.bytes, { kind: 'crop', pages: [0], margins: null });
    await assertValidPdf(reset.bytes, 1, 'reset');
    const back = await see(reset.bytes);
    assertNear(back.width, 612, 'restored width');
    assertNear(back.height, 792, 'restored height');
    assert.deepEqual(popplerBoxes(reset.bytes).crop, [0, 0, 612, 792]);
  });

  it('only the selected pages change', async () => {
    const bytes = await makeTextBlockPdf([{ tag: 'A' }, { tag: 'B' }, { tag: 'C' }]);
    const result = await applyOperation(bytes, { kind: 'crop', pages: [1], margins: { top: 100, right: 0, bottom: 0, left: 0 } });
    assert.equal((await see(result.bytes, 0)).height, 792);
    assertNear((await see(result.bytes, 1)).height, 692, 'page 2');
    assert.equal((await see(result.bytes, 2)).height, 792);
    assert.deepEqual(result.changedPages, [1]);
    assert.deepEqual(result.pageMap, [0, 1, 2]);
  });

  it('refuses margins that leave no page, negative or non-numeric margins, and an empty selection', async () => {
    const bytes = await doc();
    const crop = (margins: { top: number; right: number; bottom: number; left: number } | null, pages = [0]): Promise<unknown> => applyOperation(bytes, { kind: 'crop', pages, margins });
    await assert.rejects(crop({ top: 400, right: 0, bottom: 400, left: 0 }), PaperwrightError);
    await assert.rejects(crop({ top: -5, right: 0, bottom: 0, left: 0 }), PaperwrightError);
    await assert.rejects(crop({ top: Number.NaN, right: 0, bottom: 0, left: 0 }), PaperwrightError);
    await assert.rejects(crop({ top: 1, right: 1, bottom: 1, left: 1 }, []), PaperwrightError);
    await assert.rejects(crop({ top: 1, right: 1, bottom: 1, left: 1 }, [5]), PaperwrightError);
  });

  it('refuses a page with a UserUnit it cannot honour, leaving the document unchanged', async () => {
    const pdf = await PDFDocument.load(await doc());
    pdf.getPage(0).node.set(PDFName.of('UserUnit'), PDFNumber.of(2));
    const bytes = await pdf.save();
    await assert.rejects(applyOperation(bytes, { kind: 'crop', pages: [0], margins: { top: 1, right: 1, bottom: 1, left: 1 } }), PaperwrightError);
  });

  it('works through an edit session: undo restores the original bytes and redo the crop', async () => {
    const bytes = await doc();
    const session = await EditSession.open(bytes);
    await session.apply({ kind: 'crop', pages: [0], margins: { top: 20, right: 20, bottom: 20, left: 20 } });
    assert.equal(session.getSnapshot().dirty, true);
    const cropped = session.bytes;
    session.undo();
    assert.deepEqual(Array.from(session.bytes), Array.from(bytes));
    session.redo();
    assert.deepEqual(Array.from(session.bytes), Array.from(cropped));
    assert.deepEqual(session.lastMove?.changedPages, [0]);
  });
});

describe('resize', () => {
  const LINK = { x0: 100, y0: 600, x1: 200, y1: 620 };
  async function withLink(): Promise<Uint8Array> {
    const pdf = await PDFDocument.load(await doc());
    const page = pdf.getPage(0);
    const annot = pdf.context.obj({
      Type: 'Annot',
      Subtype: 'Link',
      Rect: [LINK.x0, LINK.y0, LINK.x1, LINK.y1],
      Border: [0, 0, 0],
      A: { Type: 'Action', S: 'URI', URI: pdf.context.obj('https://example.org/') },
    });
    page.node.set(PDFName.of('Annots'), pdf.context.obj([pdf.context.register(annot)]));
    return pdf.save();
  }

  it('without scaling, changes the page and leaves the content where it is relative to the page centre', async () => {
    const bytes = await doc();
    const before = await see(bytes);
    const result = await applyOperation(bytes, { kind: 'resize', pages: [0], width: 700, height: 900, scaleContent: false });
    await assertValidPdf(result.bytes, 1, 'resized');
    const after = await see(result.bytes);
    assertNear(after.width, 700, 'width');
    assertNear(after.height, 900, 'height');
    const key = lineText('G', 3);
    assertNear(after.runs.get(key)!.x - after.width / 2, before.runs.get(key)!.x - before.width / 2, 'x relative to centre');
    assertNear(after.runs.get(key)!.y - after.height / 2, before.runs.get(key)!.y - before.height / 2, 'y relative to centre');
    assert.deepEqual(popplerBoxes(result.bytes).media.map((n) => Math.round(n * 100) / 100).slice(2).map((v, i) => v - popplerBoxes(result.bytes).media[i]!), [700, 900]);
  });

  it('with scaling, scales the content uniformly to fit and centres it', async () => {
    const bytes = await doc();
    const before = await see(bytes);
    // Letter (612 x 792) to a 400 x 400 page: limited by the width of 612 -> scale 400/612 vertically centred... height 792 -> 400/792 wins.
    const target = { width: 400, height: 400 };
    const result = await applyOperation(bytes, { kind: 'resize', pages: [0], ...target, scaleContent: true });
    await assertValidPdf(result.bytes, 1, 'scaled');
    const after = await see(result.bytes);
    assertNear(after.width, 400, 'width');
    assertNear(after.height, 400, 'height');
    const s = Math.min(400 / before.width, 400 / before.height);
    const ox = (400 - s * before.width) / 2;
    const oy = (400 - s * before.height) / 2;
    for (const [text, b] of before.runs) {
      const a = after.runs.get(text)!;
      assertNear(a.x, ox + s * b.x, `${text} x`, 0.8);
      assertNear(a.y, oy + s * b.y, `${text} y`, 0.8);
    }
    assert.equal(after.runs.size, before.runs.size, 'all text is still there');
  });

  it('with scaling, moves link rectangles with the content', async () => {
    const bytes = await withLink();
    const before = await see(bytes);
    const result = await applyOperation(bytes, { kind: 'resize', pages: [0], width: 306, height: 396, scaleContent: true });
    await assertValidPdf(result.bytes, 1, 'scaled with link');
    const after = await see(result.bytes);
    assert.equal(after.links.length, 1);
    const b = before.links[0]!;
    const a = after.links[0]!;
    assertNear(a.x0, b.x0 / 2, 'link x0');
    assertNear(a.y0, b.y0 / 2, 'link y0');
    assertNear(a.x1, b.x1 / 2, 'link x1');
    assertNear(a.y1, b.y1 / 2, 'link y1');
    assert.ok(result.warnings.some((w) => w.code === 'resize-destinations'));
  });

  it('on a rotated page, the size given is the displayed size', async () => {
    const bytes = await doc({ rotate: 90 });
    const result = await applyOperation(bytes, { kind: 'resize', pages: [0], width: 500, height: 300, scaleContent: true });
    await assertValidPdf(result.bytes, 1, 'resized rotated');
    const after = await see(result.bytes);
    assertNear(after.width, 500, 'displayed width');
    assertNear(after.height, 300, 'displayed height');
    assert.ok(after.runs.size >= 10, 'text is still present');
  });

  it('applies to the selected pages only, and is undoable', async () => {
    const bytes = await makeTextBlockPdf([{ tag: 'A' }, { tag: 'B' }]);
    const session = await EditSession.open(bytes);
    await session.apply({ kind: 'resize', pages: [1], width: 200, height: 200, scaleContent: true });
    assert.equal((await see(session.bytes, 0)).width, 612);
    assertNear((await see(session.bytes, 1)).width, 200, 'page 2');
    session.undo();
    assert.equal((await see(session.bytes, 1)).width, 612);
  });

  it('refuses sizes that are not valid', async () => {
    const bytes = await doc();
    for (const [width, height] of [[0, 100], [100, -5], [1, 1], [20000, 100], [Number.NaN, 100]] as Array<[number, number]>) {
      await assert.rejects(applyOperation(bytes, { kind: 'resize', pages: [0], width, height, scaleContent: true } as EditOperation), PaperwrightError, `${width}x${height}`);
    }
  });

  it('keeps the page content stream intact: the original operators are still in the file', async () => {
    const bytes = await doc();
    const result = await applyOperation(bytes, { kind: 'resize', pages: [0], width: 300, height: 300, scaleContent: true });
    const pdf = await PDFDocument.load(result.bytes);
    const contents = pdf.getPage(0).node.get(PDFName.of('Contents'));
    const array = pdf.context.lookup(contents);
    assert.ok(array instanceof PDFArray && array.size() >= 3, 'wrapped in head and tail streams around the original content');
  });
});

describe('resize with scaling and destinations that use coordinates', () => {
  async function withDestinations(kind: 'XYZ' | 'Fit' | 'XYZnull' | 'bookmark'): Promise<Uint8Array> {
    const pdf = await PDFDocument.load(await makeTextBlockPdf([{ tag: 'A' }, { tag: 'B' }]));
    const [p0, p1] = pdf.getPages();
    const ctx = pdf.context;
    const target = p1!.ref;
    const dest =
      kind === 'Fit'
        ? ctx.obj([target, PDFName.of('Fit')])
        : kind === 'XYZnull'
          ? ctx.obj([target, PDFName.of('XYZ'), ctx.obj(null), ctx.obj(null), ctx.obj(null)])
          : ctx.obj([target, PDFName.of('XYZ'), PDFNumber.of(100), PDFNumber.of(700), PDFNumber.of(0)]);
    if (kind === 'bookmark') {
      const item = ctx.obj({ Title: 'x', Dest: dest });
      const itemRef = ctx.register(item);
      const root = ctx.obj({ Type: 'Outlines', First: itemRef, Last: itemRef, Count: 1 });
      (item as import('pdf-lib').PDFDict).set(PDFName.of('Parent'), ctx.register(root));
      pdf.catalog.set(PDFName.of('Outlines'), (item as import('pdf-lib').PDFDict).get(PDFName.of('Parent'))!);
    } else {
      const link = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [10, 10, 60, 40], Border: [0, 0, 0], Dest: dest }));
      p0!.node.set(PDFName.of('Annots'), ctx.obj([link]));
    }
    return pdf.save();
  }

  it('refuses to scale pages that a link or bookmark points into by position, and says why', async () => {
    for (const kind of ['XYZ', 'bookmark'] as const) {
      const bytes = await withDestinations(kind);
      await assert.rejects(
        applyOperation(bytes, { kind: 'resize', pages: [1], width: 306, height: 396, scaleContent: true }),
        (e: unknown) => e instanceof PaperwrightError && e.code === 'edit-invalid-selection' && /wrong place/.test(e.message),
        kind,
      );
    }
  });

  it('allows it when the destination is on a page that is not scaled, is whole-page, or has no coordinates; and always without scaling', async () => {
    const xyz = await withDestinations('XYZ');
    await applyOperation(xyz, { kind: 'resize', pages: [0], width: 306, height: 396, scaleContent: true });
    await applyOperation(xyz, { kind: 'resize', pages: [1], width: 306, height: 396, scaleContent: false });
    for (const kind of ['Fit', 'XYZnull'] as const) {
      const out = await applyOperation(await withDestinations(kind), { kind: 'resize', pages: [1], width: 306, height: 396, scaleContent: true });
      await assertValidPdf(out.bytes, 2, kind);
    }
  });
});
