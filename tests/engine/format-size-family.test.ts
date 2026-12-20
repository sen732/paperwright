/** Size (whole paragraph) and typeface family for paragraph text: real operators, checked by the page reader and by poppler. */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { pageContentStreams, readPageText } from '../../src/engine/content/text-runs';
import { applyOperation } from '../../src/engine/edit/operations';
import { listPageText } from '../../src/engine/edit/text-edit';
import type { EditOperation } from '../../src/engine/edit/types';
import { PaperwrightError } from '../../src/shared/errors';
import { assertValidPdf } from '../support/edit-assertions';
import { buildPdf, helvetica } from '../support/text-edit-fixtures';

const TEXT = 'The committee met on Monday and the committee agreed to meet again.';
const plain = (): Promise<Uint8Array> => buildPdf([{ content: 'BT /F1 12 Tf 14.4 TL 72 700 Td (The committee met on Monday and the committee) Tj T* (agreed to meet again.) Tj ET', fonts: [helvetica()] }]);

async function format(bytes: Uint8Array, change: { from: number; to: number; lineSpacing?: number; charSpacing?: number; size?: number; family?: 'helvetica' | 'times' | 'courier'; bold?: boolean }): Promise<Uint8Array> {
  const l = listPageText(await PDFDocument.load(bytes), 0, 0);
  const op: EditOperation = { kind: 'format-block', page: 0, lines: l.blocks[0]!.lines.map((x) => ({ runs: x.runs, texts: x.texts })), ...change };
  return (await applyOperation(bytes, op)).bytes;
}
async function runs(bytes: Uint8Array) {
  const doc = await PDFDocument.load(bytes);
  const leaf = doc.getPages()[0]!.node;
  return readPageText(doc.context, leaf, pageContentStreams(doc.context, leaf)).runs.filter((r) => r.text.trim() !== '');
}
function poppler(bytes: Uint8Array): { fonts: string; words: Array<{ text: string; h: number; w: number }> } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-fmt-'));
  try {
    const file = path.join(dir, 'a.pdf');
    fs.writeFileSync(file, bytes);
    const fonts = execFileSync('pdffonts', [file], { encoding: 'utf8' });
    const html = execFileSync('pdftotext', ['-bbox', file, '-'], { encoding: 'utf8' });
    const words = [...html.matchAll(/xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">([^<]*)</g)].map((m) => ({ text: m[5] as string, h: Number(m[4]) - Number(m[2]), w: Number(m[3]) - Number(m[1]) }));
    return { fonts, words };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const all = { from: 0, to: TEXT.length };

describe('size and typeface of a paragraph', () => {
  it('makes the whole paragraph larger: every word is drawn larger by poppler, the text is the same, lines stay inside the width', async () => {
    const before = poppler(await plain());
    const out = await format(await plain(), { ...all, size: 18 });
    await assertValidPdf(out, 1, 'resized');
    const after = poppler(out);
    assert.equal(after.words.map((w) => w.text).join(' '), before.words.map((w) => w.text).join(' '));
    const ratio = after.words[0]!.h / before.words[0]!.h;
    assert.ok(Math.abs(ratio - 1.5) < 0.05, `drawn ${ratio} times as high`);
    const l = listPageText(await PDFDocument.load(out), 0, 0);
    assert.equal(l.blocks.length, 1);
    assert.equal(l.blocks[0]!.text, TEXT);
    for (const line of l.blocks[0]!.lines) assert.ok(line.rect.x + line.rect.width <= 72 + 468 + 1, 'inside the original width');
    assert.ok((await runs(out)).every((r) => Math.abs(r.fontSize - 18) < 1e-6));
  });

  it('makes the paragraph smaller, and the result is an ordinary paragraph that can be edited again', async () => {
    const small = await format(await plain(), { ...all, size: 9 });
    assert.ok((await runs(small)).every((r) => Math.abs(r.fontSize - 9) < 1e-6));
    const l = listPageText(await PDFDocument.load(small), 0, 0);
    const edited = (await applyOperation(small, { kind: 'edit-block', page: 0, lines: l.blocks[0]!.lines.map((x) => ({ runs: x.runs, texts: x.texts })), text: TEXT.replace('Monday', 'Tuesday') })).bytes;
    assert.equal(listPageText(await PDFDocument.load(edited), 0, 0).blocks[0]!.text, TEXT.replace('Monday', 'Tuesday'));
  });

  it('scales the line spacing with the size and keeps the first line where it was', async () => {
    const before = await runs(await plain());
    const out = await format(await plain(), { ...all, size: 18 });
    const rows = await runs(out);
    const baselines = [...new Set(rows.map((r) => Math.round(r.matrix[5] * 100) / 100))].sort((a, b) => b - a);
    assert.ok(Math.abs(baselines[0]! - before[0]!.matrix[5]) < 1e-3, 'first baseline unchanged');
    assert.ok(Math.abs(baselines[0]! - baselines[1]! - 14.4 * 1.5) < 0.05, `spacing ${baselines[0]! - baselines[1]!}`);
  });

  it('refuses a size that would run into content below, leaving the file alone', async () => {
    const crowded = await buildPdf([{ content: 'BT /F1 12 Tf 14.4 TL 72 700 Td (The committee met on Monday and the committee) Tj T* (agreed to meet again.) Tj ET BT /F1 12 Tf 72 640 Td (Footer text that must not move) Tj ET', fonts: [helvetica()] }]);
    const l = listPageText(await PDFDocument.load(crowded), 0, 0);
    const first = l.blocks.find((b) => b.text.startsWith('The committee'))!;
    await assert.rejects(
      applyOperation(crowded, { kind: 'format-block', page: 0, lines: first.lines.map((x) => ({ runs: x.runs, texts: x.texts })), from: 0, to: first.text.length, size: 24 }),
      (e: unknown) => e instanceof PaperwrightError && /run into other content/.test(e.message),
    );
  });

  it('refuses a size for only part of a paragraph, and nonsense sizes', async () => {
    await assert.rejects(format(await plain(), { from: 4, to: 13, size: 20 }), (e: unknown) => e instanceof PaperwrightError && /whole paragraph/.test(e.message));
    for (const size of [0, -4, 1000, Number.NaN]) await assert.rejects(format(await plain(), { ...all, size }), (e: unknown) => e instanceof PaperwrightError);
  });

  it('changes the typeface of the whole paragraph or of a word, to the standard serif and mono fonts', async () => {
    const times = await format(await plain(), { ...all, family: 'times' });
    await assertValidPdf(times, 1, 'times');
    assert.match(poppler(times).fonts, /Times-Roman/);
    assert.ok((await runs(times)).every((r) => r.font.baseFont === 'Times-Roman'));
    assert.equal(listPageText(await PDFDocument.load(times), 0, 0).blocks[0]!.text, TEXT);
    const word = await format(await plain(), { from: 4, to: 13, family: 'courier', bold: true });
    const rows = await runs(word);
    assert.equal(rows.filter((r) => r.font.baseFont === 'Courier-Bold').map((r) => r.text).join(''), 'committee');
    assert.ok(rows.some((r) => r.font.baseFont === 'Helvetica'));
    assert.match(poppler(word).fonts, /Courier-Bold/);
    // Back to the original family again.
    const back = await format(times, { ...all, family: 'helvetica' });
    assert.ok((await runs(back)).every((r) => r.font.baseFont === 'Helvetica'));
  });
});

describe('line and character spacing of a paragraph', () => {
  it('opens the lines up by a multiple of the present spacing, first line fixed, text unchanged, still one paragraph', async () => {
    const before = await runs(await plain());
    const out = await format(await plain(), { ...all, lineSpacing: 1.5 });
    await assertValidPdf(out, 1, 'spaced');
    const rows = await runs(out);
    const baselines = [...new Set(rows.map((r) => Math.round(r.matrix[5] * 100) / 100))].sort((a, b) => b - a);
    assert.ok(Math.abs(baselines[0]! - before[0]!.matrix[5]) < 1e-3);
    assert.ok(Math.abs(baselines[0]! - baselines[1]! - 14.4 * 1.5) < 0.05, `spacing ${baselines[0]! - baselines[1]!}`);
    const l = listPageText(await PDFDocument.load(out), 0, 0);
    assert.equal(l.blocks.length, 1);
    assert.equal(l.blocks[0]!.text, TEXT);
    const tight = await format(out, { ...all, lineSpacing: 0.8 });
    const t = [...new Set((await runs(tight)).map((r) => Math.round(r.matrix[5] * 100) / 100))].sort((a, b) => b - a);
    assert.ok(Math.abs(t[0]! - t[1]! - 14.4 * 1.5 * 0.8) < 0.05);
  });

  it('adds space between characters: every word is wider by about its length, the text is unchanged, and Tc is put back', async () => {
    const before = poppler(await plain());
    const out = await format(await plain(), { ...all, charSpacing: 1 });
    await assertValidPdf(out, 1, 'tracked');
    const after = poppler(out);
    const w0 = before.words.find((w) => w.text === 'committee')!;
    const w1 = after.words.find((w) => w.text === 'committee')!;
    assert.ok(Math.abs(w1.w - w0.w - 8) < 1.5, `grew by ${w1.w - w0.w}`);
    assert.equal(listPageText(await PDFDocument.load(out), 0, 0).blocks[0]!.text, TEXT);
    const doc = await PDFDocument.load(out);
    const leaf = doc.getPages()[0]!.node;
    const spacing = readPageText(doc.context, leaf, pageContentStreams(doc.context, leaf)).runs.filter((r) => r.text.trim() !== '').map((r) => r.spacing.tc);
    assert.ok(spacing.every((v) => Math.abs(v - 1) < 1e-6), JSON.stringify(spacing));
    const back = await format(out, { ...all, charSpacing: 0 });
    const afterBack = poppler(back);
    assert.ok(Math.abs(afterBack.words.find((w) => w.text === 'committee')!.w - w0.w) < 0.5);
  });

  it('refuses spacing for part of a paragraph and absurd values', async () => {
    await assert.rejects(format(await plain(), { from: 4, to: 13, charSpacing: 1 }), (e: unknown) => e instanceof PaperwrightError && /whole paragraph/.test(e.message));
    for (const bad of [{ lineSpacing: 0 }, { lineSpacing: 9 }, { charSpacing: 100 }, { charSpacing: Number.NaN }]) await assert.rejects(format(await plain(), { ...all, ...bad }), (e: unknown) => e instanceof PaperwrightError);
  });
});
