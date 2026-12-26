/** Text set in typefaces from font files: what other programs read and draw, how large the file gets, and what is refused. */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PDFDict, PDFDocument, PDFName, PDFRawStream, decodePDFRawStream } from 'pdf-lib';
import { embedFontFile, readFontFile, tellingLetters } from '../../src/engine/edit/font-file';
import { applyOperation } from '../../src/engine/edit/operations';
import { listPageText, type TextBlockInfo } from '../../src/engine/edit/text-edit';
import type { EditOperation, FontFiles, StampSpec } from '../../src/engine/edit/types';
import { assertValidPdf } from '../support/edit-assertions';
import { cffFont, sansFonts } from '../support/system-fonts';
import { buildPdf, helvetica } from '../support/text-edit-fixtures';

const load = (f: string): Uint8Array => new Uint8Array(fs.readFileSync(f));
const regular = load(sansFonts.regular());
const bold = load(sansFonts.bold());
const files: FontFiles = { regular, bold };
const PARA = 'BT /F1 12 Tf 14.4 TL 72 700 Td (The committee met on Monday and the committee) Tj T* (agreed to meet again.) Tj ET';
const plain = (): Promise<Uint8Array> => buildPdf([{ content: PARA, fonts: [helvetica()] }]);

function withFile<T>(bytes: Uint8Array, use: (file: string, dir: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-fonts-'));
  try {
    const file = path.join(dir, 'a.pdf');
    fs.writeFileSync(file, bytes);
    return use(file, dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const textOf = (bytes: Uint8Array): string => withFile(bytes, (f) => execFileSync('pdftotext', ['-layout', f, '-'], { encoding: 'utf8' })).trim().replace(/\s+/g, ' ');
const fontsOf = (bytes: Uint8Array): string[] => withFile(bytes, (f) => execFileSync('pdffonts', [f], { encoding: 'utf8' })).trim().split('\n').slice(2);
/** The page drawn in grey by poppler at 72 dpi times `scale`; anything poppler complains about fails the test. */
function drawn(bytes: Uint8Array): { w: number; h: number; px: Buffer } {
  return withFile(bytes, (f, dir) => {
    const complaints = execFileSync('sh', ['-c', 'pdftoppm -r 144 -gray -singlefile "$1" "$2" 2>&1', 'sh', f, path.join(dir, 'p')], { encoding: 'utf8' });
    assert.equal(complaints, '');
    const pgm = fs.readFileSync(path.join(dir, 'p.pgm'));
    const head = /^P5\s+(\d+)\s+(\d+)\s+255\s/.exec(pgm.subarray(0, 40).toString('latin1')) as RegExpExecArray;
    return { w: Number(head[1]), h: Number(head[2]), px: pgm.subarray(head[0].length) };
  });
}
const ink = (p: { px: Buffer }): number => p.px.reduce((s, v) => s + (v < 128 ? 1 : 0), 0);
const block = async (bytes: Uint8Array): Promise<TextBlockInfo> => {
  const b = listPageText(await PDFDocument.load(bytes), 0, 0).blocks;
  assert.equal(b.length, 1);
  return b[0] as TextBlockInfo;
};
const lines = (b: TextBlockInfo) => b.lines.map((l) => ({ runs: l.runs, texts: l.texts }));
const format = async (bytes: Uint8Array, from: number, to: number, change: object): Promise<Uint8Array> => {
  const r = await applyOperation(bytes, { kind: 'format-block', page: 0, lines: lines(await block(bytes)), from, to, ...change } as EditOperation);
  await assertValidPdf(r.bytes, 1);
  return r.bytes;
};
const spec = (text: string, more: Partial<StampSpec> = {}): StampSpec => ({ text, font: 'Helvetica', bold: false, italic: false, size: 24, color: { r: 0, g: 0, b: 0 }, opacity: 1, anchor: 'top-left', marginX: 72, marginY: 72, rotation: 0, layer: 'over', pageNumberStart: 1, date: '2026-12-27', batesPrefix: '', batesSuffix: '', batesStart: 1, batesDigits: 6, ...more });
const stamp = async (text: string, more: Partial<StampSpec> = {}): Promise<Uint8Array> => {
  const blank = await PDFDocument.create();
  blank.addPage([612, 792]);
  const r = await applyOperation(await blank.save(), { kind: 'stamp', pages: [0], specs: [spec(text, more)] });
  await assertValidPdf(r.bytes, 1);
  return r.bytes;
};

describe('typefaces from font files', () => {
  it('adds text with letters that the built-in typefaces lack', async () => {
    const text = 'Total ₱1,250.00 Łódź Ωμέγα Привет';
    await assert.rejects(stamp(text));
    const out = await stamp(text, { fontFiles: files });
    assert.equal(textOf(out), text);
    const [font] = fontsOf(out);
    assert.match(font as string, /CID TrueType +Identity-H +yes yes yes/);
    assert.ok(out.length < regular.length / 2, `${out.length} bytes for a font file of ${regular.length}`);
    // as wide as the font says: the ink ends where the measured text ends
    const p = drawn(out);
    let last = 0;
    for (let y = 0; y < p.h; y++) for (let x = p.w - 1; x > last; x--) if ((p.px[y * p.w + x] as number) < 128) last = x;
    const doc = await PDFDocument.create();
    const width = (embedFontFile(doc, regular, text).width(text) * 24) / 1000;
    assert.ok(Math.abs(last / 2 - (72 + width)) < 3, `ink ends at ${last / 2}, text at ${72 + width}`);
  });

  it('draws every kept letter as the whole font does', async () => {
    const sample = 'ÀÉÎõü ñÇß Šž “fi” €₱£ ½ Qgjy @&%';
    const small = await stamp(sample, { fontFiles: files });
    // the same page with the untouched font file in place of the reduced one
    const doc = await PDFDocument.load(small);
    let swapped = 0;
    for (const [, o] of doc.context.enumerateIndirectObjects()) {
      const d = o as unknown as { get?: (k: unknown) => unknown };
      const key = [...((o as unknown as { entries?: () => Array<[{ decodeText(): string }, unknown]> }).entries?.() ?? [])].find(([k]) => k.decodeText() === 'FontFile2');
      if (!key || !d.get) continue;
      doc.context.assign(key[1] as never, doc.context.flateStream(regular, { Length1: regular.length }));
      swapped++;
    }
    assert.equal(swapped, 1);
    const a = drawn(small);
    const b = drawn(await doc.save());
    assert.ok(ink(a) > 2000);
    assert.equal(Buffer.compare(a.px, b.px), 0);
  });

  it('changes a paragraph to an installed typeface, and the text can still be edited with letters it did not have', async () => {
    const before = await plain();
    const all = (await block(before)).text;
    const out = await format(before, 0, all.length, { fontFiles: files });
    assert.equal(textOf(out), all);
    const b = await block(out);
    assert.equal(b.reflowable, true);
    assert.ok(fontsOf(out).some((f) => /TrueType/.test(f)));
    const typed = 'Žofie met the committee: ₱900, quickly!';
    const edited = await applyOperation(out, { kind: 'edit-block', page: 0, lines: lines(b), text: typed } as unknown as EditOperation);
    await assertValidPdf(edited.bytes, 1);
    assert.equal(textOf(edited.bytes), typed);
  });

  it('sets single words, uses the bold file for bold, and puts each font in only once', async () => {
    let out = await format(await plain(), 4, 13, { fontFiles: files });
    const once = fontsOf(out).length;
    out = await format(out, 32, 45, { fontFiles: files });
    assert.equal(fontsOf(out).length, once);
    out = await format(out, 4, 13, { fontFiles: files, bold: true });
    assert.ok(fontsOf(out).some((f) => /Bold/.test(f)));
    assert.equal(textOf(out), 'The committee met on Monday and the committee agreed to meet again.');
    await assert.rejects(format(out, 4, 13, { fontFiles: { regular }, italic: true, bold: false }), /no italic version/);
  });

  it('takes bold from the font files only when the document has none of its own', async () => {
    const own = await format(await plain(), 4, 13, { bold: true, variantFiles: files });
    assert.ok(fontsOf(own).some((f) => /^Helvetica-Bold/.test(f)));
    assert.ok(!fontsOf(own).some((f) => /CID/.test(f)));
    const all = await format(await plain(), 0, 67, { fontFiles: { regular } });
    await assert.rejects(format(all, 4, 13, { bold: true }), /no bold version/);
    const mixed = await format(all, 4, 13, { bold: true, variantFiles: files });
    assert.equal(fontsOf(mixed).filter((f) => /CID/.test(f)).length, 2);
    assert.equal(textOf(mixed), textOf(all));
  });

  it('can be redacted, and the rest still reads and edits', async () => {
    const two = await applyOperation(await stamp('Keep ₱12', { fontFiles: files }), { kind: 'stamp', pages: [0], specs: [spec('Żywiec 98', { fontFiles: files, marginY: 300, editable: true })] });
    const out = await applyOperation(two.bytes, { kind: 'redact', areas: [{ page: 0, rects: [{ x: 60, y: 60, width: 400, height: 60 }] }] });
    await assertValidPdf(out.bytes, 1);
    assert.equal(textOf(out.bytes), 'Żywiec 98');
    const b = await block(out.bytes);
    const edited = await applyOperation(out.bytes, { kind: 'edit-block', page: 0, lines: lines(b), text: 'Żywiec 89 wiec' } as unknown as EditOperation);
    assert.equal(textOf(edited.bytes), 'Żywiec 89 wiec');
  });

  it('keeps nothing of an alphabet that only redacted text used', async () => {
    const greek = await format(await plain(), 0, 67, { fontFiles: files });
    const typed = await applyOperation(greek, { kind: 'edit-block', page: 0, lines: lines(await block(greek)), text: 'Plain words stay.' } as unknown as EditOperation);
    const both = await applyOperation(typed.bytes, { kind: 'stamp', pages: [0], specs: [spec('Ωμέγα', { fontFiles: files, marginY: 400 })] });
    const used = await applyOperation(both.bytes, { kind: 'redact', areas: [{ page: 0, rects: [{ x: 60, y: 390, width: 400, height: 60 }] }] });
    await assertValidPdf(used.bytes, 1);
    assert.equal(textOf(used.bytes), 'Plain words stay.');
    const doc = await PDFDocument.load(used.bytes);
    for (const [, o] of doc.context.enumerateIndirectObjects()) {
      if (!(o instanceof PDFRawStream)) continue;
      const data = Buffer.from(decodePDFRawStream(o).decode()).toString('latin1');
      if (data.includes('beginbfchar')) for (const ch of 'Ωμέγα') assert.ok(!data.toLowerCase().includes(`<${ch.charCodeAt(0).toString(16).padStart(4, '0')}>\n`), ch);
    }
  });

  it('is not trusted to have all letters after another program reduced the font', async () => {
    const doc = await PDFDocument.load(await stamp('Keep', { fontFiles: files }));
    const [ref] = doc.context.enumerateIndirectObjects().find(([, o]) => o instanceof PDFDict && o.has(PDFName.of('PWLetters')))!;
    assert.ok(tellingLetters(doc.context, `${ref.objectNumber} 0 R`));
    const [file, stream] = doc.context.enumerateIndirectObjects().find(([, o]) => o instanceof PDFRawStream && o.dict.has(PDFName.of('Length1')))!;
    const program = decodePDFRawStream(stream as PDFRawStream).decode().slice();
    const v = new DataView(program.buffer);
    for (let i = 0; i < v.getUint16(4); i++) if (Buffer.from(program.subarray(12 + i * 16, 16 + i * 16)).toString() === 'loca') program.fill(0, v.getUint32(20 + i * 16), v.getUint32(20 + i * 16) + v.getUint32(24 + i * 16));
    doc.context.assign(file, doc.context.flateStream(program, { Length1: program.length }));
    assert.equal(tellingLetters(doc.context, `${ref.objectNumber} 0 R`), null);
  });

  it('puts OpenType fonts with CFF outlines in', { skip: cffFont() === null ? 'this computer has no CFF font' : false }, async () => {
    const out = await stamp('Naïve façade, 42 % done', { fontFiles: { regular: load(cffFont() as string) } });
    assert.equal(textOf(out), 'Naïve façade, 42 % done');
    assert.match(fontsOf(out)[0] as string, /CID Type 0C +Identity-H/);
    assert.ok(ink(drawn(out)) > 1000);
    const without = await applyOperation(out, { kind: 'redact', areas: [{ page: 0, rects: [{ x: 60, y: 60, width: 500, height: 60 }] }] });
    assert.equal(textOf(without.bytes), '');
  });

  it('numbers pages in the typeface', async () => {
    assert.equal(textOf(await stamp('Page {page} of {pages} · {roman} · {bates}', { fontFiles: files, batesPrefix: 'Ж' })), 'Page 1 of 1 · I · Ж000001');
  });

  it('refuses joined scripts, missing letters, damaged files and fonts whose maker forbids it', async () => {
    await assert.rejects(stamp('سلام', { fontFiles: files }), /joined or written from right to left/);
    await assert.rejects(stamp('龘龘', { fontFiles: files }), /does not have the character “龘”/);
    await assert.rejects(stamp('A', { fontFiles: { regular: regular.slice(0, 4000) } }), /cannot be used/);
    await assert.rejects(stamp('A', { fontFiles: { regular: new TextEncoder().encode('not a font at all') } }), /not a TrueType or OpenType/);
    await assert.rejects(stamp('A', { fontFiles: { regular }, italic: true }), /no italic version/);
    const forbidden = regular.slice();
    const v = new DataView(forbidden.buffer);
    for (let i = 0; i < v.getUint16(4); i++) if (v.getUint32(12 + i * 16) === 0x4f532f32) v.setUint16(v.getUint32(12 + i * 16 + 8) + 8, 2);
    assert.throws(() => readFontFile(forbidden), /maker does not allow/);
  });
});
