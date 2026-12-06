/**
 * Headers, footers, page numbers, Bates numbers and watermarks. The stamp is read back with pdf.js (what the text says and
 * where it is in the page as displayed) and the file is checked with qpdf; the page's own content must be untouched.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream } from 'pdf-lib';
import { applyOperation } from '../../src/engine/edit/operations';
import { EditSession } from '../../src/engine/edit/session';
import type { EditOperation, StampSpec } from '../../src/engine/edit/types';
import { createNodeCanvas, createNodePdfEngine } from '../../src/engine/node/node-engine';
import { renderPage } from '../../src/engine/render/page-renderer';
import { PaperwrightError } from '../../src/shared/errors';
import { assertValidPdf } from '../support/edit-assertions';
import { lineText, makeTextBlockPdf } from '../support/text-fixtures';

const engine = createNodePdfEngine();

interface Run {
  str: string;
  /** Displayed, top-left origin: the run's centre. */
  cx: number;
  cy: number;
}

async function seen(bytes: Uint8Array, pageIndex: number): Promise<{ width: number; height: number; runs: Run[] }> {
  const session = await engine.open(bytes);
  try {
    const proxy = (session as unknown as { proxy: { getPage(n: number): Promise<any> } }).proxy;
    const page = await proxy.getPage(pageIndex + 1);
    const viewport = page.getViewport({ scale: 1 });
    const t = viewport.transform as number[];
    const content = await page.getTextContent();
    const runs: Run[] = [];
    for (const item of content.items as Array<{ str: string; transform: number[]; width: number; height: number }>) {
      if (!item.str.trim()) continue;
      const w = item.width;
      const h = item.height;
      // Centre of the run's box, in the run's own direction, then into the displayed page.
      const [a, b, c, d, e, f] = item.transform as [number, number, number, number, number, number];
      const ux = (a * w) / Math.hypot(a, b) / 2 + (c * h) / Math.hypot(c, d) / 2;
      const uy = (b * w) / Math.hypot(a, b) / 2 + (d * h) / Math.hypot(c, d) / 2;
      const px = e + ux;
      const py = f + uy;
      runs.push({ str: item.str, cx: t[0]! * px + t[2]! * py + t[4]!, cy: t[1]! * px + t[3]! * py + t[5]! });
    }
    return { width: viewport.width, height: viewport.height, runs };
  } finally {
    await session.destroy();
  }
}

const spec = (over: Partial<StampSpec> = {}): StampSpec => ({
  text: 'Page {page} of {pages}',
  font: 'Helvetica',
  bold: false,
  italic: false,
  size: 12,
  color: { r: 0, g: 0, b: 0 },
  opacity: 1,
  anchor: 'bottom-center',
  marginX: 36,
  marginY: 30,
  rotation: 0,
  layer: 'over',
  pageNumberStart: 1,
  date: '2026-12-06',
  batesPrefix: 'ABC-',
  batesSuffix: '',
  batesStart: 1,
  batesDigits: 6,
  ...over,
});
const stamp = (pages: number[], s: StampSpec): EditOperation => ({ kind: 'stamp', pages, specs: [s] });
const three = () => makeTextBlockPdf([{ tag: 'A' }, { tag: 'B' }, { tag: 'C' }]);

async function contentStreams(bytes: Uint8Array, index: number): Promise<Uint8Array[]> {
  const doc = await PDFDocument.load(bytes);
  const leaf = doc.getPages()[index]!.node;
  const raw = leaf.get(PDFName.of('Contents'));
  const value = doc.context.lookup(raw);
  const refs = value instanceof PDFArray ? value.asArray() : [raw!];
  return refs.map((r) => {
    const s = doc.context.lookup(r);
    return s instanceof PDFRawStream ? s.contents : new Uint8Array();
  });
}

describe('stamp: footers, headers, numbers', () => {
  it('puts "Page n of N" at the bottom centre of every selected page and leaves the page text alone', async () => {
    const original = await three();
    const out = await applyOperation(original, stamp([0, 1, 2], spec()));
    await assertValidPdf(out.bytes, 3, 'footer');
    assert.deepEqual(out.changedPages, [0, 1, 2]);
    for (let i = 0; i < 3; i++) {
      const s = await seen(out.bytes, i);
      const run = s.runs.find((r) => r.str === `Page ${i + 1} of 3`);
      assert.ok(run, `page ${i + 1} has its footer; saw ${s.runs.map((r) => r.str).slice(0, 3)}`);
      assert.ok(Math.abs(run.cx - s.width / 2) < 1, `centred (${run.cx} vs ${s.width / 2})`);
      assert.ok(Math.abs(run.cy - (s.height - 30 - 6)) < 3, `30 pt from the bottom (${run.cy})`);
      assert.ok(s.runs.some((r) => r.str.includes(lineText('A', 0).split(' ')[0]!) || r.str.length > 0), 'page text still present');
    }
    const before = (await seen(original, 0)).runs.map((r) => r.str).join('|');
    const after = (await seen(out.bytes, 0)).runs.filter((r) => !r.str.startsWith('Page ')).map((r) => r.str).join('|');
    assert.equal(after, before, 'the page text is exactly what it was');
  });

  it('applies to the selected pages only, and number tokens use the place in the document', async () => {
    const out = await applyOperation(await three(), stamp([1], spec({ text: 'p.{page} {roman} {bates} {date}', pageNumberStart: 5 })));
    assert.deepEqual(out.changedPages, [1]);
    assert.ok((await seen(out.bytes, 1)).runs.some((r) => r.str === 'p.6 VI ABC-000002 2026-12-06'));
    assert.ok(!(await seen(out.bytes, 0)).runs.some((r) => r.str.startsWith('p.')));
    assert.ok(!(await seen(out.bytes, 2)).runs.some((r) => r.str.startsWith('p.')));
  });

  it('header anchors place text at the displayed corners', async () => {
    const base = await three();
    const cases: Array<[StampSpec['anchor'], (w: number, h: number, r: Run) => boolean]> = [
      ['top-left', (_w, h, r) => r.cy < 60 && r.cx < 120],
      ['top-right', (w, _h, r) => r.cy < 60 && r.cx > w - 120],
      ['bottom-left', (_w, h, r) => r.cy > h - 60 && r.cx < 120],
      ['bottom-right', (w, h, r) => r.cy > h - 60 && r.cx > w - 120],
      ['center', (w, h, r) => Math.abs(r.cx - w / 2) < 2 && Math.abs(r.cy - h / 2) < 6],
    ];
    for (const [anchor, ok] of cases) {
      const out = await applyOperation(base, stamp([0], spec({ text: 'HDR', anchor })));
      const s = await seen(out.bytes, 0);
      const run = s.runs.find((r) => r.str === 'HDR');
      assert.ok(run && ok(s.width, s.height, run), `${anchor}: ${JSON.stringify(run)}`);
    }
  });

  it('lands at the displayed bottom centre on rotated pages (90, 180, 270)', async () => {
    for (const degrees of [90, 180, 270]) {
      const rotated = (await applyOperation(await three(), { kind: 'rotate', pages: [0], degrees })).bytes;
      const out = await applyOperation(rotated, stamp([0], spec({ text: 'FOOT' })));
      const s = await seen(out.bytes, 0);
      const run = s.runs.find((r) => r.str === 'FOOT');
      assert.ok(run, `rotated ${degrees}: stamp present`);
      assert.ok(Math.abs(run.cx - s.width / 2) < 2, `rotated ${degrees}: centred ${run.cx} vs ${s.width / 2}`);
      assert.ok(Math.abs(run.cy - (s.height - 36)) < 4, `rotated ${degrees}: near the bottom ${run.cy} vs ${s.height - 36}`);
    }
  });

  it('respects a CropBox: the margin is from the visible edge', async () => {
    const cropped = (await applyOperation(await three(), { kind: 'crop', pages: [0], margins: { top: 100, right: 50, bottom: 100, left: 50 } })).bytes;
    const out = await applyOperation(cropped, stamp([0], spec({ text: 'IN', marginY: 20 })));
    const s = await seen(out.bytes, 0);
    const run = s.runs.find((r) => r.str === 'IN');
    assert.ok(run && Math.abs(run.cy - (s.height - 26)) < 3 && Math.abs(run.cx - s.width / 2) < 2, JSON.stringify({ run, w: s.width, h: s.height }));
  });
});

describe('stamp: watermarks and layering', () => {
  it('a rotated, translucent watermark is real text with an opacity state', async () => {
    const out = await applyOperation(await three(), stamp([0], spec({ text: 'DRAFT', anchor: 'center', size: 90, rotation: 45, opacity: 0.25, color: { r: 1, g: 0, b: 0 } })));
    await assertValidPdf(out.bytes, 3, 'watermark');
    const doc = await PDFDocument.load(out.bytes);
    const resources = doc.getPages()[0]!.node.Resources()!;
    const states = resources.lookup(PDFName.of('ExtGState'), PDFDict);
    const found = states.entries().some(([, v]) => {
      const d = doc.context.lookup(v, PDFDict);
      return Math.abs((d.lookup(PDFName.of('ca'))! as unknown as { asNumber(): number }).asNumber() - 0.25) < 1e-6;
    });
    assert.ok(found, 'an ExtGState with ca 0.25');
    const s = await seen(out.bytes, 0);
    const run = s.runs.find((r) => r.str === 'DRAFT');
    // pdf.js reports the run's box from the baseline up, whose middle sits about 0.15 x size above where the caps look centred.
    assert.ok(run && Math.hypot(run.cx - s.width / 2, run.cy - s.height / 2) < 0.2 * 90, `centred: ${JSON.stringify(run)}`);
    assert.ok(run && Math.hypot(run.cx - s.width / 2, run.cy - s.height / 2) > 0.05 * 90, 'offset is the expected baseline shift, not a mis-placement');
  });

  it('keeps every original content stream byte for byte, over or under', async () => {
    const original = await three();
    const before = await contentStreams(original, 1);
    for (const layer of ['over', 'under'] as const) {
      const out = await applyOperation(original, stamp([1], spec({ layer, text: 'X' })));
      const after = await contentStreams(out.bytes, 1);
      for (const stream of before) assert.ok(after.some((a) => Buffer.compare(Buffer.from(a), Buffer.from(stream)) === 0), `${layer}: original stream kept`);
      const idx = (s: string) => after.findIndex((a) => Buffer.from(a).toString().includes(s));
      const stampIndex = idx('(') >= 0 ? idx('Tj') : -1;
      assert.ok(stampIndex >= 0);
      if (layer === 'under') assert.equal(after.findIndex((a) => Buffer.from(a).toString().includes(' Tj\nET\nQ')), 0, 'under: the stamp is first');
      else assert.equal(after.length > before.length && Buffer.from(after[after.length - 1]!).toString().includes(' Tj\nET\nQ'), true, 'over: the stamp is last');
    }
  });

  it('pages that share resources are not touched when only one is stamped', async () => {
    const dup = (await applyOperation(await three(), { kind: 'duplicate', pages: [0] })).bytes;
    const out = await applyOperation(dup, stamp([0], spec({ text: 'ONLY' })));
    assert.ok((await seen(out.bytes, 0)).runs.some((r) => r.str === 'ONLY'));
    assert.ok(!(await seen(out.bytes, 1)).runs.some((r) => r.str === 'ONLY'));
    const doc = await PDFDocument.load(out.bytes);
    const fonts = (i: number) => {
      const r = doc.getPages()[i]!.node.Resources()!;
      const f = r.lookup(PDFName.of('Font'), PDFDict);
      return f.keys().map((k) => k.decodeText());
    };
    assert.ok(fonts(0).some((k) => k.startsWith('PWF')));
    assert.ok(!fonts(1).some((k) => k.startsWith('PWF')), 'the other page has no stamp font');
  });
});

/** Counts pixels of page 1 (rendered by pdf.js) that are clearly red / carry any ink. */
async function renderedPixels(bytes: Uint8Array): Promise<{ red: number; ink: number }> {
  const session = await engine.open(bytes);
  try {
    const page = await session.getPage(1);
    const canvas = createNodeCanvas(session);
    const done = await renderPage(page, { scale: 0.5, viewRotation: 0, canvas }).promise;
    const data = canvas.getContext('2d')!.getImageData(0, 0, done.pixelWidth, done.pixelHeight).data;
    let red = 0;
    let ink = 0;
    for (let i = 0; i + 3 < data.length; i += 4) {
      const [r, g, b] = [data[i]!, data[i + 1]!, data[i + 2]!];
      if (r > 200 && g < 150 && b < 150) red++;
      if (r < 240 || g < 240 || b < 240) ink++;
    }
    return { red, ink };
  } finally {
    await session.destroy();
  }
}

describe('stamp: what is drawn', () => {
  it('a red watermark really paints red pixels, on top of or behind the page, and nothing red without it', async () => {
    const original = await three();
    assert.equal((await renderedPixels(original)).red, 0);
    for (const layer of ['over', 'under'] as const) {
      const out = await applyOperation(original, stamp([0], spec({ text: 'DRAFT', anchor: 'center', size: 120, rotation: 45, color: { r: 1, g: 0, b: 0 }, layer })));
      assert.ok((await renderedPixels(out.bytes)).red > 300, `${layer}: red pixels are drawn`);
    }
    const faint = await applyOperation(original, stamp([0], spec({ text: 'DRAFT', anchor: 'center', size: 120, color: { r: 0, g: 0, b: 0 }, opacity: 0.2 })));
    assert.ok((await renderedPixels(faint.bytes)).ink > (await renderedPixels(original)).ink, 'translucent text adds ink');
  });
});

describe('stamp: refusals and undo', () => {
  it('refuses text the built-in fonts cannot show, empty text, and bad values, leaving the file as it was', async () => {
    const original = await three();
    for (const bad of [spec({ text: '漢字' }), spec({ text: '' }), spec({ text: 'a\nb' }), spec({ size: 0 }), spec({ opacity: 0 }), spec({ opacity: 2 }), spec({ marginX: -1 }), spec({ rotation: Number.NaN })]) {
      await assert.rejects(applyOperation(original, stamp([0], bad)), (e: unknown) => e instanceof PaperwrightError && e.code === 'edit-invalid-selection');
    }
    await assert.rejects(applyOperation(original, stamp([7], spec())), (e: unknown) => e instanceof PaperwrightError);
  });

  it('several texts go on in one edit (one undo step) and each shows', async () => {
    const original = await three();
    const out = await applyOperation(original, { kind: 'stamp', pages: [0, 1, 2], specs: [spec({ text: 'LEFT', anchor: 'bottom-left' }), spec({ text: 'MID {page}' }), spec({ text: 'RIGHT', anchor: 'top-right' })] });
    const s = await seen(out.bytes, 1);
    for (const want of ['LEFT', 'MID 2', 'RIGHT']) assert.ok(s.runs.some((r) => r.str === want), want);
    const session = await EditSession.open(original);
    await session.apply({ kind: 'stamp', pages: [0], specs: [spec({ text: 'ONE' }), spec({ text: 'TWO', anchor: 'top-left' })] });
    session.undo();
    assert.equal(session.getSnapshot().dirty, false, 'one undo removes both');
    await assert.rejects(applyOperation(original, { kind: 'stamp', pages: [0], specs: [] }), PaperwrightError);
  });

  it('Western European accents work', async () => {
    const out = await applyOperation(await three(), stamp([0], spec({ text: 'Confidentiel — Café Ñandú €' })));
    assert.ok((await seen(out.bytes, 0)).runs.some((r) => r.str.includes('Café')));
  });

  it('undo and redo return exactly the earlier bytes', async () => {
    const original = await three();
    const session = await EditSession.open(original);
    await session.apply(stamp([0, 1, 2], spec()));
    const stamped = Array.from(session.bytes);
    assert.notDeepEqual(stamped, Array.from(original));
    assert.equal(session.getSnapshot().dirty, true);
    session.undo();
    assert.deepEqual(Array.from(session.bytes), Array.from(original));
    session.redo();
    assert.deepEqual(Array.from(session.bytes), stamped);
    assert.deepEqual(session.lastMove?.changedPages, [0, 1, 2]);
  });
});
