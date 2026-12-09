/**
 * Splitting a paragraph: a line feed in the new text ends the paragraph there. The rest becomes a paragraph of its own, written
 * below with a paragraph gap between, in the page's own font and content stream. Nothing else moves; if the extra lines would run
 * into other content the edit is refused and the file is left alone.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { applyOperation } from '../../src/engine/edit/operations';
import { listPageText, type TextBlockInfo } from '../../src/engine/edit/text-edit';
import type { EditOperation } from '../../src/engine/edit/types';
import { PaperwrightError } from '../../src/shared/errors';
import { assertValidPdf } from '../support/edit-assertions';
import { SENTENCE, smallCapsPdf } from '../support/small-caps-fixture';
import { buildPdf, helvetica } from '../support/text-edit-fixtures';

const PARA = 'BT /F1 12 Tf 14.4 TL 72 700 Td (Paperwright edits the words of a paragraph) Tj T* (and wraps them to the width of the) Tj T* (original lines.) Tj ET';
const TEXT = 'Paperwright edits the words of a paragraph and wraps them to the width of the original lines.';
const listing = async (bytes: Uint8Array) => listPageText(await PDFDocument.load(bytes), 0, 0);
const edit = (b: TextBlockInfo, text: string): EditOperation => ({ kind: 'edit-block', page: 0, lines: b.lines.map((l) => ({ runs: l.runs, texts: l.texts })), text });

describe('splitting a paragraph with a paragraph break', () => {
  it('writes two paragraphs, separated by a paragraph gap, with the text in order and valid output', async () => {
    const bytes = await buildPdf([{ content: PARA, fonts: [helvetica()] }]);
    const before = (await listing(bytes)).blocks[0] as TextBlockInfo;
    assert.equal(before.text, TEXT);
    const out = (await applyOperation(bytes, edit(before, 'Paperwright edits the words of a paragraph\nand wraps them to the width of the original lines.'))).bytes;
    await assertValidPdf(out, 1, 'paragraph split');
    const after = (await listing(out)).blocks;
    assert.equal(after.length, 2, after.map((b) => JSON.stringify(b.lines.map((x) => x.text))).join(' / '));
    assert.equal(after[0]!.text, 'Paperwright edits the words of a paragraph');
    assert.equal(after[1]!.text, 'and wraps them to the width of the original lines.');
    const y0 = after[0]!.lines.at(-1)!.rect.y;
    const y1 = after[1]!.lines[0]!.rect.y;
    assert.ok(Math.abs(Math.abs(y0 - y1) - 2.6 * 12) <= 1.5, `the paragraphs are 2.6 em apart, more than any line spacing read as one paragraph (${Math.abs(y0 - y1).toFixed(1)} pt between their lines)`);
    assert.ok(Math.abs(after[1]!.lines[0]!.rect.x - 72) <= 0.5, 'the new paragraph starts at the left edge');
  });

  it('a split in the middle of a line, then editing each part on its own, keeps both', async () => {
    const bytes = await buildPdf([{ content: PARA, fonts: [helvetica()] }]);
    const before = (await listing(bytes)).blocks[0] as TextBlockInfo;
    const split = (await applyOperation(bytes, edit(before, 'Paperwright edits the words of\na paragraph and wraps them to the width of the original lines.'))).bytes;
    const [a, b] = (await listing(split)).blocks as [TextBlockInfo, TextBlockInfo];
    assert.equal(a.text, 'Paperwright edits the words of');
    const second = (await applyOperation(split, edit(b, 'a paragraph and wraps them to the width of the ORIGINAL lines.'))).bytes;
    const after = (await listing(second)).blocks;
    assert.equal(after.length, 2);
    assert.equal(after[0]!.text, 'Paperwright edits the words of');
    assert.equal(after[1]!.text, 'a paragraph and wraps them to the width of the ORIGINAL lines.');
    await assertValidPdf(second, 1, 'split then edited');
  });

  it('is refused, with the file untouched, when the lines would run into other text', async () => {
    const content = `${PARA} BT /F1 12 Tf 72 640 Td (Other text just below.) Tj ET`;
    const bytes = await buildPdf([{ content, fonts: [helvetica()] }]);
    const before = (await listing(bytes)).blocks.find((b) => b.text === TEXT) as TextBlockInfo;
    assert.ok(before);
    await assert.rejects(
      applyOperation(bytes, edit(before, 'Paperwright edits\nthe words of a paragraph\nand wraps them to the width\nof the original lines.')),
      (e: unknown) => e instanceof PaperwrightError && /nothing else is moved/.test(e.message),
    );
  });

  it('empty paragraphs are dropped and an ordinary edit (no line feed) behaves as before', async () => {
    const bytes = await buildPdf([{ content: PARA, fonts: [helvetica()] }]);
    const before = (await listing(bytes)).blocks[0] as TextBlockInfo;
    const out = (await applyOperation(bytes, edit(before, `\n${TEXT.replace('original', 'new')}\n\n`))).bytes;
    const after = (await listing(out)).blocks;
    assert.equal(after.length, 1);
    assert.equal(after[0]!.text, TEXT.replace('original', 'new'));
  });

  it('a control character other than the paragraph break is still refused', async () => {
    const bytes = await buildPdf([{ content: PARA, fonts: [helvetica()] }]);
    const before = (await listing(bytes)).blocks[0] as TextBlockInfo;
    await assert.rejects(applyOperation(bytes, edit(before, 'a\tb')), (e: unknown) => e instanceof PaperwrightError && /control character/.test(e.message));
  });

  it('a centred paragraph keeps its centre line in both parts', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const lines = ['Centred lines look like this one', 'and this second line is a little longer', 'third line'];
    const content = `BT /F1 12 Tf ${lines.map((l, i) => `1 0 0 1 ${(306 - font.widthOfTextAtSize(l, 12) / 2).toFixed(3)} ${(700 - i * 14.4).toFixed(2)} Tm (${l}) Tj`).join(' ')} ET`;
    const bytes = await buildPdf([{ content, fonts: [helvetica()] }]);
    const before = (await listing(bytes)).blocks[0] as TextBlockInfo;
    assert.equal(before.align, 'center');
    const axis = before.lines.reduce((n, l) => n + l.rect.x + l.rect.width / 2, 0) / before.lines.length;
    const out = (await applyOperation(bytes, edit(before, 'Centred lines look like this one\nand this second line is a little longer third line'))).bytes;
    await assertValidPdf(out, 1, 'centred paragraph split');
    const after = (await listing(out)).blocks;
    assert.equal(after.length, 2);
    for (const b of after) for (const l of b.lines) assert.ok(Math.abs(l.rect.x + l.rect.width / 2 - axis) <= 2.5, `“${l.text}” is centred at ${(l.rect.x + l.rect.width / 2).toFixed(1)}, the axis is ${axis.toFixed(1)}`);
  });

  it('small capitals set glyph by glyph split into two paragraphs, each still small capitals at the right sizes', async () => {
    const bytes = await smallCapsPdf({ text: SENTENCE });
    const before = (await listing(bytes)).blocks[0] as TextBlockInfo;
    const head = 'It is the 41st Millennium.';
    const out = (await applyOperation(bytes, edit(before, `${head}\n${SENTENCE.slice(head.length + 1)}`))).bytes;
    await assertValidPdf(out, 1, 'small capitals split');
    const after = (await listing(out)).blocks;
    assert.equal(after.length, 2, after.map((b) => JSON.stringify(b.lines.map((x) => x.text))).join(' / '));
    assert.equal(after[0]!.text, head);
    assert.equal(after[1]!.text, SENTENCE.slice(head.length + 1));
    assert.ok(after.every((b) => b.smallCaps && b.align === 'center'));
  });
});

describe('merging two paragraphs', () => {
  const TWO = 'BT /F1 12 Tf 14.4 TL 72 700 Td (Paperwright edits the words of a paragraph) Tj T* (and wraps them to the width of the) Tj ET BT /F1 12 Tf 14.4 TL 72 640 Td (A second paragraph follows here.) Tj T* (It has two lines.) Tj ET';
  const join = (a: TextBlockInfo, b: TextBlockInfo, text: string): EditOperation => ({ kind: 'edit-block', page: 0, mergeAt: a.lines.length, lines: [...a.lines, ...b.lines].map((l) => ({ runs: l.runs, texts: l.texts })), text });

  it('joins the second paragraph to the first, reflowed into the first one’s lines, and nothing else changes', async () => {
    const bytes = await buildPdf([{ content: TWO, fonts: [helvetica()] }]);
    const [a, b] = (await listing(bytes)).blocks as [TextBlockInfo, TextBlockInfo];
    assert.equal((await listing(bytes)).blocks.length, 2);
    const text = `${a.text} ${b.text}`;
    const out = (await applyOperation(bytes, join(a, b, text))).bytes;
    await assertValidPdf(out, 1, 'paragraphs merged');
    const after = (await listing(out)).blocks;
    assert.equal(after.length, 1, after.map((x) => JSON.stringify(x.lines.map((l) => l.text))).join(' / '));
    assert.equal(after[0]!.text, text);
    assert.ok(Math.abs(after[0]!.lines[0]!.rect.x - 72) <= 0.5);
  });

  it('merging and then splitting at the same place returns to two paragraphs with the same text', async () => {
    const bytes = await buildPdf([{ content: TWO, fonts: [helvetica()] }]);
    const [a, b] = (await listing(bytes)).blocks as [TextBlockInfo, TextBlockInfo];
    const merged = (await applyOperation(bytes, join(a, b, `${a.text} ${b.text}`))).bytes;
    const m = (await listing(merged)).blocks[0] as TextBlockInfo;
    const split = (await applyOperation(merged, edit(m, `${a.text}\n${b.text}`))).bytes;
    const after = (await listing(split)).blocks;
    assert.deepEqual(after.map((x) => x.text), [a.text, b.text]);
    await assertValidPdf(split, 1, 'merged then split');
  });

  it('a paragraph in another font is refused and the file is untouched', async () => {
    const other = 'BT /F1 12 Tf 14.4 TL 72 700 Td (Paperwright edits the words of a paragraph) Tj T* (and wraps them to the width of the) Tj ET BT /F1 18 Tf 72 640 Td (Bigger heading text) Tj ET';
    const bytes = await buildPdf([{ content: other, fonts: [helvetica()] }]);
    const [a, b] = (await listing(bytes)).blocks as [TextBlockInfo, TextBlockInfo];
    await assert.rejects(applyOperation(bytes, join(a, b, `${a.text} ${b.text}`)), (e: unknown) => e instanceof PaperwrightError && /mixes fonts, sizes or colours/.test(e.message));
  });
});
