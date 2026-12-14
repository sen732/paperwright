/**
 * The invisible text layer of a searchable PDF. Recognized words are written as text in rendering mode 3 (neither filled nor
 * stroked), each word placed, sized, stretched and turned to lie exactly over the word in the page picture. The page's own content
 * is not touched: the layer is its own content stream appended after the page's content (the page content is bracketed by a
 * save/restore pair so whatever state it leaves cannot move the layer), and every stream the layer adds is marked `/PWOCR` in its
 * dictionary so it can be found again, replaced by a new recognition, or removed without disturbing anything else.
 *
 * The font is a composite font with a two-byte identity encoding and a /ToUnicode map, so any script round-trips to text; it has no
 * glyphs of its own because invisible text is never drawn. It is therefore not embedded (a document that must meet an archival
 * standard needs an embedded font and is a separate task).
 */

import { PDFArray, PDFDict, PDFRef, PDFStream, PDFString, type PDFContext, type PDFDocument, type PDFObject } from 'pdf-lib';
import { PaperwrightError } from '../../shared/errors';
import type { OcrWord } from '../ocr/recognize';
import { toUser } from './annotations';
import { visibleBox } from './page-boxes';
import { N, dictOf, items } from './pdf-objects';

export interface OcrPagePayload {
  /** 0-based page. */
  page: number;
  words: OcrWord[];
}

const fail = (detail: string): PaperwrightError => new PaperwrightError('edit-invalid-selection', `OCR text cannot be added: ${detail}.`);
const num = (n: number): string => (Math.round(n * 1000) / 1000).toString();
export const MAX_WORDS_PER_PAGE = 30000;
/** Tilts below this many radians (4°) are written level. */
export const LEVEL_LIMIT = (4 * Math.PI) / 180;

const MARK = N('PWOCR');

function isMarked(ctx: PDFContext, entry: PDFObject): boolean {
  const s = ctx.lookup(entry);
  return s instanceof PDFStream && s.dict.has(MARK);
}

/** The text of a word reduced to characters that can be encoded: no controls, no unpaired surrogates, no private-use characters. */
export function cleanText(text: string): string {
  let out = '';
  for (const ch of text.normalize('NFC')) {
    const cp = ch.codePointAt(0) as number;
    if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0) || (cp >= 0xd800 && cp <= 0xdfff) || (cp >= 0xe000 && cp <= 0xf8ff) || cp === 0xfffe || cp === 0xffff) continue;
    out += ch;
  }
  return out;
}

class Codes {
  /** Code for each astral character (private-use area, mapped back by the ToUnicode map). */
  readonly astral = new Map<string, number>();
  code(ch: string): number {
    const cp = ch.codePointAt(0) as number;
    if (cp <= 0xffff) return cp;
    let c = this.astral.get(ch);
    if (c === undefined) {
      c = 0xe000 + this.astral.size;
      if (c > 0xf8ff) throw fail('the page uses too many different rare characters');
      this.astral.set(ch, c);
    }
    return c;
  }
  hex(text: string): string {
    let s = '';
    for (const ch of text) s += this.code(ch).toString(16).padStart(4, '0');
    return `<${s}>`;
  }
}

function toUnicodeCMap(astral: Map<string, number>): string {
  const chars = [...astral].map(([ch, code]) => {
    const hex = Array.from({ length: ch.length }, (_, i) => ch.charCodeAt(i).toString(16).padStart(4, '0')).join('');
    return `<${code.toString(16).padStart(4, '0')}> <${hex}>`;
  });
  return (
    '/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n' +
    '1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n' +
    '2 beginbfrange\n<0000> <DFFF> <0000>\n<F900> <FFFF> <F900>\nendbfrange\n' +
    (chars.length > 0 ? `${chars.length} beginbfchar\n${chars.join('\n')}\nendbfchar\n` : '') +
    'endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n'
  );
}

/** The font object: created once per edit, shared by every page. */
function makeFont(doc: PDFDocument, codes: Codes): PDFRef {
  const ctx = doc.context;
  const toUnicode = ctx.register(ctx.stream(new TextEncoder().encode(toUnicodeCMap(codes.astral))));
  const descriptor = ctx.register(ctx.obj({ Type: 'FontDescriptor', FontName: 'PWOCRInvisible', Flags: 4, FontBBox: [0, -200, 1000, 800], ItalicAngle: 0, Ascent: 800, Descent: -200, CapHeight: 700, StemV: 80 }));
  const info = ctx.obj({ Supplement: 0 } as never) as unknown as PDFDict;
  info.set(N('Registry'), PDFString.of('Adobe'));
  info.set(N('Ordering'), PDFString.of('Identity'));
  const cidDict = (
    ctx.obj({
      Type: 'Font',
      Subtype: 'CIDFontType2',
      BaseFont: 'PWOCRInvisible',
      FontDescriptor: descriptor,
      DW: 1000,
      CIDToGIDMap: 'Identity',
    } as never) as unknown as PDFDict
  );
  cidDict.set(N('CIDSystemInfo'), info);
  const cid = ctx.register(cidDict);
  return ctx.register(ctx.obj({ Type: 'Font', Subtype: 'Type0', BaseFont: 'PWOCRInvisible', Encoding: 'Identity-H', DescendantFonts: [cid], ToUnicode: toUnicode } as never));
}

/** Removes the layer streams this module added to a page. Returns how many streams were removed. */
export function removeOcrStreams(ctx: PDFContext, leaf: PDFDict): number {
  const contents = leaf.get(N('Contents'));
  if (contents === undefined) return 0;
  const resolved = ctx.lookup(contents);
  if (!(resolved instanceof PDFArray)) return 0;
  const keep: PDFObject[] = [];
  let removed = 0;
  for (const entry of items(resolved)) {
    if (isMarked(ctx, entry)) removed++;
    else keep.push(entry);
  }
  if (removed > 0) leaf.set(N('Contents'), ctx.obj(keep));
  return removed;
}

export function hasOcrLayer(ctx: PDFContext, leaf: PDFDict): boolean {
  const resolved = ctx.lookup(leaf.get(N('Contents')));
  return resolved instanceof PDFArray && items(resolved).some((e) => isMarked(ctx, e));
}

function validateWord(w: OcrWord): void {
  if (![w.x, w.y, w.width, w.height, w.angle, w.conf].every(Number.isFinite) || w.width <= 0 || w.height <= 0 || Math.abs(w.x) > 1e6 || Math.abs(w.y) > 1e6 || w.width > 1e5 || w.height > 1e5) throw fail('a word has an invalid position');
  if (typeof w.text !== 'string' || w.text.length > 400) throw fail('a word is too long');
}

/** Adds (replacing any earlier recognition) the invisible text of the given pages. Returns the number of words written per page. */
export function applyOcrLayer(doc: PDFDocument, leaves: Array<{ leaf: PDFDict; ref: PDFRef; rotation: number }>, payloads: OcrPagePayload[], tagged: boolean): number[] {
  const ctx = doc.context;
  if (!Array.isArray(payloads) || payloads.length === 0) throw fail('there is nothing to add');
  const seen = new Set<number>();
  for (const p of payloads) {
    if (!Number.isInteger(p.page) || p.page < 0 || p.page >= leaves.length || seen.has(p.page)) throw fail('a page number is not valid');
    seen.add(p.page);
    if (!Array.isArray(p.words) || p.words.length > MAX_WORDS_PER_PAGE) throw fail(`a page has more than ${MAX_WORDS_PER_PAGE} words`);
    p.words.forEach(validateWord);
  }
  const codes = new Codes();
  // the whole text is encoded first so the font's ToUnicode map is complete when it is written
  const pagesOps = payloads.map((p) => buildOps(ctx, leaves[p.page] as { leaf: PDFDict; rotation: number }, p.words, codes, tagged));
  const font = makeFont(doc, codes);
  return payloads.map((p, i) => {
    const entry = leaves[p.page] as { leaf: PDFDict; rotation: number };
    const { leaf } = entry;
    removeOcrStreams(ctx, leaf);
    const built = pagesOps[i] as { ops: string; words: number };
    if (built.words === 0) return 0;
    // resources: a private copy of the page's resource and font dictionaries gets the layer's font
    const resources = PDFDict.withContext(ctx);
    const old = dictOf(ctx, leaf.get(N('Resources')));
    if (old) for (const [k, v] of old.entries()) resources.set(k, v);
    const fonts = PDFDict.withContext(ctx);
    const oldFonts = dictOf(ctx, resources.get(N('Font')));
    if (oldFonts) for (const [k, v] of oldFonts.entries()) fonts.set(k, v);
    fonts.set(N('PWOCRF'), font);
    resources.set(N('Font'), fonts);
    leaf.set(N('Resources'), resources);
    const mk = (text: string): PDFRef => {
      const s = ctx.stream(new TextEncoder().encode(text));
      s.dict.set(MARK, N('1'));
      return ctx.register(s);
    };
    const contents = leaf.get(N('Contents'));
    const resolved = contents === undefined ? undefined : ctx.lookup(contents);
    const existing: PDFObject[] = resolved instanceof PDFArray ? items(resolved) : contents !== undefined ? [contents] : [];
    leaf.set(N('Contents'), ctx.obj([mk('q\n'), ...existing, mk('\nQ\n'), mk(built.ops)]));
    return built.words;
  });
}

function buildOps(ctx: PDFContext, entry: { leaf: PDFDict; rotation: number }, words: OcrWord[], codes: Codes, tagged: boolean): { ops: string; words: number } {
  const { crop } = visibleBox(ctx, entry.leaf);
  if (entry.rotation % 90 !== 0) throw new PaperwrightError('edit-refused-unsupported', 'OCR text cannot be added to a page whose rotation is not a multiple of 90 degrees.');
  const landscape = entry.rotation === 90 || entry.rotation === 270;
  const dispH = landscape ? crop.x1 - crop.x0 : crop.y1 - crop.y0;
  // words in reading order by line, then left to right, so text extraction follows the page
  const ordered = words.map((w, i) => ({ w, i })).sort((a, b) => a.w.line - b.w.line || a.i - b.i);
  const lastOfLine = new Map<number, number>();
  ordered.forEach(({ w }, k) => lastOfLine.set(w.line, k));
  // one text size per line (the middle height of its words) so a line extracts as a line, whatever its capitals and descenders do
  const byLine = new Map<number, number[]>();
  for (const { w } of ordered) byLine.set(w.line, [...(byLine.get(w.line) ?? []), w.height]);
  const lineHeight = new Map<number, number>();
  for (const [k, hs] of byLine) lineHeight.set(k, [...hs].sort((a, b) => a - b)[Math.floor(hs.length / 2)] as number);
  let ops = `${tagged ? '/Artifact BMC\n' : ''}q\n3 Tr\n`;
  let written = 0;
  ordered.forEach(({ w }, k) => {
    const text = cleanText(w.text);
    if (text === '') return;
    const n = Array.from(text).length;
    const fs = Math.max(1, (lineHeight.get(w.line) ?? w.height) * 0.75);
    const tz = Math.min(2000, Math.max(1, (100 * w.width) / (n * fs)));
    // a small tilt is written level (the word is still placed at its own spot on the tilted line); poppler and other
    // extractors keep tilted words in order and whole only when they are level or clearly turned
    const level = Math.abs(w.angle) < LEVEL_LIMIT;
    const ux = level ? 1 : Math.cos(w.angle);
    const uy = level ? 0 : Math.sin(w.angle);
    // baseline start: from the top-left corner, down the word's own "down" direction by 80% of its height
    const bx = w.x - uy * w.height * 0.8;
    const by = w.y + ux * w.height * 0.8;
    const o = toUser(crop, entry.rotation, bx, dispH - by);
    const p2 = toUser(crop, entry.rotation, bx + ux * 100, dispH - (by + uy * 100));
    const theta = Math.atan2(p2.y - o.y, p2.x - o.x);
    const c = Math.cos(theta);
    const s = Math.sin(theta);
    const trailing = lastOfLine.get(w.line) === k ? '' : ' ';
    ops += `BT\n/PWOCRF ${num(fs)} Tf\n${num(tz)} Tz\n${num(c)} ${num(s)} ${num(-s)} ${num(c)} ${num(o.x)} ${num(o.y)} Tm\n${codes.hex(text + trailing)} Tj\nET\n`;
    written++;
  });
  ops += `Q\n${tagged ? 'EMC\n' : ''}`;
  return { ops, words: written };
}

export interface OcrPageInfo {
  page: number;
  /** The page carries a recognition layer made by Paperwright. */
  hasLayer: boolean;
}

export function listOcrLayers(doc: PDFDocument): OcrPageInfo[] {
  return doc.getPages().map((p, page) => ({ page, hasLayer: hasOcrLayer(doc.context, p.node) }));
}

export const isTagged = (doc: PDFDocument): boolean => doc.catalog.has(N('StructTreeRoot'));
