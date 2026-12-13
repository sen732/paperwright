/**
 * Windows report on Merged2.pdf, page 2 (reproduced in the real Electron application on Windows, 2026-12-13): small capitals set
 * as HTML, where the distance between lines changes with each line's box, were cut into paragraphs of two to four lines, and on
 * that page, which is turned with /Rotate 180, the editor's geometry was measured in the turned page, so the editor opened as a
 * strip a few pixels wide. These tests pin both: whole paragraphs, and geometry in the page's upright frame.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { applyOperation } from '../../src/engine/edit/operations';
import { listPageText, type TextBlockInfo } from '../../src/engine/edit/text-edit';
import type { EditOperation } from '../../src/engine/edit/types';
import { assertValidPdf } from '../support/edit-assertions';
import { HTML_BIG, HTML_CENTRE, HTML_PARAGRAPHS, htmlParagraphText, htmlSmallCapsPdf } from '../support/html-small-caps-fixture';

const listing = async (bytes: Uint8Array, rotation = 0) => listPageText(await PDFDocument.load(bytes), 0, rotation);
const edit = (b: TextBlockInfo, text: string): EditOperation => ({ kind: 'edit-block', page: 0, lines: b.lines.map((l) => ({ runs: l.runs, texts: l.texts })), text });
const describeBlocks = (bs: TextBlockInfo[]): string => bs.map((b) => `${b.lines.length} lines: ${b.text.slice(0, 30)}`).join(' / ');

describe('small capitals set as HTML (line spacing varies with each line) - Merged2.pdf page 2', () => {
  it('each paragraph is one centred small-capitals paragraph with all its lines', async () => {
    const l = await listing(await htmlSmallCapsPdf());
    assert.equal(l.blocks.length, HTML_PARAGRAPHS.length, describeBlocks(l.blocks));
    l.blocks.forEach((b, i) => {
      assert.equal(b.lines.length, (HTML_PARAGRAPHS[i] as string[]).length, describeBlocks(l.blocks));
      assert.ok(b.smallCaps, `paragraph ${i + 1} is small capitals`);
      assert.ok(b.reflowable, String(b.reason));
      assert.equal(b.align, 'center');
      assert.equal(b.text, htmlParagraphText(i), 'the text as typed');
      assert.equal(b.fontSize, HTML_BIG);
    });
  });

  it('the leading is the mean line distance, so a one-line-height editor ends on the last line', async () => {
    const b = (await listing(await htmlSmallCapsPdf())).blocks[0] as TextBlockInfo;
    const first = b.lines[0]!.rect.y;
    const last = b.lines[b.lines.length - 1]!.rect.y;
    // Line boxes differ in height (full capitals or not), so compare bottoms (baselines plus descent) loosely.
    assert.ok(Math.abs(b.leading * (b.lines.length - 1) - (last - first)) < 4, `leading ${b.leading} over ${b.lines.length} lines vs ${last - first}`);
  });

  it('on a page with /Rotate 180 the paragraphs are the same and the geometry is in the upright frame', async () => {
    const bytes = await htmlSmallCapsPdf({ rotate180: true, watermark: true });
    const turned = await listing(bytes, 180);
    const upright = await listing(await htmlSmallCapsPdf({ watermark: true }), 0);
    assert.equal(turned.textRotation, 180);
    assert.equal(turned.frameWidth, 612);
    assert.equal(turned.frameHeight, 792);
    assert.equal(upright.textRotation, 0);
    assert.equal(turned.blocks.length, HTML_PARAGRAPHS.length, describeBlocks(turned.blocks));
    turned.blocks.forEach((b, i) => {
      const u = upright.blocks[i] as TextBlockInfo;
      assert.equal(b.text, u.text);
      // Baseline and left edges are measured in the upright frame: the same numbers as on the unturned page.
      assert.ok(Math.abs(b.baseline - u.baseline) < 1e-6, `baseline ${b.baseline} vs ${u.baseline}`);
      assert.ok(Math.abs(b.firstLeft - u.firstLeft) < 1e-6 && Math.abs(b.bodyLeft - u.bodyLeft) < 1e-6);
      assert.deepEqual(b.frameRect, u.rect);
      // The box as shown is the upright box turned half a turn on the page.
      assert.ok(Math.abs(b.rect.x - (612 - u.rect.x - u.rect.width)) < 1e-6 && Math.abs(b.rect.y - (792 - u.rect.y - u.rect.height)) < 1e-6);
      // The first line's start lies inside the paragraph's upright box, left of its centre (centred text).
      assert.ok(b.firstLeft >= b.frameRect.x - 0.01 && b.firstLeft < HTML_CENTRE, `firstLeft ${b.firstLeft}`);
      assert.ok(b.baseline > b.frameRect.y && b.baseline < b.frameRect.y + b.frameRect.height, 'the first baseline is inside the box');
    });
  });

  it('editing the paragraph keeps it one small-capitals paragraph; the saved file is valid', async () => {
    const bytes = await htmlSmallCapsPdf({ rotate180: true, watermark: true });
    const doc = await PDFDocument.load(bytes);
    const b = listPageText(doc, 0, 180).blocks[0] as TextBlockInfo;
    const typed = `So it is. ${b.text}`;
    const out = await applyOperation(bytes, edit(b, typed));
    const after = await listing(out.bytes, 180);
    assert.equal(after.blocks.length, HTML_PARAGRAPHS.length, describeBlocks(after.blocks));
    assert.equal(after.blocks[0]!.text, typed);
    assert.ok(after.blocks[0]!.smallCaps);
    assert.equal(after.blocks[1]!.text, htmlParagraphText(1), 'the next paragraph is untouched');
    assert.equal((await PDFDocument.load(out.bytes)).getPages()[0]!.getRotation().angle, 180, 'the page stays turned');
    await assertValidPdf(out.bytes, 1, 'edited html small caps');
  });
});
