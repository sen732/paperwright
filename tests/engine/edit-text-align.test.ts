/**
 * Paragraphs that are centred, right-aligned or justified (Windows report at 4f4bb05: the editor treated such lines as separate
 * one-line paragraphs, laid them out left-aligned in another font, and covered only part of the sentence). They are recognised
 * as paragraphs, and an edit keeps them centred / flush right / justified.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { applyOperation } from '../../src/engine/edit/operations';
import { listPageText, type TextBlockInfo } from '../../src/engine/edit/text-edit';
import type { EditOperation } from '../../src/engine/edit/types';
import { createNodePdfEngine } from '../../src/engine/node/node-engine';
import { assertValidPdf } from '../support/edit-assertions';
import { buildPdf, helvetica } from '../support/text-edit-fixtures';

const SIZE = 12;
const LEADING = 14.4;
const TEXT = 'The quick brown fox jumps over the lazy dog while the committee reviews every clause of the agreement, and nobody notices that the deadline for the final response was moved forward by two full weeks.';
const LEFT = 90;
const RIGHT = 522;

let widthOf: (s: string) => number = () => NaN;
let measured = false;
async function ready(): Promise<void> {
  if (measured) return;
  measured = true;
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  widthOf = (s) => font.widthOfTextAtSize(s, SIZE);
}
const wrap = (text: string, width: number): string[] => {
  const out: string[] = [];
  let line = '';
  for (const word of text.split(' ')) {
    const next = line === '' ? word : `${line} ${word}`;
    if (line !== '' && widthOf(next) > width) {
      out.push(line);
      line = word;
    } else line = next;
  }
  out.push(line);
  return out;
};
const esc = (s: string): string => s.replace(/[\\()]/g, '\\$&');
type Kind = 'left' | 'center' | 'right' | 'justify';
/** A paragraph laid out like a word processor does: each line placed by position; justified lines are written word by word. */
async function paragraph(kind: Kind, top = 700, text = TEXT, wordByWord = false): Promise<string> {
  await ready();
  const lines = wrap(text, RIGHT - LEFT);
  const ops: string[] = [];
  lines.forEach((line, i) => {
    const y = top - i * LEADING;
    const w = widthOf(line);
    const last = i === lines.length - 1;
    if (kind === 'justify' && !last) {
      const words = line.split(' ');
      const gap = (RIGHT - LEFT - words.reduce((n, x) => n + widthOf(x), 0)) / (words.length - 1);
      let x = LEFT;
      for (const word of words) {
        ops.push(`BT /F1 ${SIZE} Tf ${x.toFixed(3)} ${y} Td (${esc(word)}) Tj ET`);
        x += widthOf(word) + gap;
      }
      return;
    }
    const x = kind === 'center' ? (LEFT + RIGHT) / 2 - w / 2 : kind === 'right' ? RIGHT - w : LEFT;
    if (wordByWord) {
      let wx = x;
      for (const word of line.split(' ')) {
        ops.push(`BT /F1 ${SIZE} Tf ${wx.toFixed(3)} ${y} Td (${esc(word)}) Tj ET`);
        wx += widthOf(`${word} `);
      }
    } else ops.push(`BT /F1 ${SIZE} Tf ${x.toFixed(3)} ${y} Td (${esc(line)}) Tj ET`);
  });
  return ops.join('\n');
}
const build = async (content: string): Promise<Uint8Array> => buildPdf([{ content, fonts: [helvetica()] }]);
const listing = async (bytes: Uint8Array) => listPageText(await PDFDocument.load(bytes), 0, 0);
const edit = (b: TextBlockInfo, text: string): EditOperation => ({ kind: 'edit-block', page: 0, lines: b.lines.map((l) => ({ runs: l.runs, texts: l.texts })), text });
const edges = (b: TextBlockInfo) => b.lines.map((l) => ({ left: l.rect.x, right: l.rect.x + l.rect.width, centre: l.rect.x + l.rect.width / 2, text: l.text }));
async function textOf(bytes: Uint8Array): Promise<string> {
  const s = await createNodePdfEngine().open(bytes);
  try {
    return (await s.getText(1)).replace(/\s+/g, ' ').trim();
  } finally {
    await s.destroy();
  }
}

describe('aligned paragraphs', () => {
  for (const kind of ['left', 'center', 'right', 'justify'] as const) {
    it(`a ${kind} paragraph is one paragraph, recognised as ${kind}, in one editable piece`, async () => {
      const l = await listing(await build(await paragraph(kind)));
      assert.equal(l.blocks.length, 1, `lines: ${l.lines.map((x) => x.text.slice(0, 12)).join(' | ')}`);
      const b = l.blocks[0] as TextBlockInfo;
      assert.equal(b.align, kind);
      assert.ok(b.reflowable, String(b.reason));
      assert.ok(b.lines.length >= 3);
      assert.equal(b.text, TEXT);
    });
  }

  it('a centred paragraph set word by word is also one paragraph', async () => {
    const b = (await listing(await build(await paragraph('center', 700, TEXT, true)))).blocks;
    assert.equal(b.length, 1);
    assert.equal(b[0]!.align, 'center');
    assert.equal(b[0]!.text, TEXT);
  });

  it('a column of short right-aligned numbers is not taken for a right-aligned or centred paragraph', async () => {
    const content = ['12.50', '8.00', '103.25', '7.10'].map((t, i) => `BT /F1 12 Tf ${(500 - (t.length * 6.7)).toFixed(1)} ${700 - i * 14.4} Td (${t}) Tj ET`).join('\n');
    const blocks = (await listing(await build(content))).blocks;
    assert.ok(blocks.every((b) => b.align === 'left'), blocks.map((b) => b.align).join());
  });

  it('editing a centred paragraph keeps every line centred on the same axis, and the PDF text is the new text', async () => {
    const bytes = await build(await paragraph('center'));
    const before = (await listing(bytes)).blocks[0] as TextBlockInfo;
    // Line boxes are a little wider than the letters, so the reference is the paragraph as it was, not the numbers it was built from.
    const axis = edges(before).reduce((n, e) => n + e.centre, 0) / before.lines.length;
    const text = before.text.replace('quick brown fox', 'slow red fox, who is also quite shy,');
    const out = (await applyOperation(bytes, edit(before, text))).bytes;
    await assertValidPdf(out, 1, 'centred paragraph edited');
    const after = (await listing(out)).blocks;
    assert.equal(after.length, 1, 'still one paragraph after the edit');
    assert.equal(after[0]!.align, 'center');
    for (const e of edges(after[0]!)) assert.ok(Math.abs(e.centre - axis) <= 2.5, `“${e.text.slice(0, 15)}” is centred at ${e.centre.toFixed(2)}, the axis is ${axis}`);
    assert.equal(after[0]!.text, text);
    assert.match(await textOf(out), /slow red fox, who is also quite shy,/);
    for (const e of edges(after[0]!)) assert.ok(e.right - e.left <= before.rect.width + 1, 'no line is wider than the paragraph was');
  });

  it('editing a right-aligned paragraph keeps every line against the same right edge', async () => {
    const bytes = await build(await paragraph('right'));
    const before = (await listing(bytes)).blocks[0] as TextBlockInfo;
    const edge = edges(before).reduce((n, e) => n + e.right, 0) / before.lines.length;
    const text = before.text.replace('lazy dog', 'very sleepy old dog');
    const out = (await applyOperation(bytes, edit(before, text))).bytes;
    await assertValidPdf(out, 1, 'right-aligned paragraph edited');
    const after = (await listing(out)).blocks[0] as TextBlockInfo;
    assert.equal(after.align, 'right');
    for (const e of edges(after)) assert.ok(Math.abs(e.right - edge) <= 2.5, `“${e.text.slice(0, 15)}” ends at ${e.right.toFixed(2)}, the edge was ${edge.toFixed(2)}`);
    assert.equal(after.text, text);
  });

  it('editing a justified paragraph keeps every line but the last flush on both edges, the last line short and on the left', async () => {
    const bytes = await build(await paragraph('justify'));
    const before = (await listing(bytes)).blocks[0] as TextBlockInfo;
    const text = before.text.replace('committee reviews', 'committee carefully reviews');
    const out = (await applyOperation(bytes, edit(before, text))).bytes;
    await assertValidPdf(out, 1, 'justified paragraph edited');
    const after = (await listing(out)).blocks[0] as TextBlockInfo;
    assert.equal(after.align, 'justify');
    assert.equal(after.text, text);
    const ref = edges(before)[0] as { left: number; right: number };
    const e = edges(after);
    e.slice(0, -1).forEach((l) => {
      assert.ok(Math.abs(l.left - ref.left) <= 2.5, `“${l.text.slice(0, 15)}” starts at ${l.left.toFixed(2)}, it was ${ref.left.toFixed(2)}`);
      assert.ok(Math.abs(l.right - ref.right) <= 2.5, `“${l.text.slice(0, 15)}” ends at ${l.right.toFixed(2)}, it was ${ref.right.toFixed(2)}`);
    });
    assert.ok(Math.abs(e[e.length - 1]!.left - ref.left) <= 2.5 && e[e.length - 1]!.right < ref.right - 5, 'the last line is on the left and not stretched');
    assert.match(await textOf(out), /committee carefully reviews/);
  });

  it('a line that is not changed is left exactly as it was', async () => {
    const bytes = await build(await paragraph('center'));
    const before = (await listing(bytes)).blocks[0] as TextBlockInfo;
    const out = (await applyOperation(bytes, edit(before, `${before.text.slice(0, -1)}!`))).bytes;
    const after = (await listing(out)).blocks[0] as TextBlockInfo;
    assert.equal(after.lines[0]!.text, before.lines[0]!.text);
    assert.equal(after.lines[0]!.rect.x, before.lines[0]!.rect.x);
    assert.equal(after.lines[0]!.rect.y, before.lines[0]!.rect.y);
  });

  it('growing a centred paragraph into content below is refused and changes nothing', async () => {
    const own = await paragraph('center');
    const lines = wrap(TEXT, RIGHT - LEFT).length;
    const below = `BT /F1 12 Tf 90 ${700 - lines * LEADING + 1} Td (A table caption sits right below the paragraph) Tj ET`;
    const bytes = await build(`${own}\n${below}`);
    const b = (await listing(bytes)).blocks[0] as TextBlockInfo;
    await assert.rejects(applyOperation(bytes, edit(b, `${b.text} And a good many more words that cannot possibly fit on the same lines as before, so another line is needed.`)), /space below the paragraph/);
  });
});
