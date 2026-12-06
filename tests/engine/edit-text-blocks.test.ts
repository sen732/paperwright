/**
 * Paragraph editing: the paragraph is re-wrapped with the font's real widths into the lines it already has, extra lines are
 * added just below, and nothing else on the page moves. Read back with pdf.js and compared by rendered pixels.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { applyOperation } from '../../src/engine/edit/operations';
import { listPageText } from '../../src/engine/edit/text-edit';
import type { EditOperation } from '../../src/engine/edit/types';
import { createNodeCanvas, createNodePdfEngine } from '../../src/engine/node/node-engine';
import { renderPage } from '../../src/engine/render/page-renderer';
import { PaperwrightError } from '../../src/shared/errors';
import { assertValidPdf } from '../support/edit-assertions';
import { buildPdf, helvetica } from '../support/text-edit-fixtures';

const engine = createNodePdfEngine();

/** A paragraph of three lines in 12 pt Helvetica, 14.4 pt apart, set as one operation per line. */
const PARA = 'BT /F1 12 Tf 14.4 TL 72 700 Td (Paperwright edits the words of a paragraph) Tj T* (and wraps them to the width of the) Tj T* (original lines.) Tj ET';
const blocks = async (bytes: Uint8Array) => listPageText(await PDFDocument.load(bytes), 0, 0).blocks;
const editBlock = (b: { lines: Array<{ runs: string[]; texts: string[] }> }, text: string): EditOperation => ({ kind: 'edit-block', page: 0, lines: b.lines.map((l) => ({ runs: l.runs, texts: l.texts })), text });
async function pdfText(bytes: Uint8Array): Promise<string> {
  const s = await engine.open(bytes);
  try {
    return (await s.getText(1)).replace(/\s+/g, ' ').trim();
  } finally {
    await s.destroy();
  }
}
async function pixels(bytes: Uint8Array) {
  const session = await engine.open(bytes);
  try {
    const page = await session.getPage(1);
    const canvas = createNodeCanvas(session);
    const done = await renderPage(page, { scale: 1, viewRotation: 0, canvas }).promise;
    return { w: done.pixelWidth, h: done.pixelHeight, data: canvas.getContext('2d')!.getImageData(0, 0, done.pixelWidth, done.pixelHeight).data };
  } finally {
    await session.destroy();
  }
}
/** Number of differing pixels inside / outside a box given in page points from the top-left. */
function diff(a: Awaited<ReturnType<typeof pixels>>, b: Awaited<ReturnType<typeof pixels>>, box: { x0: number; y0: number; x1: number; y1: number }) {
  let inside = 0;
  let outside = 0;
  for (let y = 0; y < a.h; y++) {
    for (let x = 0; x < a.w; x++) {
      const i = (y * a.w + x) * 4;
      if (a.data[i] === b.data[i] && a.data[i + 1] === b.data[i + 1] && a.data[i + 2] === b.data[i + 2]) continue;
      if (x >= box.x0 && x <= box.x1 && y >= box.y0 && y <= box.y1) inside++;
      else outside++;
    }
  }
  return { inside, outside };
}

describe('editing a whole paragraph', () => {
  it('detects the three lines as one paragraph with the right text, leading and style', async () => {
    const bytes = await buildPdf([{ content: PARA, fonts: [helvetica()] }]);
    const found = await blocks(bytes);
    assert.equal(found.length, 1);
    const b = found[0]!;
    assert.equal(b.lines.length, 3);
    assert.equal(b.text, 'Paperwright edits the words of a paragraph and wraps them to the width of the original lines.');
    assert.ok(Math.abs(b.leading - 14.4) < 0.01);
    assert.ok(b.reflowable, String(b.reason));
    assert.equal(b.fontFamily, 'Arial, Helvetica, sans-serif');
  });

  it('a shorter text re-wraps into fewer lines and leaves the rest empty; the page reads back and nothing else moves', async () => {
    const content = `${PARA} 0 0.5 0 rg 300 100 100 60 re f BT /F1 12 Tf 72 400 Td (Other text stays put) Tj ET`;
    const bytes = await buildPdf([{ content, fonts: [helvetica()] }]);
    const b = (await blocks(bytes)).find((x) => x.lines.length === 3)!;
    const out = await applyOperation(bytes, editBlock(b, 'Short text now.'));
    await assert.doesNotReject(assertValidPdf(out.bytes, 1, 'shorter paragraph'));
    assert.match(await pdfText(out.bytes), /Short text now\. Other text stays put/);
    assert.ok(out.warnings.some((w) => w.code === 'text-shrank'));
    const d = diff(await pixels(bytes), await pixels(out.bytes), { x0: 60, y0: 780 - 700 - 20, x1: 540, y1: 780 - 700 + 50 });
    assert.equal(d.outside, 0, 'only the paragraph changed on screen');
    assert.ok(d.inside > 20);
  });

  it('a longer text wraps to the original width and adds lines below; everything is within the width', async () => {
    const bytes = await buildPdf([{ content: PARA, fonts: [helvetica()] }]);
    const b = (await blocks(bytes))[0]!;
    const longer = 'Paperwright edits the words of a paragraph and wraps them to the width of the original lines, and when the new text is much longer than the old text it simply keeps going onto further lines below.';
    const out = await applyOperation(bytes, editBlock(b, longer));
    await assertValidPdf(out.bytes, 1, 'longer paragraph');
    assert.equal(await pdfText(out.bytes), longer);
    assert.ok(out.warnings.some((w) => w.code === 'text-grew'));
    const after = (await blocks(out.bytes))[0]!;
    assert.ok(after.lines.length >= 5, `wrapped onto ${after.lines.length} lines`);
    const limit = b.rect.x + b.rect.width + 0.5;
    for (const l of after.lines) assert.ok(l.rect.x + l.rect.width <= limit, `line “${l.text}” fits the original width`);
    assert.ok(Math.abs(after.leading - 14.4) < 0.05, 'new lines keep the leading');
    assert.equal(after.text, longer);
  });

  it('only the lines that changed are rewritten', async () => {
    const bytes = await buildPdf([{ content: PARA, fonts: [helvetica()] }]);
    const b = (await blocks(bytes))[0]!;
    // Changing the end of the paragraph leaves the first line's operations byte for byte.
    const out = await applyOperation(bytes, editBlock(b, 'Paperwright edits the words of a paragraph and wraps them to the width of the edited lines.'));
    const doc = await PDFDocument.load(out.bytes);
    const stream = (await import('../../src/engine/content/text-runs')).pageContentStreams(doc.context, doc.getPages()[0]!.node).map((s) => String.fromCharCode(...s.bytes)).join('');
    assert.ok(stream.includes('(Paperwright edits the words of a paragraph) Tj T* '));;
  });

  it('a single line that outgrows its space wraps below it; below-line content blocks it, and the file stays unchanged', async () => {
    const one = 'BT /F1 12 Tf 72 700 Td (A short line) Tj ET';
    const bytes = await buildPdf([{ content: one, fonts: [helvetica()] }]);
    const b = (await blocks(bytes))[0]!;
    const text = Array.from({ length: 40 }, () => 'word').join(' ');
    const out = await applyOperation(bytes, editBlock(b, text));
    assert.equal(await pdfText(out.bytes), text);
    const blocked = await buildPdf([{ content: `${one} BT /F1 12 Tf 72 660 Td (Occupied space below) Tj ET`, fonts: [helvetica()] }]);
    const bb = (await blocks(blocked)).find((x) => x.text === 'A short line')!;
    const before = Uint8Array.from(blocked);
    await assert.rejects(applyOperation(blocked, editBlock(bb, text)), (e: unknown) => e instanceof PaperwrightError && /space below the paragraph is used by other content/.test(e.message));
    assert.deepEqual(blocked, before);
  });

  it('refuses what it cannot do safely: missing characters, stale text, mixed fonts, unchanged text', async () => {
    const bytes = await buildPdf([{ content: PARA, fonts: [helvetica()] }]);
    const b = (await blocks(bytes))[0]!;
    const before = Uint8Array.from(bytes);
    await assert.rejects(applyOperation(bytes, editBlock(b, 'Paperwright 漢字')), (e: unknown) => e instanceof PaperwrightError && /does not have/.test(e.message));
    await assert.rejects(applyOperation(bytes, editBlock(b, b.text)), (e: unknown) => e instanceof PaperwrightError);
    await assert.rejects(applyOperation(bytes, { kind: 'edit-block', page: 0, lines: b.lines.map((l) => ({ runs: l.runs, texts: l.texts.map(() => 'stale') })), text: 'x' }));
    assert.deepEqual(bytes, before);
    const mixed = await buildPdf([{ content: 'BT /F1 12 Tf 14.4 TL 72 700 Td (Plain words) Tj /F1 18 Tf T* (Bigger words) Tj ET', fonts: [helvetica()] }]);
    const found = await blocks(mixed);
    assert.ok(found.every((x) => x.lines.length === 1), 'different sizes are different paragraphs');
  });

  it('a paragraph followed by text that continues from where it ends is refused, not corrupted', async () => {
    const bytes = await buildPdf([{ content: 'BT /F1 12 Tf 72 700 Td (Para words here) Tj /F1 24 Tf (Big tail) Tj ET', fonts: [helvetica()] }]);
    const b = listPageText(await PDFDocument.load(bytes), 0, 0).blocks.find((x) => x.text === 'Para words here')!;
    assert.equal(b.reflowable, false);
    assert.match(b.reason ?? '', /continues from where it ends/);
    const before = Uint8Array.from(bytes);
    await assert.rejects(applyOperation(bytes, editBlock(b, 'Para words here and more')), (e: unknown) => e instanceof PaperwrightError && /continues from where it ends/.test(e.message));
    assert.deepEqual(bytes, before);
    const ok = await buildPdf([{ content: 'BT /F1 12 Tf 72 700 Td (Alpha) Tj ET BT /F1 12 Tf 72 500 Td (Beta) Tj ET', fonts: [helvetica()] }]);
    assert.ok(listPageText(await PDFDocument.load(ok), 0, 0).blocks.every((x) => x.reflowable));
  });

  it('keeps watermark text and its graphics state untouched when the body text under it is edited', async () => {
    const base = await buildPdf([{ content: PARA, fonts: [helvetica()] }]);
    const spec = { text: 'CONFIDENTIAL', font: 'Helvetica', bold: false, italic: false, size: 90, color: { r: 1, g: 0, b: 0 }, opacity: 0.3, rotation: 45, anchor: 'center', marginX: 36, marginY: 36, layer: 'over', pageNumberStart: 1, batesDigits: 6, batesStart: 1, batesPrefix: '', batesSuffix: '', date: '2026-12-06' };
    const marked = (await applyOperation(base, { kind: 'stamp', pages: [0], specs: [spec] as never })).bytes;
    const b = (await blocks(marked))[0]!;
    assert.ok(b.reflowable);
    const out = await applyOperation(marked, editBlock(b, 'The body text under the watermark was edited and the watermark stayed exactly as it was.'));
    const text = await pdfText(out.bytes);
    assert.match(text, /body text under the watermark/);
    assert.match(text, /CONFIDENTIAL/);
    const w = listPageText(await PDFDocument.load(out.bytes), 0, 0).runs.find((r) => r.text === 'CONFIDENTIAL')!;
    assert.equal(w.editable, false);
  });
});
