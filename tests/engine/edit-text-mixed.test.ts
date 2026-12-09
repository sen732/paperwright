/**
 * Paragraphs that mix typefaces and colours at one size (a bold word, a red word): one paragraph, edited as text, every
 * character keeping its own style through reflow; unsafe mixes (another size) stay refused.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { pageContentStreams, readPageText } from '../../src/engine/content/text-runs';
import { applyOperation } from '../../src/engine/edit/operations';
import { listPageText, type TextBlockInfo } from '../../src/engine/edit/text-edit';
import type { EditOperation } from '../../src/engine/edit/types';
import { PaperwrightError } from '../../src/shared/errors';
import { assertValidPdf } from '../support/edit-assertions';
import { MARKUP, PLAIN, mixedPdf, type Kind } from '../support/mixed-style-fixture';

const listing = async (bytes: Uint8Array) => listPageText(await PDFDocument.load(bytes), 0, 0);
const edit = (b: TextBlockInfo, text: string): EditOperation => ({ kind: 'edit-block', page: 0, lines: b.lines.map((l) => ({ runs: l.runs, texts: l.texts })), text });

/** Every non-space character of the page with the typeface and colour it is drawn in: "w:bold", "d:red". */
async function styled(bytes: Uint8Array): Promise<string> {
  const doc = await PDFDocument.load(bytes);
  const leaf = doc.getPages()[0]!.node;
  const runs = readPageText(doc.context, leaf, pageContentStreams(doc.context, leaf)).runs.filter((r) => r.text.trim() !== '');
  // Words in reading order (top to bottom, left to right), each tagged with its style.
  runs.sort((a, b) => b.matrix[5] - a.matrix[5] || a.matrix[4] - b.matrix[4]);
  return runs.map((r) => `${r.text.trim()}${/Bold/.test(r.font.baseFont ?? '') ? ':b' : ''}${r.color === 'rgb(255,0,0)' ? ':r' : ''}`).join(' ');
}
const tagged = (markup: string): string => markup.split(' ').map((w) => (w.startsWith('*') ? `${w.slice(1, -1)}:b` : w.startsWith('^') ? `${w.slice(1, -1)}:r` : w)).join(' ');

describe('a paragraph that mixes typefaces and colours', () => {
  for (const kind of ['left', 'center', 'justify'] as Kind[]) {
    it(`${kind}: is one paragraph with the text as typed`, async () => {
      const bytes = await mixedPdf(MARKUP, kind);
      const l = await listing(bytes);
      assert.equal(l.blocks.length, 1, l.blocks.map((b) => JSON.stringify(b.lines.map((x) => x.text))).join(' / '));
      const b = l.blocks[0] as TextBlockInfo;
      assert.ok(b.reflowable, String(b.reason));
      assert.ok(b.mixedStyles);
      assert.equal(b.text, PLAIN);
      assert.equal(b.align, kind);
      assert.ok(!b.bold, 'the paragraph is shown in the style most of it has');
    });

    it(`${kind}: editing a plain word keeps the bold and red words bold and red, valid output, same alignment`, async () => {
      const bytes = await mixedPdf(MARKUP, kind);
      const b = (await listing(bytes)).blocks[0] as TextBlockInfo;
      const text = PLAIN.replace('reviewed', 'carefully reviewed');
      const out = (await applyOperation(bytes, edit(b, text))).bytes;
      await assertValidPdf(out, 1, `${kind} mixed edited`);
      const after = (await listing(out)).blocks;
      assert.equal(after.length, 1, after.map((x) => JSON.stringify(x.lines.map((l) => l.text))).join(' / '));
      assert.equal(after[0]!.text, text);
      // A centred paragraph whose lines come out nearly equally wide cannot be told from a justified one by shape alone, so centring is checked by position.
      if (kind === 'center') {
        const axis = (b.rect.x + b.rect.x + b.rect.width) / 2;
        for (const l of after[0]!.lines) assert.ok(Math.abs(l.rect.x + l.rect.width / 2 - axis) <= 3, `“${l.text.slice(0, 20)}” is centred at ${(l.rect.x + l.rect.width / 2).toFixed(1)}, the axis is ${axis.toFixed(1)}`);
      } else assert.equal(after[0]!.align, kind);
      const words = (await styled(out)).split(' ');
      for (const w of ['agreement:b', 'second:b', 'final:r']) assert.ok(words.includes(w), `${w} survives in ${words.filter((x) => x.includes(':')).join(' ')}`);
      assert.ok(!words.some((x) => /^(committee|carefully|reviewed)/.test(x) && x.includes(':')), 'plain words stay plain');
      assert.equal(words.filter((x) => x.includes(':')).length, 3, 'nothing else became bold or red');
    });
  }

  it('typing inside a bold word makes the new letters bold, and the words around it stay as they were', async () => {
    const bytes = await mixedPdf(MARKUP);
    const b = (await listing(bytes)).blocks[0] as TextBlockInfo;
    const out = (await applyOperation(bytes, edit(b, PLAIN.replace('agreement', 'agreements')))).bytes;
    const words = (await styled(out)).split(' ');
    assert.ok(words.some((w) => w === 'agreements:b'), words.join(' '));
    assert.ok(words.includes('second:b') && words.includes('final:r'));
  });

  it('a much longer text wraps onto more lines and keeps styles in the right words; nothing else on the page moves', async () => {
    const extra = 'BT /F1 12 Tf 90 560 Td (Unrelated text far below.) Tj ET';
    const bytes = await mixedPdf(MARKUP, 'left', 700, extra);
    const b = (await listing(bytes)).blocks.find((x) => x.mixedStyles) as TextBlockInfo;
    const text = `${PLAIN} Then the chair added another long sentence about the schedule of the remaining sections.`;
    const out = (await applyOperation(bytes, edit(b, text))).bytes;
    await assertValidPdf(out, 1, 'mixed grown');
    const after = (await listing(out)).blocks;
    assert.ok(after.some((x) => x.text === text));
    assert.ok(after.some((x) => x.text === 'Unrelated text far below.'));
    const words = (await styled(out)).split(' ');
    assert.ok(words.includes('agreement:b') && words.includes('second:b') && words.includes('final:r'));
  });

  it('an edit in a later line leaves the earlier lines as they were (same text, same place)', async () => {
    const bytes = await mixedPdf(MARKUP);
    const b = (await listing(bytes)).blocks[0] as TextBlockInfo;
    const out = (await applyOperation(bytes, edit(b, PLAIN.replace('early', 'late')))).bytes;
    const a = (await listing(out)).blocks[0] as TextBlockInfo;
    assert.equal(a.lines[0]!.text, b.lines[0]!.text);
    assert.deepEqual(a.lines[0]!.rect, b.lines[0]!.rect);
    assert.deepEqual(a.lines[0]!.runs, b.lines[0]!.runs, 'the first line is made of the very same text operations');
    assert.equal(a.text, PLAIN.replace('early', 'late'));
  });

  it('a word of another size keeps the paragraph refused, with the page untouched', async () => {
    const markup = 'The committee reviewed every clause of the agreement carefully, and nobody objected to the final wording of the second section, so the chair closed the meeting early and thanked everyone.';
    const bytes = await mixedPdf(markup);
    // Re-size one word by editing the content stream text.
    const doc = await PDFDocument.load(bytes);
    const streams = pageContentStreams(doc.context, doc.getPages()[0]!.node);
    const src = Buffer.from(streams[0]!.bytes).toString('latin1').replace('/F1 12 Tf 1 0 0 1 ', '/F1 12 Tf 1 0 0 1 ').replace(/\/F1 12 Tf (1 0 0 1 [\d.]+ [\d.]+ Tm \(agreement\))/, '/F1 18 Tf $1');
    const big = await (await import('../support/text-edit-fixtures')).buildPdf([{ content: src, fonts: [(await import('../support/text-edit-fixtures')).helvetica('F1')] }]);
    const l = await listing(big);
    const blockWith = l.blocks.find((x) => x.text.includes('committee'));
    if (blockWith?.reflowable) {
      await assert.rejects(applyOperation(big, edit(blockWith, blockWith.text.replace('reviewed', 'studied'))), PaperwrightError);
    } else assert.ok(blockWith?.reason);
  });
});
