/** Colour, bold and italic for part of a paragraph (or all of it): real operators in the page's own fonts, text and layout unchanged. */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { pageContentStreams, readPageText } from '../../src/engine/content/text-runs';
import { applyOperation } from '../../src/engine/edit/operations';
import { listPageText } from '../../src/engine/edit/text-edit';
import type { EditOperation } from '../../src/engine/edit/types';
import { PaperwrightError } from '../../src/shared/errors';
import { assertValidPdf } from '../support/edit-assertions';
import { MARKUP, mixedPdf } from '../support/mixed-style-fixture';
import { buildPdf, helvetica, simpleSubset } from '../support/text-edit-fixtures';

const TEXT = 'The committee met on Monday and the committee agreed to meet again.';
const plain = (): Promise<Uint8Array> => buildPdf([{ content: 'BT /F1 12 Tf 14.4 TL 72 700 Td (The committee met on Monday and the committee) Tj T* (agreed to meet again.) Tj ET', fonts: [helvetica()] }]);

async function format(bytes: Uint8Array, change: { from: number; to: number; color?: { r: number; g: number; b: number }; bold?: boolean; italic?: boolean }): Promise<Uint8Array> {
  const l = listPageText(await PDFDocument.load(bytes), 0, 0);
  const op: EditOperation = { kind: 'format-block', page: 0, lines: l.blocks[0]!.lines.map((x) => ({ runs: x.runs, texts: x.texts })), ...change };
  return (await applyOperation(bytes, op)).bytes;
}
async function styled(bytes: Uint8Array): Promise<Array<{ text: string; font: string; color: string | null }>> {
  const doc = await PDFDocument.load(bytes);
  const leaf = doc.getPages()[0]!.node;
  return readPageText(doc.context, leaf, pageContentStreams(doc.context, leaf)).runs.filter((r) => r.text.trim() !== '').map((r) => ({ text: r.text, font: r.font.baseFont, color: hex(r.color) }));
}
function hex(css: string | null): string | null {
  const m = css?.match(/^rgb\((\d+),\s*(\d+),\s*(\d+)\)$/);
  return m ? '#' + [m[1], m[2], m[3]].map((v) => Number(v).toString(16).padStart(2, '0')).join('') : css;
}
const joined = (rows: Array<{ text: string }>): string => rows.map((r) => r.text).join('');
const start = TEXT.indexOf('committee');

describe('format a paragraph', () => {
  it('colours a word: only those characters change, the text and the paragraph stay, the file is valid', async () => {
    const out = await format(await plain(), { from: start, to: start + 9, color: { r: 0, g: 0, b: 1 } });
    await assertValidPdf(out, 1, 'coloured');
    const l = listPageText(await PDFDocument.load(out), 0, 0);
    assert.equal(l.blocks.length, 1);
    assert.equal(l.blocks[0]!.text, TEXT);
    const rows = await styled(out);
    assert.equal(joined(rows).replace(/\s/g, ''), TEXT.replace(/\s/g, ''));
    const blue = rows.filter((r) => r.color === '#0000ff');
    assert.equal(joined(blue), 'committee');
    assert.ok(rows.filter((r) => r.color !== '#0000ff').length > 0);
    assert.ok(l.blocks[0]!.mixedStyles);
  });

  it('makes a word bold with the standard bold font, adding it to the page', async () => {
    const out = await format(await plain(), { from: 4, to: 13, bold: true });
    await assertValidPdf(out, 1, 'bold');
    const rows = await styled(out);
    assert.equal(joined(rows.filter((r) => /Bold/.test(r.font))), 'committee');
    assert.ok(rows.some((r) => r.font === 'Helvetica'));
    assert.equal(listPageText(await PDFDocument.load(out), 0, 0).blocks[0]!.text, TEXT);
  });

  it('bold italic and colour for the whole paragraph, then back to regular', async () => {
    const all = { from: 0, to: TEXT.length };
    const bi = await format(await plain(), { ...all, bold: true, italic: true, color: { r: 1, g: 0, b: 0 } });
    await assertValidPdf(bi, 1, 'bold italic');
    const rows = await styled(bi);
    assert.ok(rows.every((r) => r.font === 'Helvetica-BoldOblique' && r.color === '#ff0000'), JSON.stringify(rows));
    const back = await format(bi, { ...all, bold: false, italic: false, color: { r: 0, g: 0, b: 0 } });
    const again = await styled(back);
    assert.ok(again.every((r) => r.font === 'Helvetica' && r.color === '#000000'), JSON.stringify(again));
    assert.equal(listPageText(await PDFDocument.load(back), 0, 0).blocks[0]!.text, TEXT);
  });

  it('a bold word is wider, so the paragraph is wrapped again and stays inside its width', async () => {
    const out = await format(await plain(), { from: 0, to: TEXT.length, bold: true });
    const l = listPageText(await PDFDocument.load(out), 0, 0);
    assert.equal(l.blocks.length, 1);
    for (const line of l.blocks[0]!.lines) assert.ok(line.rect.x + line.rect.width <= 72 + 468 + 1);
  });

  it('works on a paragraph that already mixes bold and red, using the bold font the page has', async () => {
    const bytes = await mixedPdf(MARKUP);
    const l = listPageText(await PDFDocument.load(bytes), 0, 0);
    const at = l.blocks[0]!.text.indexOf('chair');
    const out = await format(bytes, { from: at, to: at + 5, bold: true, color: { r: 0, g: 0.5, b: 0 } });
    await assertValidPdf(out, 1, 'mixed');
    const rows = await styled(out);
    const chair = rows.filter((r) => r.color === '#008080' || r.color === '#007f00' || r.color === '#008000');
    assert.equal(joined(chair), 'chair');
    assert.ok(chair.every((r) => r.font === 'Helvetica-Bold'));
    assert.ok(rows.some((r) => r.color === '#ff0000'), 'the red word is still red');
    assert.equal(listPageText(await PDFDocument.load(out), 0, 0).blocks[0]!.text, l.blocks[0]!.text);
  });

  it('refuses when there is no such typeface (partial font) or nothing is selected, leaving the file untouched', async () => {
    const present: Record<number, number> = {};
    for (const ch of 'abc ') present[ch.charCodeAt(0)] = 500;
    const bytes = await buildPdf([{ content: 'BT /F1 12 Tf 72 700 Td (abc abc) Tj ET', fonts: [simpleSubset(present)] }]);
    const l = listPageText(await PDFDocument.load(bytes), 0, 0);
    const lines = l.blocks[0]!.lines.map((x) => ({ runs: x.runs, texts: x.texts }));
    await assert.rejects(applyOperation(bytes, { kind: 'format-block', page: 0, lines, from: 0, to: 3, bold: true }), (e: unknown) => e instanceof PaperwrightError && /no bold version|cannot be restyled|cannot be edited/.test(e.message));
    const ok = await plain();
    await assert.rejects(applyOperation(ok, { kind: 'format-block', page: 0, lines: listPageText(await PDFDocument.load(ok), 0, 0).blocks[0]!.lines.map((x) => ({ runs: x.runs, texts: x.texts })), from: 5, to: 5, bold: true }), PaperwrightError);
  });
});
