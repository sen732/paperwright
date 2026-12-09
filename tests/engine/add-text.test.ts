/** New text added by the reader is ordinary page text: it can be edited, split and merged like any other, and the original is untouched. */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { applyOperation } from '../../src/engine/edit/operations';
import { listPageText, type TextBlockInfo } from '../../src/engine/edit/text-edit';
import type { StampSpec } from '../../src/engine/edit/types';
import { assertValidPdf } from '../support/edit-assertions';
import { buildPdf, helvetica } from '../support/text-edit-fixtures';

const spec = (text: string, x: number, y: number, editable = true): StampSpec => ({ text, font: 'Helvetica', bold: false, italic: false, size: 12, color: { r: 0, g: 0, b: 0 }, opacity: 1, anchor: 'top-left', marginX: x, marginY: y, rotation: 0, layer: 'over', pageNumberStart: 1, date: '', batesPrefix: '', batesSuffix: '', batesStart: 1, batesDigits: 6, editable });
const listing = async (bytes: Uint8Array) => listPageText(await PDFDocument.load(bytes), 0, 0);
const BASE = 'BT /F1 14 Tf 72 700 Td (Existing line of text.) Tj ET';

describe('text added by the reader', () => {
  it('is listed as editable text at the place it was put, and a header-style stamp still is not', async () => {
    const bytes = await buildPdf([{ content: BASE, fonts: [helvetica()] }]);
    const out = (await applyOperation(bytes, { kind: 'stamp', pages: [0], specs: [spec('New words here.', 150, 244)] })).bytes;
    await assertValidPdf(out, 1, 'text added');
    const l = await listing(out);
    const added = l.runs.find((r) => r.text === 'New words here.');
    assert.ok(added?.editable, String(added?.reason));
    assert.ok(Math.abs(added.rect.x - 150) <= 0.5);
    const stamped = (await applyOperation(bytes, { kind: 'stamp', pages: [0], specs: [spec('Footer', 150, 700, false)] })).bytes;
    assert.equal((await listing(stamped)).runs.find((r) => r.text === 'Footer')?.editable, false);
  });

  it('can be edited afterwards as a paragraph, and the existing text is untouched', async () => {
    const bytes = await buildPdf([{ content: BASE, fonts: [helvetica()] }]);
    const added = (await applyOperation(bytes, { kind: 'stamp', pages: [0], specs: [spec('New words here.', 150, 244)] })).bytes;
    const block = (await listing(added)).blocks.find((b) => b.text === 'New words here.') as TextBlockInfo;
    assert.ok(block?.reflowable, String(block?.reason));
    const out = (await applyOperation(added, { kind: 'edit-block', page: 0, lines: block.lines.map((x) => ({ runs: x.runs, texts: x.texts })), text: 'New words changed.' })).bytes;
    await assertValidPdf(out, 1, 'added text edited');
    const after = await listing(out);
    assert.deepEqual(after.blocks.map((b) => b.text).sort(), ['Existing line of text.', 'New words changed.']);
  });
});
