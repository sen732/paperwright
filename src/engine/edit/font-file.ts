/**
 * Puts a typeface from a font file (.ttf, .otf, the first font of a .ttc) into a document, so that text can be set in any typeface the
 * computer has and in letters the built-in ones lack.
 *
 * TrueType fonts keep the glyphs of the common European letters, signs and currencies plus the alphabets the text uses; the other
 * glyph shapes are emptied, which keeps the file small while later edits of the text still have the letters they need. The font
 * dictionary carries `PWLetters`, which tells our own reader that every letter of its ToUnicode map is really there (a name with a
 * subset tag normally means that only used letters are). OpenType fonts with CFF outlines are put in whole.
 *
 * Scripts whose letters change shape or order next to each other (Arabic, Hebrew, the Indic scripts, Thai) are refused, because
 * setting them letter by letter would write them wrongly.
 */

import { PDFDict, PDFDocument, PDFRef, PDFString, type PDFContext } from 'pdf-lib';
import { PaperwrightError } from '../../shared/errors';
import { firstFontOffset, readFontInfo, tableDirectory, type FontFileInfo } from '../../shared/font-names';
import { parseToUnicode } from '../content/fonts';
import { readCff } from './font-cff';
import { N, arrayOf, dictOf, items, nameOf } from './pdf-objects';
import { streamData } from './font-scrub';

const refuse = (detail: string): PaperwrightError => new PaperwrightError('edit-invalid-selection', `This typeface cannot be used: ${detail}.`);

interface FontProgram {
  info: FontFileInfo;
  unitsPerEm: number;
  glyphs: number;
  ascent: number;
  descent: number;
  capHeight: number;
  box: [number, number, number, number];
  angle: number;
  fixed: boolean;
  serif: boolean;
  cmap: Map<number, number>;
  /** The highest character code. */
  last: number;
  advance(glyph: number): number;
  table(tag: string): Uint8Array | null;
  cff: Uint8Array | null;
}

const view = (d: Uint8Array): DataView => new DataView(d.buffer, d.byteOffset, d.byteLength);

function readCmap(t: Uint8Array): Map<number, number> | null {
  const v = view(t);
  let best = -1;
  let bestScore = 0;
  for (let i = 0; i < v.getUint16(2); i++) {
    const p = v.getUint16(4 + i * 8);
    const e = v.getUint16(6 + i * 8);
    const at = v.getUint32(8 + i * 8);
    const format = v.getUint16(at);
    if (format !== 4 && format !== 12) continue;
    const score = p === 3 && e === 10 ? 4 : p === 0 && format === 12 ? 3 : p === 3 && e === 1 ? 2 : p === 0 ? 1 : 0;
    if (score > bestScore) ((best = at), (bestScore = score));
  }
  if (best < 0) return null;
  const map = new Map<number, number>();
  if (v.getUint16(best) === 12) {
    const groups = Math.min(v.getUint32(best + 12), 100_000);
    for (let i = 0; i < groups; i++) {
      const g = best + 16 + i * 12;
      const from = v.getUint32(g);
      const to = Math.min(v.getUint32(g + 4), 0x10ffff);
      const glyph = v.getUint32(g + 8);
      if (to - from > 70_000) continue;
      for (let c = from; c <= to; c++) if (glyph + c - from !== 0) map.set(c, glyph + c - from);
    }
    return map;
  }
  const segments = v.getUint16(best + 6) / 2;
  const ends = best + 14;
  const starts = ends + segments * 2 + 2;
  const deltas = starts + segments * 2;
  const offsets = deltas + segments * 2;
  for (let i = 0; i < segments; i++) {
    const from = v.getUint16(starts + i * 2);
    const to = v.getUint16(ends + i * 2);
    const delta = v.getUint16(deltas + i * 2);
    const offset = v.getUint16(offsets + i * 2);
    for (let c = from; c <= to && c !== 0xffff; c++) {
      let glyph: number;
      if (offset === 0) glyph = (c + delta) & 0xffff;
      else {
        const at = offsets + i * 2 + offset + (c - from) * 2;
        glyph = at + 2 <= t.length ? v.getUint16(at) : 0;
        if (glyph !== 0) glyph = (glyph + delta) & 0xffff;
      }
      if (glyph !== 0) map.set(c, glyph);
    }
  }
  return map;
}

export function readFontFile(bytes: Uint8Array): FontProgram {
  try {
    return parse(bytes);
  } catch (e) {
    if (e instanceof PaperwrightError) throw e;
    throw refuse('the font file is damaged');
  }
}

function parse(bytes: Uint8Array): FontProgram {
  const dir = tableDirectory(bytes, firstFontOffset(bytes));
  if (!dir) throw refuse('it is not a TrueType or OpenType font file');
  const table = (tag: string): Uint8Array | null => {
    const r = dir.get(tag);
    return r && r.offset + r.length <= bytes.length ? bytes.subarray(r.offset, r.offset + r.length) : null;
  };
  const need = (tag: string): Uint8Array => {
    const t = table(tag);
    if (!t) throw refuse(`the font file has no “${tag.trim()}” table`);
    return t;
  };
  const info = readFontInfo(table);
  if (!info) throw refuse('the font file does not say its name');
  if (info.problem) throw refuse(info.problem);
  const head = view(need('head'));
  const hhea = view(need('hhea'));
  const hmtx = need('hmtx');
  const glyphs = view(need('maxp')).getUint16(4);
  const unitsPerEm = head.getUint16(18) || 1000;
  const measured = hhea.getUint16(34);
  if (measured === 0 || hmtx.length < measured * 4) throw refuse('the font file is damaged');
  const cmap = readCmap(need('cmap'));
  if (!cmap || !cmap.has(0x41)) throw refuse('it is a symbol font, which has no ordinary letters');
  const cff = table('CFF ');
  if (!cff && (!table('glyf') || !table('loca'))) throw refuse('it has no outlines of a kind that a PDF can hold');
  const os2 = table('OS/2');
  const post = table('post');
  const hm = view(hmtx);
  const k = 1000 / unitsPerEm;
  return {
    info,
    unitsPerEm,
    glyphs,
    ascent: Math.round(hhea.getInt16(4) * k),
    descent: Math.round(hhea.getInt16(6) * k),
    capHeight: os2 && os2.length >= 90 && view(os2).getUint16(0) >= 2 ? Math.round(view(os2).getInt16(88) * k) : 700,
    box: [head.getInt16(36), head.getInt16(38), head.getInt16(40), head.getInt16(42)].map((x) => Math.round(x * k)) as FontProgram['box'],
    angle: post && post.length >= 8 ? view(post).getInt32(4) / 65536 : 0,
    fixed: !!post && post.length >= 16 && view(post).getUint32(12) !== 0,
    serif: !!os2 && os2.length >= 34 && os2[32] === 2 && (os2[33] as number) >= 2 && (os2[33] as number) <= 10,
    cmap,
    last: [...cmap.keys()].reduce((m, c) => Math.max(m, c), 0),
    advance: (g) => hm.getUint16(Math.min(g, measured - 1) * 4) * k,
    table,
    cff,
  };
}

/** Letters that have to be joined, stacked or written from right to left, which is not done here. */
const JOINED: Array<[number, number]> = [[0x590, 0x8ff], [0x900, 0x109f], [0x1780, 0x17ff], [0x1800, 0x18af], [0x1a20, 0x1aaf], [0xfb1d, 0xfdff], [0xfe70, 0xfeff], [0xa840, 0xabff]];
/** Kept in every font: Latin with accents, punctuation, currencies and common signs. */
const COMMON: Array<[number, number]> = [[0x20, 0x7e], [0xa0, 0x17f], [0x2c6, 0x2dd], [0x2010, 0x2027], [0x2030, 0x203a], [0x20a0, 0x20bf], [0x2116, 0x2122], [0x2190, 0x2193], [0x2200, 0x2265], [0x25a0, 0x25cf]];

function wantedLetters(font: FontProgram, text: string): Map<number, number> {
  // CFF fonts go in whole, so all their letters are named; this also keeps the file from saying which ones the text used
  const ranges: Array<[number, number]> = font.cff ? [[0x20, 0x10ffff]] : [...COMMON];
  const missing = new Set<string>();
  for (const ch of text) {
    const c = ch.codePointAt(0) as number;
    if (c < 0x20) continue;
    if (JOINED.some(([a, b]) => c >= a && c <= b)) throw refuse(`the letter “${ch}” belongs to a script whose letters are joined or written from right to left, which is not supported yet`);
    if (!font.cmap.has(c)) missing.add(ch);
    // a small alphabet is kept whole, so that the text can be changed later; of the large ones only what is used
    else if (!font.cff) ranges.push(c < 0x2e80 ? [c & ~0xff, c | 0xff] : [c, c]);
  }
  if (missing.size > 0) throw refuse(`“${font.info.family}” does not have the character${missing.size === 1 ? '' : 's'} ${[...missing].slice(0, 8).map((m) => `“${m}”`).join(', ')}`);
  const out = new Map<number, number>();
  for (const [a, b] of ranges)
    for (let c = a; c <= Math.min(b, font.last); c++) {
      const g = font.cmap.get(c);
      if (g !== undefined && g < font.glyphs && !JOINED.some(([x, y]) => c >= x && c <= y)) out.set(c, g);
    }
  return out;
}

/** The TrueType program with every glyph emptied that is not in `keep` (or a part of one that is); glyph numbers stay the same. */
function emptied(font: FontProgram, keep: Iterable<number>): Uint8Array {
  const glyf = font.table('glyf') as Uint8Array;
  const loca = view(font.table('loca') as Uint8Array);
  const head = (font.table('head') as Uint8Array).slice();
  const long = view(head).getInt16(50) === 1;
  if (loca.byteLength < (font.glyphs + 1) * (long ? 4 : 2)) throw refuse('the font file is damaged');
  const at = (g: number): number => (long ? loca.getUint32(g * 4) : loca.getUint16(g * 2) * 2);
  const all = new Set<number>([0]);
  const queue = [0, ...keep];
  while (queue.length > 0) {
    const g = queue.pop() as number;
    if (g >= font.glyphs) continue;
    all.add(g);
    const from = at(g);
    const to = at(g + 1);
    if (to <= from + 10 || to > glyf.length) continue;
    const v = view(glyf.subarray(from, to));
    if (v.getInt16(0) >= 0) continue;
    // a glyph made of other glyphs
    for (let p = 10; p + 4 <= v.byteLength; ) {
      const flags = v.getUint16(p);
      const part = v.getUint16(p + 2);
      if (!all.has(part)) queue.push(part);
      p += 4 + (flags & 1 ? 4 : 2) + (flags & 8 ? 2 : flags & 0x40 ? 4 : flags & 0x80 ? 8 : 0);
      if ((flags & 0x20) === 0) break;
    }
  }
  const parts: Uint8Array[] = [];
  const places = new DataView(new ArrayBuffer((font.glyphs + 1) * 4));
  let size = 0;
  for (let g = 0; g < font.glyphs; g++) {
    places.setUint32(g * 4, size);
    if (!all.has(g)) continue;
    const from = at(g);
    const to = Math.min(at(g + 1), glyf.length);
    if (to <= from) continue;
    const piece = new Uint8Array((to - from + 3) & ~3);
    piece.set(glyf.subarray(from, to));
    parts.push(piece);
    size += piece.length;
  }
  places.setUint32(font.glyphs * 4, size);
  const newGlyf = new Uint8Array(size);
  let o = 0;
  for (const p of parts) (newGlyf.set(p, o), (o += p.length));
  view(head).setInt16(50, 1);
  view(head).setUint32(8, 0);
  const tables: Array<[string, Uint8Array]> = [];
  for (const tag of ['cvt ', 'fpgm', 'glyf', 'head', 'hhea', 'hmtx', 'loca', 'maxp', 'prep']) {
    const t = tag === 'glyf' ? newGlyf : tag === 'loca' ? new Uint8Array(places.buffer) : tag === 'head' ? head : font.table(tag);
    if (t) tables.push([tag, t]);
  }
  return sfnt(tables);
}

const checksum = (t: Uint8Array): number => {
  let sum = 0;
  for (let i = 0; i < t.length; i += 4) sum = (sum + ((((t[i] as number) << 24) | ((t[i + 1] ?? 0) << 16) | ((t[i + 2] ?? 0) << 8) | (t[i + 3] ?? 0)) >>> 0)) >>> 0;
  return sum;
};

function sfnt(tables: Array<[string, Uint8Array]>): Uint8Array {
  const n = tables.length;
  const power = Math.floor(Math.log2(n));
  const out = new Uint8Array(tables.reduce((s, [, t]) => s + ((t.length + 3) & ~3), 12 + n * 16));
  const v = view(out);
  v.setUint32(0, 0x00010000);
  v.setUint16(4, n);
  v.setUint16(6, 16 << power);
  v.setUint16(8, power);
  v.setUint16(10, n * 16 - (16 << power));
  let at = 12 + n * 16;
  let headAt = 0;
  tables.forEach(([tag, t], i) => {
    const e = 12 + i * 16;
    for (let k = 0; k < 4; k++) out[e + k] = tag.charCodeAt(k);
    v.setUint32(e + 4, checksum(t));
    v.setUint32(e + 8, at);
    v.setUint32(e + 12, t.length);
    out.set(t, at);
    if (tag === 'head') headAt = at;
    at += (t.length + 3) & ~3;
  });
  v.setUint32(headAt + 8, (0xb1b0afba - checksum(out)) >>> 0);
  return out;
}

/** CFF fonts whose glyphs are named by a character collection need a translation of numbers that is not done here. */
function cffIsKeyed(cff: Uint8Array): boolean {
  try {
    return readCff(cff).isCid;
  } catch {
    throw refuse('its outlines are of a kind that is not supported');
  }
}

const hex4 = (n: number): string => n.toString(16).padStart(4, '0');
const utf16 = (c: number): string => (c < 0x10000 ? hex4(c) : hex4(0xd800 + ((c - 0x10000) >> 10)) + hex4(0xdc00 + ((c - 0x10000) & 0x3ff)));

function toUnicode(letters: Map<number, number>): string {
  const byGlyph = new Map<number, number>();
  for (const [c, g] of letters) if (!byGlyph.has(g)) byGlyph.set(g, c);
  const lines = [...byGlyph].sort((a, b) => a[0] - b[0]).map(([g, c]) => `<${hex4(g)}> <${utf16(c)}>`);
  let out = '/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <ffff>\nendcodespacerange\n';
  for (let i = 0; i < lines.length; i += 100) {
    const part = lines.slice(i, i + 100);
    out += `${part.length} beginbfchar\n${part.join('\n')}\nendbfchar\n`;
  }
  return `${out}endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n`;
}

/** A tag of six letters that is always the same for the same font and letters, so that files are reproducible. */
function tagFor(font: FontProgram, letters: Map<number, number>): string {
  let h = 2166136261;
  for (const x of [...font.info.postScript].map((c) => c.charCodeAt(0)).concat([...letters.keys()])) h = Math.imul(h ^ x, 16777619) >>> 0;
  let s = '';
  for (let i = 0; i < 6; i++) {
    s += String.fromCharCode(65 + (h % 26));
    h = Math.floor(h / 26) + i * 7919;
  }
  return s;
}

export interface EmbeddedTypeface {
  ref: PDFRef;
  /** The text as a string of codes for the `Tj` operator. */
  encode(text: string): string;
  /** Width in thousandths of the size. */
  width(text: string): number;
}

/** Adds the font with (at least) the letters of `text`. */
export function embedFontFile(doc: PDFDocument, file: Uint8Array, text: string): EmbeddedTypeface {
  const ctx: PDFContext = doc.context;
  const font = readFontFile(file);
  const letters = wantedLetters(font, text);
  if (font.cff && cffIsKeyed(font.cff)) throw refuse('it is a large East Asian font of a kind that is not supported (try a .ttf font)');
  const tag = font.cff ? '' : `${tagFor(font, letters)}+`;
  const base = N(`${tag}${font.info.postScript}`);
  // CFF fonts and symbolic flag: the codes are glyph numbers, so the font counts as symbolic
  const flags = (font.fixed ? 1 : 0) | (font.serif ? 2 : 0) | 4 | (font.info.italic ? 64 : 0) | (font.info.bold ? 262144 : 0);
  const program = font.cff ? ctx.register(ctx.flateStream(font.cff.slice(), { Subtype: 'CIDFontType0C' })) : (() => {
    const p = emptied(font, letters.values());
    return ctx.register(ctx.flateStream(p, { Length1: p.length }));
  })();
  const descriptor = ctx.register(
    ctx.obj({ Type: 'FontDescriptor', FontName: base, Flags: flags, FontBBox: font.box, ItalicAngle: font.angle, Ascent: font.ascent, Descent: font.descent, CapHeight: font.capHeight, StemV: font.info.bold ? 140 : 80, [font.cff ? 'FontFile3' : 'FontFile2']: program }),
  );
  const glyphs = [...new Set(letters.values())].sort((a, b) => a - b);
  const widths: Array<number | number[]> = [];
  let last = -2;
  for (const g of glyphs) {
    const w = Math.round(font.advance(g) * 100) / 100;
    if (g === last + 1) (widths[widths.length - 1] as number[]).push(w);
    else widths.push(g, [w]);
    last = g;
  }
  const descendant = ctx.register(
    ctx.obj({ Type: 'Font', Subtype: font.cff ? 'CIDFontType0' : 'CIDFontType2', BaseFont: base, CIDSystemInfo: { Registry: PDFString.of('Adobe'), Ordering: PDFString.of('Identity'), Supplement: 0 }, FontDescriptor: descriptor, DW: 1000, W: widths, ...(font.cff ? {} : { CIDToGIDMap: 'Identity' }) }),
  );
  const ref = ctx.register(ctx.obj({ Type: 'Font', Subtype: 'Type0', BaseFont: base, Encoding: 'Identity-H', DescendantFonts: [descendant], ToUnicode: ctx.register(ctx.flateStream(new TextEncoder().encode(toUnicode(letters)))), PWLetters: true }));
  const glyphOf = (ch: string): number => letters.get(ch.codePointAt(0) as number) ?? 0;
  return {
    ref,
    encode: (t) => `<${[...t].map((ch) => hex4(glyphOf(ch))).join('')}>`,
    width: (t) => [...t].reduce((s, ch) => s + font.advance(glyphOf(ch)), 0),
  };
}

/** The fonts put in by `embedFontFile` that carry this PostScript name. */
export function embeddedBefore(doc: PDFDocument, postScript: string): PDFRef[] {
  const out: PDFRef[] = [];
  for (const [ref, object] of doc.context.enumerateIndirectObjects()) {
    if (!(object instanceof PDFDict) || !object.has(N('PWLetters'))) continue;
    if (nameOf(doc.context, object.get(N('BaseFont')))?.decodeText().replace(/^[A-Z]{6}\+/, '') === postScript) out.push(ref);
  }
  return out;
}

/** Whether a glyph has an outline, for the two kinds of font program; null when the program cannot be read. */
function trueTypeShapes(program: Uint8Array | null): ((glyph: number) => boolean) | null {
  const loca = program ? tableDirectory(program)?.get('loca') : undefined;
  if (!program || !loca || loca.offset + loca.length > program.length) return null;
  const v = view(program);
  return (g) => (g + 2) * 4 <= loca.length && v.getUint32(loca.offset + g * 4) < v.getUint32(loca.offset + g * 4 + 4);
}
function cffShapes(program: Uint8Array): ((glyph: number) => boolean) | null {
  try {
    const { items: glyphs } = readCff(program).charstrings;
    // an emptied glyph is a width and an end mark, three bytes at the most
    return (g) => glyphs[g] !== undefined && glyphs[g][1] - glyphs[g][0] > 3;
  } catch {
    return null;
  }
}

/**
 * Which letters of a font put in by `embedFontFile` say something about the text: the common ones are in it whatever was written, and
 * the others come in whole alphabets (or one by one for the large East Asian sets). Null when the font is not one of those, or when
 * its common letters are no longer all there because another program has reduced it since: then every letter says something.
 */
export function tellingLetters(ctx: PDFContext, key: string): { isTelling(ch: string): boolean; groupOf(ch: string): number; all: Map<number, string> } | null {
  const m = /^(\d+) (\d+)/.exec(key);
  const font = m ? ctx.lookup(PDFRef.of(Number(m[1]), Number(m[2]))) : undefined;
  if (!(font instanceof PDFDict) || !font.has(N('PWLetters'))) return null;
  const text = streamData(ctx, font.get(N('ToUnicode')));
  const cid = dictOf(ctx, items(arrayOf(ctx, font.get(N('DescendantFonts'))))[0]);
  const descriptor = dictOf(ctx, cid?.get(N('FontDescriptor')));
  const all = text ? parseToUnicode(text) : null;
  if (!all) return null;
  const cff = streamData(ctx, descriptor?.get(N('FontFile3')));
  const hasShape = cff ? cffShapes(cff) : trueTypeShapes(streamData(ctx, descriptor?.get(N('FontFile2'))));
  if (!hasShape) return null;
  const byLetter = new Map([...all].map(([code, ch]) => [ch, code]));
  for (const ch of 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789') {
    const code = byLetter.get(ch);
    if (code === undefined || !hasShape(code)) return null;
  }
  const point = (ch: string): number => ch.codePointAt(0) as number;
  return {
    // a CFF font is whole: no letter in it says anything
    isTelling: (ch) => !cff && !COMMON.some(([a, b]) => point(ch) >= a && point(ch) <= b),
    groupOf: (ch) => (point(ch) < 0x2e80 ? point(ch) >> 8 : point(ch)),
    all,
  };
}
