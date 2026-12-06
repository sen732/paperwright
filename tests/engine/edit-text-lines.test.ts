/**
 * A visual line is often several text operations (word processors split sentences). The interface edits such a line as one
 * piece; the engine spreads the change over the runs it falls in and leaves every other run, and every byte outside the
 * changed strings, alone. (Windows report: the editor opened on one fragment and hid its neighbours.)
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { applyOperation } from '../../src/engine/edit/operations';
import { listPageText } from '../../src/engine/edit/text-edit';
import type { EditOperation } from '../../src/engine/edit/types';
import { createNodePdfEngine } from '../../src/engine/node/node-engine';
import { PaperwrightError } from '../../src/shared/errors';
import { assertValidPdf } from '../support/edit-assertions';
import { buildPdf, helvetica } from '../support/text-edit-fixtures';

const engine = createNodePdfEngine();
// "The quick " is 55.356 pt wide and "brown" 32.676 pt at 12 pt Helvetica, so these three runs touch.
const SPLIT = 'BT /F1 12 Tf 72 700 Td (The quick ) Tj 55.356 0 Td (brown) Tj 32.676 0 Td ( fox jumps) Tj ET';

// Runs are not moved when an edit changes a width, so after an edit the pieces may no longer touch: read them as runs.
const runTexts = async (bytes: Uint8Array) => listPageText(await PDFDocument.load(bytes), 0, 0).runs.map((r) => r.text);
const lines = async (bytes: Uint8Array) => listPageText(await PDFDocument.load(bytes), 0, 0).lines;
const editLine = (l: { runs: string[]; texts: string[] }, text: string): EditOperation => ({ kind: 'edit-line', page: 0, runs: l.runs, expected: l.texts, text });
async function text(bytes: Uint8Array): Promise<string> {
  const s = await engine.open(bytes);
  try {
    return (await s.getText(1)).replace(/\s+/g, ' ').trim();
  } finally {
    await s.destroy();
  }
}

describe('editing a line that is split over several text operations', () => {
  it('lists the touching runs as one line and keeps separate lines, gaps and locked runs apart', async () => {
    const gap = 'BT /F1 12 Tf 72 700 Td (Left) Tj 100 0 Td (Right) Tj ET';
    const two = 'BT /F1 12 Tf 72 700 Td (One) Tj 0 -20 Td (Two) Tj ET';
    const mixed = `${SPLIT} BT /F1 12 Tf 3 Tr 72 600 Td (hidden) Tj ET`;
    const split = await buildPdf([{ content: SPLIT, fonts: [helvetica()] }]);
    const l = await lines(split);
    assert.equal(l.length, 1);
    assert.equal(l[0]!.text, 'The quick brown fox jumps');
    assert.equal(l[0]!.runs.length, 3);
    assert.equal((await lines(await buildPdf([{ content: gap, fonts: [helvetica()] }]))).length, 2, 'a real gap separates lines');
    assert.equal((await lines(await buildPdf([{ content: two, fonts: [helvetica()] }]))).length, 2, 'different baselines are different lines');
    assert.equal((await lines(await buildPdf([{ content: mixed, fonts: [helvetica()] }]))).length, 1);
  });

  it('a change inside one run touches only that run', async () => {
    const bytes = await buildPdf([{ content: SPLIT, fonts: [helvetica()] }]);
    const l = (await lines(bytes))[0]!;
    const out = await applyOperation(bytes, editLine(l, 'The quick brawn fox jumps'));
    await assertValidPdf(out.bytes, 1, 'inside one run');
    assert.equal(await text(out.bytes), 'The quick brawn fox jumps');
    const after = (await lines(out.bytes))[0]!;
    assert.deepEqual(after.texts, ['The quick ', 'brawn', ' fox jumps']);
  });

  it('a change across a run boundary is spread over both runs', async () => {
    const bytes = await buildPdf([{ content: SPLIT, fonts: [helvetica()] }]);
    const l = (await lines(bytes))[0]!;
    const out = await applyOperation(bytes, editLine(l, 'The quiet own fox jumps'));
    assert.equal(await text(out.bytes), 'The quiet own fox jumps');
    assert.deepEqual(await runTexts(out.bytes), ['The quiet ', 'own', ' fox jumps'], 'the third run is untouched');
  });

  it('inserting at the boundary goes to the run before it; at the very start, the first run; deleting a whole run leaves it empty', async () => {
    const bytes = await buildPdf([{ content: SPLIT, fonts: [helvetica()] }]);
    const l = (await lines(bytes))[0]!;
    assert.deepEqual(await runTexts((await applyOperation(bytes, editLine(l, 'The quick very brown fox jumps'))).bytes), ['The quick very ', 'brown', ' fox jumps']);
    assert.deepEqual((await runTexts((await applyOperation(bytes, editLine(l, '>> The quick brown fox jumps'))).bytes))[0], '>> The quick ');
    const removed = await applyOperation(bytes, editLine(l, 'The quick fox jumps'));
    assert.equal(await text(removed.bytes), 'The quick fox jumps');
  });

  it('every byte outside the changed strings is kept, and a failed edit leaves the file untouched', async () => {
    const bytes = await buildPdf([{ content: SPLIT, fonts: [helvetica()] }]);
    const l = (await lines(bytes))[0]!;
    const before = Uint8Array.from(bytes);
    await assert.rejects(applyOperation(bytes, editLine(l, 'The quick 漢字 fox jumps')), (e: unknown) => e instanceof PaperwrightError && /does not have/.test(e.message));
    await assert.rejects(applyOperation(bytes, editLine(l, l.text)), (e: unknown) => e instanceof PaperwrightError);
    await assert.rejects(applyOperation(bytes, { kind: 'edit-line', page: 0, runs: l.runs, expected: ['The quick ', 'WRONG', ' fox jumps'], text: 'x' }), (e: unknown) => e instanceof PaperwrightError);
    assert.deepEqual(bytes, before);
  });

  it('a Tj/TJ mixed line with kerning edits as one line', async () => {
    const content = 'BT /F1 12 Tf 72 700 Td [(Kern) -80 (ed)] TJ 39.648 0 Td ( text) Tj ET';
    const bytes = await buildPdf([{ content, fonts: [helvetica()] }]);
    const l = await lines(bytes);
    assert.equal(l.length, 1, JSON.stringify(l));
    const out = await applyOperation(bytes, editLine(l[0]!, 'Kerned test'));
    assert.equal(await text(out.bytes), 'Kerned test');
  });

  it('watermark and transformed text never join a line and stay locked', async () => {
    const base = await buildPdf([{ content: SPLIT, fonts: [helvetica()] }]);
    const spec = { text: 'CONFIDENTIAL', font: 'Helvetica', bold: false, italic: false, size: 90, color: { r: 1, g: 0, b: 0 }, opacity: 0.3, rotation: 45, anchor: 'center', marginX: 36, marginY: 36, layer: 'over', pageNumberStart: 1, batesDigits: 6, batesStart: 1, batesPrefix: '', batesSuffix: '', date: '2026-12-06' };
    const marked = (await applyOperation(base, { kind: 'stamp', pages: [0], specs: [spec] as never })).bytes;
    const listing = listPageText(await PDFDocument.load(marked), 0, 0);
    assert.equal(listing.lines.length, 1);
    assert.ok(!listing.lines[0]!.text.includes('CONFIDENTIAL'));
    assert.equal(listing.runs.find((r) => r.text === 'CONFIDENTIAL')!.editable, false);
  });
});
