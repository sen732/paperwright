/** Underlining, aligning, re-wrapping, moving and deleting text that is already on a page; positions and bars are checked with poppler. */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PDFDocument, degrees } from 'pdf-lib';
import { readUnderlines } from '../../src/engine/edit/underline';
import { pageContentStreams } from '../../src/engine/content/text-runs';
import { applyOperation } from '../../src/engine/edit/operations';
import { listPageText, type TextBlockInfo } from '../../src/engine/edit/text-edit';
import type { EditOperation } from '../../src/engine/edit/types';
import { assertValidPdf } from '../support/edit-assertions';
import { buildPdf, helvetica } from '../support/text-edit-fixtures';

const TEXT = 'The committee met on Monday and the committee agreed to meet again.';
const PARA = 'BT /F1 12 Tf 14.4 TL 72 700 Td (The committee met on Monday and the committee) Tj T* (agreed to meet again.) Tj ET';
const plain = (content = PARA): Promise<Uint8Array> => buildPdf([{ content, fonts: [helvetica()] }]);

interface Word { text: string; x0: number; y0: number; x1: number; y1: number }
function withFile<T>(bytes: Uint8Array, use: (file: string, dir: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-place-'));
  try {
    const file = path.join(dir, 'a.pdf');
    fs.writeFileSync(file, bytes);
    return use(file, dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const words = (bytes: Uint8Array): Word[] =>
  withFile(bytes, (file) => [...execFileSync('pdftotext', ['-bbox', file, '-'], { encoding: 'utf8' }).matchAll(/xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">([^<]*)</g)].map((m) => ({ text: m[5] as string, x0: Number(m[1]), y0: Number(m[2]), x1: Number(m[3]), y1: Number(m[4]) })));
/** Horizontal extents (points) of dark runs at least `min` points long in the pixel rows between two heights, drawn by poppler at 144 dpi. */
function bars(bytes: Uint8Array, min: number): Array<{ y: number; x0: number; x1: number }> {
  return withFile(bytes, (file, dir) => {
    execFileSync('pdftoppm', ['-r', '144', '-gray', '-singlefile', file, path.join(dir, 'p')]);
    const pgm = fs.readFileSync(path.join(dir, 'p.pgm'));
    const head = /^P5\s+(\d+)\s+(\d+)\s+255\s/.exec(pgm.subarray(0, 40).toString('latin1')) as RegExpExecArray;
    const [w, h] = [Number(head[1]), Number(head[2])];
    const px = pgm.subarray(head[0].length);
    const out: Array<{ y: number; x0: number; x1: number }> = [];
    for (let y = 0; y < h; y++) {
      let start = -1;
      for (let x = 0; x <= w; x++) {
        const dark = x < w && (px[y * w + x] as number) < 160;
        if (dark && start < 0) start = x;
        if (!dark && start >= 0) {
          if ((x - start) / 2 >= min) out.push({ y: y / 2, x0: start / 2, x1: x / 2 });
          start = -1;
        }
      }
    }
    return out;
  });
}
const blocks = async (bytes: Uint8Array, rotation = 0): Promise<TextBlockInfo[]> => listPageText(await PDFDocument.load(bytes), 0, rotation).blocks;
const linesOf = (b: TextBlockInfo) => b.lines.map((l) => ({ runs: l.runs, texts: l.texts }));
type Change = Omit<Extract<EditOperation, { kind: 'format-block' }>, 'kind' | 'page' | 'lines' | 'from' | 'to'>;
async function format(bytes: Uint8Array, change: Change, from = 0, to = TEXT.length, index = 0): Promise<Uint8Array> {
  const b = (await blocks(bytes))[index]!;
  return (await applyOperation(bytes, { kind: 'format-block', page: 0, lines: linesOf(b), from, to, ...change })).bytes;
}
const marks = async (bytes: Uint8Array) => {
  const doc = await PDFDocument.load(bytes);
  return readUnderlines(doc.context, pageContentStreams(doc.context, doc.getPages()[0]!.node));
};
const start = TEXT.indexOf('Monday');

describe('underlining existing text', () => {
  it('draws a bar exactly under the chosen word and leaves the text as it was', async () => {
    const before = await plain();
    assert.equal(bars(before, 20).length, 0);
    const out = await format(before, { underline: true }, start, start + 6);
    await assertValidPdf(out, 1, 'underlined');
    const w = words(out).find((x) => x.text === 'Monday')!;
    const drawn = bars(out, 20);
    assert.ok(drawn.length >= 1);
    for (const b of drawn) {
      assert.ok(Math.abs(b.x0 - w.x0) < 1 && Math.abs(b.x1 - w.x1) < 1, JSON.stringify({ b, w }));
      assert.ok(b.y > 792 - 700 && b.y < 792 - 700 + 3, `below the baseline: ${b.y}`);
    }
    assert.deepEqual(words(out).map((x) => x.text), words(before).map((x) => x.text));
    const b = (await blocks(out))[0]!;
    assert.equal(b.text, TEXT);
    assert.equal(b.underline, 'some');
  });

  it('underlines every line of a paragraph, spaces included, and takes it all away again', async () => {
    const out = await format(await plain(), { underline: true });
    const rows = await marks(out);
    assert.equal(rows.length, 2, 'one bar per line');
    assert.equal((await blocks(out))[0]!.underline, 'all');
    const w = words(out);
    assert.ok(Math.abs(rows[0]!.box.x0 - 72) < 0.01 && Math.abs(rows[0]!.box.x1 - w.filter((x) => x.y0 < 95).at(-1)!.x1) < 0.5);
    const off = await format(out, { underline: false });
    assert.equal((await marks(off)).length, 0);
    assert.equal(bars(off, 20).length, 0);
    assert.equal((await blocks(off))[0]!.text, TEXT);
  });

  it('keeps the bar under its word when the text before it changes, also onto another line', async () => {
    const out = await format(await plain(), { underline: true }, start, start + 6);
    const b = (await blocks(out))[0]!;
    const edited = (await applyOperation(out, { kind: 'edit-block', page: 0, lines: linesOf(b), text: TEXT.replace('The committee', 'The whole standing advisory committee') })).bytes;
    const w = words(edited).find((x) => x.text === 'Monday')!;
    const rows = await marks(edited);
    assert.equal(rows.length, 1);
    assert.ok(Math.abs(rows[0]!.box.x0 - w.x0) < 0.6 && Math.abs(rows[0]!.box.x1 - w.x1) < 0.6, JSON.stringify({ r: rows[0], w }));
    assert.ok(Math.abs(792 - rows[0]!.box.y1 - w.y1) < 4, 'on the word’s own line');
    // Deleting the word deletes its bar.
    const b2 = (await blocks(edited))[0]!;
    const gone = (await applyOperation(edited, { kind: 'edit-block', page: 0, lines: linesOf(b2), text: b2.text.replace('Monday ', '') })).bytes;
    assert.equal((await marks(gone)).length, 0);
  });

  it('takes the colour and size of the text, and a line another program drew is left alone', async () => {
    const own = `${PARA} 72 640 200 0.6 re f`;
    const out = await format(await format(await plain(own), { color: { r: 1, g: 0, b: 0 }, size: 18 }), { underline: true });
    const doc = await PDFDocument.load(out);
    const text = Buffer.concat(pageContentStreams(doc.context, doc.getPages()[0]!.node).map((s) => Buffer.from(s.bytes))).toString('latin1');
    assert.match(text, /PWUnderline BMC q [-\d. ]+ cm 1 0 0 rg/);
    assert.match(text, /72 640 200 0\.6 re f/);
    const rows = await marks(out);
    assert.ok(Math.abs(rows[0]!.box.y1 - rows[0]!.box.y0 - 0.9) < 0.01);
  });
});

describe('alignment and width of a paragraph', () => {
  const LONG = 'BT /F1 12 Tf 14.4 TL 72 700 Td (The committee met on Monday and the committee agreed) Tj T* (to meet again on Friday in the main hall of the old) Tj T* (town house.) Tj ET';
  const right = async (bytes: Uint8Array): Promise<number> => Math.max(...words(bytes).map((w) => w.x1));
  const rows = (bytes: Uint8Array): Word[][] => {
    const out = new Map<number, Word[]>();
    for (const w of words(bytes)) out.set(Math.round(w.y0), [...(out.get(Math.round(w.y0)) ?? []), w]);
    return [...out.values()];
  };
  for (const align of ['center', 'right', 'justify'] as const) {
    it(`sets a left-aligned paragraph ${align}, and back to the left`, async () => {
      const before = await plain(LONG);
      const edge = await right(before);
      const out = await format(before, { align }, 0, 1);
      await assertValidPdf(out, 1, align);
      const lines = rows(out);
      lines.forEach((l, i) => {
        const x0 = l[0]!.x0;
        const x1 = l.at(-1)!.x1;
        if (align === 'center') assert.ok(Math.abs((x0 + x1) / 2 - (72 + edge) / 2) < 0.6, `line ${i}: ${x0} ${x1}`);
        if (align === 'right') assert.ok(Math.abs(x1 - edge) < 0.6, `line ${i}: ${x1} not ${edge}`);
        if (align === 'justify') assert.ok(Math.abs(x0 - 72) < 0.6 && (i === lines.length - 1 || Math.abs(x1 - edge) < 0.6), `line ${i}: ${x0} ${x1}`);
      });
      const b = (await blocks(out))[0]!;
      assert.equal(b.text, (await blocks(before))[0]!.text);
      assert.equal(b.align, align);
      const back = await format(out, { align: 'left' }, 0, 1);
      assert.ok(rows(back).every((l) => Math.abs(l[0]!.x0 - 72) < 0.6));
      assert.equal((await blocks(back))[0]!.text, b.text);
    });
  }

  it('centres a single line in the text column of the page', async () => {
    const out = await format(await plain('BT /F1 18 Tf 72 740 Td (A short heading) Tj ET BT /F1 12 Tf 72 600 Td (Body text) Tj ET'), { align: 'center' }, 0, 1);
    const w = words(out).filter((x) => x.y0 < 60);
    const page = (await PDFDocument.load(out)).getPages()[0]!.getWidth();
    assert.ok(Math.abs((w[0]!.x0 + w.at(-1)!.x1) / 2 - page / 2) < 8, JSON.stringify(w));
  });

  it('wraps the paragraph to a narrower width and refuses one that runs into other text', async () => {
    const out = await format(await plain(), { width: 150 }, 0, 1);
    await assertValidPdf(out, 1, 'narrow');
    assert.ok(words(out).every((w) => w.x1 <= 72 + 150 + 1));
    assert.ok(rows(out).length >= 3);
    assert.equal((await blocks(out))[0]!.text, TEXT);
    await assert.rejects(format(await plain(`${PARA} BT /F1 12 Tf 72 655 Td (Right below) Tj ET`), { width: 120 }, 0, 1), /run into other content/);
    await assert.rejects(format(await plain(), { width: 900 }, 0, 1), /run off the page/);
  });
});

describe('moving and deleting text', () => {
  const MIXED = 'BT /F1 12 Tf 14 TL 72 700 Td [(Kern) -120 (ed te) 40 (xt here)] TJ (second line with quote) \' 0.5 0.2 (third line spaced) " ET BT /F1 12 Tf 72 500 Td (Stays put) Tj T* (and so does this) Tj ET';
  it('moves every word by exactly the distance, keeps kerning, and leaves other text alone', async () => {
    const before = await plain(MIXED);
    const b = (await blocks(before)).filter((x) => x.rect.y < 200);
    const lines = b.flatMap(linesOf);
    const { bytes: out } = await applyOperation(before, { kind: 'move-text', page: 0, lines, dx: 40, dy: 60 });
    await assertValidPdf(out, 1, 'moved');
    const was = words(before);
    const now = words(out);
    assert.equal(now.length, was.length);
    was.forEach((w) => {
      const by = w.y0 < 200 ? [40, 60] : [0, 0];
      assert.ok(now.some((n) => n.text === w.text && Math.abs(n.x0 - w.x0 - by[0]!) < 0.02 && Math.abs(n.x1 - w.x1 - by[0]!) < 0.02 && Math.abs(n.y0 - w.y0 - by[1]!) < 0.02), `${w.text} ${JSON.stringify(w)}`);
    });
  });

  for (const angle of [90, 180, 270]) {
    it(`moves right and down as shown on a page turned by ${angle}`, async () => {
      const doc = await PDFDocument.load(await plain('BT /F1 12 Tf 300 400 Td (Middle of the page) Tj ET'));
      doc.getPages()[0]!.setRotation(degrees(angle));
      const before = await doc.save();
      const b = (await blocks(before, angle))[0]!;
      const { bytes: out } = await applyOperation(before, { kind: 'move-text', page: 0, lines: linesOf(b), dx: 25, dy: -35 });
      const a = (await blocks(out, angle))[0]!;
      assert.ok(Math.abs(a.rect.x - b.rect.x - 25) < 0.01 && Math.abs(a.rect.y - b.rect.y + 35) < 0.01, JSON.stringify([a.rect, b.rect]));
    });
  }

  it('takes the underline along, and the moved paragraph can still be edited', async () => {
    const lined = await format(await plain(), { underline: true }, start, start + 6);
    const { bytes: out } = await applyOperation(lined, { kind: 'move-text', page: 0, lines: linesOf((await blocks(lined))[0]!), dx: 30, dy: 100 });
    const w = words(out).find((x) => x.text === 'Monday')!;
    const rows = await marks(out);
    assert.equal(rows.length, 1);
    assert.ok(Math.abs(rows[0]!.box.x0 - w.x0) < 0.6 && Math.abs(rows[0]!.box.x1 - w.x1) < 0.6);
    const b = (await blocks(out))[0]!;
    const edited = (await applyOperation(out, { kind: 'edit-block', page: 0, lines: linesOf(b), text: TEXT.replace('again', 'later') })).bytes;
    assert.equal((await blocks(edited))[0]!.text, TEXT.replace('again', 'later'));
  });

  it('works inside a scaled and shifted graphics state', async () => {
    const before = await plain('q 0.5 0 0 0.5 50 100 cm BT /F1 24 Tf 100 900 Td (Scaled words here) Tj ET Q');
    const { bytes: out } = await applyOperation(before, { kind: 'move-text', page: 0, lines: linesOf((await blocks(before))[0]!), dx: 10, dy: 20 });
    const [a, b] = [words(before)[0]!, words(out)[0]!];
    assert.ok(Math.abs(b.x0 - a.x0 - 10) < 0.02 && Math.abs(b.y0 - a.y0 - 20) < 0.02);
  });

  it('refuses to push text off the page or to tear apart text that continues from it; warns about overlap', async () => {
    const before = await plain();
    const lines = linesOf((await blocks(before))[0]!);
    await assert.rejects(applyOperation(before, { kind: 'move-text', page: 0, lines, dx: 500, dy: 0 }), /run off the page/);
    await assert.rejects(applyOperation(before, { kind: 'move-text', page: 0, lines, dx: 0, dy: 0 }), /already there/);
    const two = await plain(`${PARA} BT /F1 12 Tf 72 600 Td (Below) Tj ET`);
    const r = await applyOperation(two, { kind: 'move-text', page: 0, lines: linesOf((await blocks(two))[0]!), dx: 0, dy: 95 });
    assert.ok(r.warnings.some((w) => w.code === 'text-overlap'));
  });

  it('deletes a paragraph from the content, with its underline', async () => {
    const lined = await format(await plain(`${PARA} BT /F1 12 Tf 72 600 Td (Below) Tj ET`), { underline: true });
    const { bytes: out } = await applyOperation(lined, { kind: 'delete-text', page: 0, lines: linesOf((await blocks(lined))[0]!) });
    await assertValidPdf(out, 1, 'deleted');
    assert.deepEqual(words(out).map((w) => w.text), ['Below']);
    assert.equal((await marks(out)).length, 0);
  });
});
