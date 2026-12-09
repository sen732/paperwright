/**
 * Windows report on Merged2.pdf: small capitals written glyph by glyph (20 pt capitals, 15 pt capitals for the other letters,
 * the space glyph mapped to a tab). The line was split into one-letter "paragraphs", its spaces were read as tabs (drawn eight
 * characters wide by the editor), and the editor offered to edit fragments.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { applyOperation } from '../../src/engine/edit/operations';
import { listPageText, type TextBlockInfo } from '../../src/engine/edit/text-edit';
import type { EditOperation } from '../../src/engine/edit/types';
import { pageContentStreams, readPageText } from '../../src/engine/content/text-runs';
import { assertValidPdf } from '../support/edit-assertions';
import { BIG, SENTENCE, SMALL, SPACE_CODE, smallCapsPdf } from '../support/small-caps-fixture';

const listing = async (bytes: Uint8Array) => listPageText(await PDFDocument.load(bytes), 0, 0);
const edit = (b: TextBlockInfo, text: string): EditOperation => ({ kind: 'edit-block', page: 0, lines: b.lines.map((l) => ({ runs: l.runs, texts: l.texts })), text });
async function runsOf(bytes: Uint8Array) {
  const doc = await PDFDocument.load(bytes);
  const leaf = doc.getPages()[0]!.node;
  return readPageText(doc.context, leaf, pageContentStreams(doc.context, leaf)).runs;
}

describe('small capitals written glyph by glyph (Merged2.pdf structure)', () => {
  it('one centred paragraph, the text as typed, no tab characters, shown as small capitals', async () => {
    const bytes = await smallCapsPdf({ text: SENTENCE });
    const l = await listing(bytes);
    assert.equal(l.blocks.length, 1, l.blocks.map((b) => JSON.stringify(b.lines.map((x) => x.text))).join(' / '));
    const b = l.blocks[0] as TextBlockInfo;
    assert.ok(b.reflowable, String(b.reason));
    assert.ok(b.smallCaps);
    assert.equal(b.align, 'center');
    assert.equal(b.text, SENTENCE);
    assert.ok(!/\t/.test(b.text) && b.lines.every((x) => !/\t/.test(x.text)), 'the spaces are spaces, not tabs');
    assert.ok(b.lines.length >= 4);
    assert.equal(b.fontSize, BIG, 'the nominal size is the full-capital size');
  });

  it('the glyph runs are still one character each and keep their own sizes', async () => {
    const runs = await runsOf(await smallCapsPdf({ text: SENTENCE }));
    assert.ok(runs.every((r) => r.text.length === 1));
    assert.deepEqual([...new Set(runs.map((r) => r.fontSize))].sort(), [SMALL, BIG].sort());
  });

  it('the line "It is the 41st Millennium." is one visual line, not an initial plus fragments', async () => {
    const l = await listing(await smallCapsPdf({ text: SENTENCE }));
    assert.match(l.blocks[0]!.lines[0]!.text, /^It is the 41st Millennium\. For more/);
    assert.equal(l.lines.length, l.blocks[0]!.lines.length, 'every visual line is a line of the paragraph');
  });

  it('a plain space in the font map gives the same result', async () => {
    const l = await listing(await smallCapsPdf({ text: SENTENCE, spaceAs: ' ' }));
    assert.equal(l.blocks.length, 1);
    assert.equal(l.blocks[0]!.text, SENTENCE);
  });

  it('a left-aligned small-capitals paragraph is recognised the same way', async () => {
    const l = await listing(await smallCapsPdf({ text: SENTENCE, align: 'left' }));
    assert.equal(l.blocks.length, 1);
    assert.equal(l.blocks[0]!.align, 'left');
    assert.equal(l.blocks[0]!.text, SENTENCE);
  });

  it('editing a word writes new glyphs at the right sizes, keeps the paragraph centred, and the other lines untouched', async () => {
    const bytes = await smallCapsPdf({ text: SENTENCE });
    const before = (await listing(bytes)).blocks[0] as TextBlockInfo;
    const text = SENTENCE.replace('hundred', 'thousand');
    const out = (await applyOperation(bytes, edit(before, text))).bytes;
    await assertValidPdf(out, 1, 'small capitals edited');
    const after = (await listing(out)).blocks;
    assert.equal(after.length, 1, after.map((b) => JSON.stringify(b.lines.map((x) => x.text))).join(' / '));
    assert.equal(after[0]!.text, text);
    assert.ok(after[0]!.smallCaps);
    const axis = before.lines.reduce((n, x) => n + x.rect.x + x.rect.width / 2, 0) / before.lines.length;
    for (const line of after[0]!.lines) assert.ok(Math.abs(line.rect.x + line.rect.width / 2 - axis) <= 2.5, `“${line.text.slice(0, 15)}” is centred at ${(line.rect.x + line.rect.width / 2).toFixed(1)}, the axis is ${axis.toFixed(1)}`);
    // Sizes: the capitals T and F are 20 pt, the letters of "thousand" are capitals at 15 pt.
    const runs = (await runsOf(out)).filter((r) => r.text.length > 0);
    const text2 = runs.map((r) => Array.from(r.text).map((ch) => `${ch}${r.fontSize === BIG ? '' : '·'}`).join('')).join('');
    assert.match(text2, /T·H·O·U·S·A·N·D·/, 'the new word is written as small capitals');
    assert.ok(runs.filter((r) => r.fontSize === BIG).every((r) => /\p{Lu}/u.test(r.text)), 'only capitals are written at the full size');
    // The first line did not change, so its glyph operations are exactly as they were.
    const original = (await runsOf(bytes)).filter((r) => r.text.length > 0);
    assert.deepEqual(runs.slice(0, 20).map((r) => [r.text, r.fontSize, r.matrix[4]]), original.slice(0, 20).map((r) => [r.text, r.fontSize, r.matrix[4]]));
  });

  it('spaces are written with the font\'s own space glyph, and the text state afterwards is as it was', async () => {
    const bytes = await smallCapsPdf({ text: SENTENCE, extra: 'BT /F1 15 Tf 72 100 Td <0049> Tj ET' });
    const before = (await listing(bytes)).blocks[0] as TextBlockInfo;
    const out = (await applyOperation(bytes, edit(before, SENTENCE.replace('Emperor has sat', 'Emperor often has sat')))).bytes;
    const runs = await runsOf(out);
    const last = runs.filter((r) => r.text.length > 0).pop()!;
    assert.equal(last.fontSize, SMALL, 'a following run still has its own size');
    assert.ok(runs.some((r) => r.codes.includes(SPACE_CODE)));
    await assertValidPdf(out, 1, 'small capitals edited with text after');
  });

  it('a letter the font does not hold is refused with a reason and nothing changes', async () => {
    const bytes = await smallCapsPdf({ text: SENTENCE });
    const before = (await listing(bytes)).blocks[0] as TextBlockInfo;
    await assert.rejects(applyOperation(bytes, edit(before, SENTENCE.replace('hundred', 'zebra'))), /does not have the character “Z”/);
  });

  it('growing into content below is refused', async () => {
    const own = await smallCapsPdf({ text: SENTENCE });
    const l = (await listing(own)).blocks[0] as TextBlockInfo;
    const below = `BT /F1 15 Tf 200 ${700 - l.lines.length * 26 + 2} Td <0049> Tj ET`;
    const bytes = await smallCapsPdf({ text: SENTENCE, extra: below });
    const b = (await listing(bytes)).blocks[0] as TextBlockInfo;
    await assert.rejects(applyOperation(bytes, edit(b, `${b.text} And so many more words are added here that another line is surely needed below.`)), /space below the paragraph/);
  });

  it('a justified paragraph in small capitals is refused, not re-wrapped raggedly', async () => {
    // Every line but the last holds the same words, so all their right edges agree: the paragraph reads as justified.
    const bytes = await smallCapsPdf({ text: Array(10).fill('Aaaa').join(' '), align: 'left', width: 150 });
    const b = (await listing(bytes)).blocks[0] as TextBlockInfo;
    assert.equal(b.align, 'justify', b.lines.map((l) => l.text).join(' | '));
    await assert.rejects(applyOperation(bytes, edit(b, `${b.text} Aaaa`)), /justified/);
  });

  it('text tagged with replacement text (as some browsers write small capitals) is not offered as fragments', async () => {
    const bytes = await smallCapsPdf({ text: SENTENCE, tagged: true });
    const l = await listing(bytes);
    assert.equal(l.blocks.length, 0, 'no fragment of the line is offered for editing');
    assert.ok(l.runs.every((r) => !r.editable), 'every piece is locked');
    assert.ok(l.runs.some((r) => /replacement text|protected text/.test(r.reason ?? '')), 'with a reason');
    // A request made anyway (an old window, a script) is refused too, and the file is not changed.
    const runs = await runsOf(bytes);
    const capital = runs.find((r) => r.fontSize === BIG)!;
    await assert.rejects(applyOperation(bytes, { kind: 'edit-text', page: 0, run: capital.id, text: 'X', expected: capital.text } as unknown as EditOperation), /protected text|replacement text|cannot be edited/);
  });
});
