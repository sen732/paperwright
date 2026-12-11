/**
 * Scrubbing characters out of embedded TrueType fonts after redaction.
 *
 * A redaction removes the text from the page, but an embedded subset font still holds the outlines of every character it was
 * made for. When some character was used only by the removed text, its outline, its entry in the font's character map, its
 * advance width and its ToUnicode and width entries in the PDF all say that the removed text contained it. For TrueType fonts
 * (simple fonts and Identity-H composite fonts) this module empties those glyphs and removes every one of those traces.
 *
 * Supported: /FontFile2 TrueType programs, as simple /TrueType fonts (code found through the font's own character map) and as
 * Type0 fonts with an Identity-H/V encoding (code = CID, glyph through CIDToGIDMap Identity or a map stream).
 * Not supported (the residue is then reported and the redaction refused unless accepted): CFF/OpenType and Type 1 programs,
 * font programs shared by several font descriptors, fonts written directly into a page rather than as objects, glyphs that a
 * kept composite glyph is built from, and codes that cannot be tied to a glyph.
 */

import { PDFArray, PDFDict, PDFName, PDFNumber, PDFRawStream, PDFRef, decodePDFRawStream, type PDFContext, type PDFObject } from 'pdf-lib';
import { parseToUnicode } from '../content/fonts';
import { N, arrayOf, dictOf, items, nameOf, numberOf, resolve } from './pdf-objects';

type Tables = Map<string, Uint8Array>;

const u16 = (b: Uint8Array, o: number): number => ((b[o] ?? 0) << 8) | (b[o + 1] ?? 0);
const i16 = (b: Uint8Array, o: number): number => (u16(b, o) << 16) >> 16;
const u32 = (b: Uint8Array, o: number): number => (((b[o] ?? 0) << 24) | ((b[o + 1] ?? 0) << 16) | ((b[o + 2] ?? 0) << 8) | (b[o + 3] ?? 0)) >>> 0;

function parseSfnt(bytes: Uint8Array): { version: number; tables: Tables } | null {
  if (bytes.length < 12) return null;
  const version = u32(bytes, 0);
  if (version !== 0x00010000 && version !== 0x74727565) return null; // 'true'
  const n = u16(bytes, 4);
  if (n === 0 || n > 64 || 12 + n * 16 > bytes.length) return null;
  const tables: Tables = new Map();
  for (let i = 0; i < n; i++) {
    const at = 12 + i * 16;
    const tag = String.fromCharCode(bytes[at]!, bytes[at + 1]!, bytes[at + 2]!, bytes[at + 3]!);
    const off = u32(bytes, at + 8);
    const len = u32(bytes, at + 12);
    if (off + len > bytes.length) return null;
    tables.set(tag, bytes.slice(off, off + len));
  }
  return { version, tables };
}

function checksum(b: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < b.length; i += 4) sum = (sum + (((b[i] ?? 0) << 24) | ((b[i + 1] ?? 0) << 16) | ((b[i + 2] ?? 0) << 8) | (b[i + 3] ?? 0))) >>> 0;
  return sum >>> 0;
}

function buildSfnt(version: number, tables: Tables): Uint8Array {
  const tags = [...tables.keys()].sort();
  const head = tables.get('head');
  if (head && head.length >= 12) head.set([0, 0, 0, 0], 8); // checkSumAdjustment is worked out last
  const n = tags.length;
  let entrySelector = 0;
  while (1 << (entrySelector + 1) <= n) entrySelector++;
  const searchRange = (1 << entrySelector) * 16;
  let size = 12 + n * 16;
  const offsets = new Map<string, number>();
  for (const t of tags) {
    offsets.set(t, size);
    size += Math.ceil(tables.get(t)!.length / 4) * 4;
  }
  const out = new Uint8Array(size);
  const put32 = (o: number, v: number): void => {
    out[o] = (v >>> 24) & 255;
    out[o + 1] = (v >>> 16) & 255;
    out[o + 2] = (v >>> 8) & 255;
    out[o + 3] = v & 255;
  };
  put32(0, version);
  out[4] = (n >> 8) & 255;
  out[5] = n & 255;
  out[6] = (searchRange >> 8) & 255;
  out[7] = searchRange & 255;
  out[8] = (entrySelector >> 8) & 255;
  out[9] = entrySelector & 255;
  const range = n * 16 - searchRange;
  out[10] = (range >> 8) & 255;
  out[11] = range & 255;
  tags.forEach((t, i) => {
    const data = tables.get(t)!;
    const at = 12 + i * 16;
    for (let k = 0; k < 4; k++) out[at + k] = t.charCodeAt(k);
    put32(at + 4, checksum(data));
    put32(at + 8, offsets.get(t)!);
    put32(at + 12, data.length);
    out.set(data, offsets.get(t)!);
  });
  const headAt = offsets.get('head');
  if (headAt !== undefined) put32(headAt + 8, (0xb1b0afba - checksum(out)) >>> 0);
  return out;
}

/** Every (platform, encoding) character map of the font as code -> glyph. Null when none can be read. */
function readCmap(data: Uint8Array | undefined): Array<{ platform: number; encoding: number; map: Map<number, number> }> | null {
  if (!data || data.length < 4) return null;
  const n = u16(data, 2);
  const out: Array<{ platform: number; encoding: number; map: Map<number, number> }> = [];
  for (let i = 0; i < n; i++) {
    const platform = u16(data, 4 + i * 8);
    const encoding = u16(data, 6 + i * 8);
    const at = u32(data, 8 + i * 8);
    if (at + 6 > data.length) continue;
    const format = u16(data, at);
    const map = new Map<number, number>();
    if (format === 0) {
      for (let c = 0; c < 256; c++) if ((data[at + 6 + c] ?? 0) !== 0) map.set(c, data[at + 6 + c]!);
    } else if (format === 6) {
      const first = u16(data, at + 6);
      const count = u16(data, at + 8);
      for (let k = 0; k < count; k++) {
        const g = u16(data, at + 10 + k * 2);
        if (g !== 0) map.set(first + k, g);
      }
    } else if (format === 4) {
      const segX2 = u16(data, at + 6);
      const ends = at + 14;
      const starts = ends + segX2 + 2;
      const deltas = starts + segX2;
      const ranges = deltas + segX2;
      for (let s = 0; s < segX2 / 2; s++) {
        const end = u16(data, ends + s * 2);
        const start = u16(data, starts + s * 2);
        const delta = u16(data, deltas + s * 2);
        const ro = u16(data, ranges + s * 2);
        if (start === 0xffff) continue;
        for (let c = start; c <= end; c++) {
          let g: number;
          if (ro === 0) g = (c + delta) & 0xffff;
          else {
            const p = ranges + s * 2 + ro + (c - start) * 2;
            const raw = u16(data, p);
            g = raw === 0 ? 0 : (raw + delta) & 0xffff;
          }
          if (g !== 0) map.set(c, g);
        }
      }
    } else if (format === 12) {
      const groups = u32(data, at + 12);
      for (let g = 0; g < groups && g < 70000; g++) {
        const s = u32(data, at + 16 + g * 12);
        const e = u32(data, at + 20 + g * 12);
        const gid = u32(data, at + 24 + g * 12);
        if (e - s > 70000) continue;
        for (let c = s; c <= e; c++) map.set(c, gid + c - s);
      }
    } else continue;
    out.push({ platform, encoding, map });
  }
  return out.length > 0 ? out : null;
}

function format4(map: Map<number, number>): Uint8Array {
  const codes = [...map.keys()].filter((c) => c <= 0xfffe).sort((a, b) => a - b);
  const segs: Array<{ start: number; end: number; delta: number }> = [];
  for (const c of codes) {
    const g = map.get(c)!;
    const last = segs[segs.length - 1];
    if (last && c === last.end + 1 && ((g - c) & 0xffff) === last.delta) last.end = c;
    else segs.push({ start: c, end: c, delta: (g - c) & 0xffff });
  }
  segs.push({ start: 0xffff, end: 0xffff, delta: 1 });
  const n = segs.length;
  const length = 16 + n * 8;
  const out = new Uint8Array(length);
  const w16 = (o: number, v: number): void => {
    out[o] = (v >> 8) & 255;
    out[o + 1] = v & 255;
  };
  let es = 0;
  while (1 << (es + 1) <= n) es++;
  w16(0, 4);
  w16(2, length);
  w16(4, 0);
  w16(6, n * 2);
  w16(8, (1 << es) * 2);
  w16(10, es);
  w16(12, n * 2 - (1 << es) * 2);
  segs.forEach((s, i) => {
    w16(14 + i * 2, s.end);
    w16(16 + n * 2 + i * 2, s.start);
    w16(16 + n * 4 + i * 2, s.delta);
    w16(16 + n * 6 + i * 2, 0);
  });
  return out;
}

function format6(map: Map<number, number>): Uint8Array {
  const codes = [...map.keys()].filter((c) => c <= 0xffff).sort((a, b) => a - b);
  const first = codes[0] ?? 0;
  const count = codes.length === 0 ? 0 : codes[codes.length - 1]! - first + 1;
  const out = new Uint8Array(10 + count * 2);
  const w16 = (o: number, v: number): void => {
    out[o] = (v >> 8) & 255;
    out[o + 1] = v & 255;
  };
  w16(0, 6);
  w16(2, out.length);
  w16(6, first);
  w16(8, count);
  for (const c of codes) w16(10 + (c - first) * 2, map.get(c)!);
  return out;
}

function writeCmap(maps: Array<{ platform: number; encoding: number; map: Map<number, number> }>): Uint8Array {
  const subtables = maps.map((m) => (m.platform === 1 ? format6(m.map) : format4(m.map)));
  const head = 4 + maps.length * 8;
  let size = head;
  const offs = subtables.map((s) => {
    const o = size;
    size += s.length;
    return o;
  });
  const out = new Uint8Array(size);
  out[2] = (maps.length >> 8) & 255;
  out[3] = maps.length & 255;
  maps.forEach((m, i) => {
    const at = 4 + i * 8;
    out[at] = (m.platform >> 8) & 255;
    out[at + 1] = m.platform & 255;
    out[at + 2] = (m.encoding >> 8) & 255;
    out[at + 3] = m.encoding & 255;
    out[at + 4] = (offs[i]! >>> 24) & 255;
    out[at + 5] = (offs[i]! >>> 16) & 255;
    out[at + 6] = (offs[i]! >>> 8) & 255;
    out[at + 7] = offs[i]! & 255;
    out.set(subtables[i]!, offs[i]!);
  });
  return out;
}

interface Glyphs {
  count: number;
  data: Uint8Array[];
}

function readGlyphs(tables: Tables): Glyphs | null {
  const head = tables.get('head');
  const maxp = tables.get('maxp');
  const loca = tables.get('loca');
  const glyf = tables.get('glyf');
  if (!head || !maxp || !loca || !glyf) return null;
  const long = i16(head, 50) === 1;
  const count = u16(maxp, 4);
  if (loca.length < (count + 1) * (long ? 4 : 2)) return null;
  const off = (i: number): number => (long ? u32(loca, i * 4) : u16(loca, i * 2) * 2);
  const data: Uint8Array[] = [];
  for (let g = 0; g < count; g++) {
    const a = off(g);
    const b = off(g + 1);
    if (b < a || b > glyf.length) return null;
    data.push(glyf.slice(a, b));
  }
  return { count, data };
}

/** Glyphs a composite glyph is built from. */
function componentsOf(g: Uint8Array): number[] {
  if (g.length < 10 || i16(g, 0) >= 0) return [];
  const out: number[] = [];
  let at = 10;
  for (let guard = 0; guard < 256 && at + 4 <= g.length; guard++) {
    const flags = u16(g, at);
    out.push(u16(g, at + 2));
    at += 4 + (flags & 1 ? 4 : 2);
    if (flags & 0x8) at += 2;
    else if (flags & 0x40) at += 4;
    else if (flags & 0x80) at += 8;
    if (!(flags & 0x20)) break;
  }
  return out;
}

function writeGlyphs(tables: Tables, glyphs: Glyphs, blank: ReadonlySet<number>): void {
  const parts: Uint8Array[] = [];
  const offsets: number[] = [];
  let size = 0;
  for (let g = 0; g < glyphs.count; g++) {
    offsets.push(size);
    if (blank.has(g)) continue;
    const d = glyphs.data[g]!;
    const padded = Math.ceil(d.length / 4) * 4;
    const copy = new Uint8Array(padded);
    copy.set(d);
    parts.push(copy);
    size += padded;
  }
  offsets.push(size);
  const glyf = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    glyf.set(p, at);
    at += p.length;
  }
  const loca = new Uint8Array(offsets.length * 4);
  offsets.forEach((o, i) => {
    loca[i * 4] = (o >>> 24) & 255;
    loca[i * 4 + 1] = (o >>> 16) & 255;
    loca[i * 4 + 2] = (o >>> 8) & 255;
    loca[i * 4 + 3] = o & 255;
  });
  tables.set('glyf', glyf);
  tables.set('loca', loca);
  const head = tables.get('head')!;
  head[50] = 0;
  head[51] = 1; // long offsets
}

function blankMetrics(tables: Tables, blank: ReadonlySet<number>): void {
  const hhea = tables.get('hhea');
  const hmtx = tables.get('hmtx');
  const maxp = tables.get('maxp');
  if (!hhea || !hmtx || !maxp) return;
  const metrics = u16(hhea, 34);
  const count = u16(maxp, 4);
  for (const g of blank) {
    if (g < metrics && g * 4 + 4 <= hmtx.length) hmtx.fill(0, g * 4, g * 4 + 4);
    else {
      const at = metrics * 4 + (g - metrics) * 2;
      if (g < count && at + 2 <= hmtx.length) hmtx.fill(0, at, at + 2);
    }
  }
}

function cmapText(width: 1 | 2, entries: Map<number, string>): string {
  const hex = (n: number, digits: number): string => n.toString(16).toUpperCase().padStart(digits, '0');
  const d = width * 2;
  const uni = (s: string): string => [...s].map((ch) => hex(ch.charCodeAt(0), 4)).join('');
  const rows = [...entries].sort((a, b) => a[0] - b[0]).filter(([, v]) => v !== '');
  const blocks: string[] = [];
  for (let i = 0; i < rows.length; i += 100) blocks.push(`${Math.min(100, rows.length - i)} beginbfchar\n${rows.slice(i, i + 100).map(([c, v]) => `<${hex(c, d)}> <${uni(v)}>`).join('\n')}\nendbfchar`);
  return `/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n1 begincodespacerange\n<${hex(0, d)}> <${'F'.repeat(d)}>\nendcodespacerange\n${blocks.join('\n')}\nendcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n`;
}

function streamData(ctx: PDFContext, value: PDFObject | undefined): Uint8Array | null {
  const s = resolve(ctx, value);
  if (!(s instanceof PDFRawStream)) return null;
  try {
    return decodePDFRawStream(s).decode();
  } catch {
    return null;
  }
}

function dictEntries(dict: PDFDict, skip: string[]): Record<string, PDFObject> {
  const out: Record<string, PDFObject> = {};
  for (const [k, v] of dict.entries()) if (!skip.includes(k.decodeText())) out[k.decodeText()] = v;
  return out;
}

export interface ScrubTarget {
  /** The font object's key (`12 0 R`) as the redaction recorded it. */
  key: string;
  /** Codes (and the characters they stood for) used only by the removed text. */
  codes: Map<number, string>;
  /** Codes of this font that remaining text still shows. */
  shown: ReadonlySet<number>;
}

/** What was done for one font: the codes that no longer leave any trace in the font. */
export interface ScrubOutcome {
  key: string;
  handled: Set<number>;
  why: string | null;
}

export function scrubFont(ctx: PDFContext, target: ScrubTarget): ScrubOutcome {
  const none = (why: string): ScrubOutcome => ({ key: target.key, handled: new Set(), why });
  const match = /^(\d+) (\d+)(?: R)?$/.exec(target.key);
  if (!match) return none('the font is written directly into a page');
  const fontRef = PDFRef.of(Number(match[1]), Number(match[2]));
  const font = ctx.lookup(fontRef);
  if (!(font instanceof PDFDict)) return none('the font object could not be read');
  const subtype = nameOf(ctx, font.get(N('Subtype')))?.decodeText();
  let descriptor: PDFDict | undefined;
  let cid: PDFDict | undefined;
  if (subtype === 'Type0') {
    cid = dictOf(ctx, items(arrayOf(ctx, font.get(N('DescendantFonts'))))[0]);
    const enc = nameOf(ctx, font.get(N('Encoding')))?.decodeText();
    if (!cid || nameOf(ctx, cid.get(N('Subtype')))?.decodeText() !== 'CIDFontType2' || (enc !== 'Identity-H' && enc !== 'Identity-V')) return none('only Identity-H TrueType composite fonts are supported');
    descriptor = dictOf(ctx, cid.get(N('FontDescriptor')));
  } else if (subtype === 'TrueType') descriptor = dictOf(ctx, font.get(N('FontDescriptor')));
  else return none(`${subtype ?? 'this'} fonts are not supported`);
  const fileRef = descriptor?.get(N('FontFile2'));
  if (!descriptor || !(fileRef instanceof PDFRef)) return none('the font program is not a TrueType file object');
  // a font program shared by another descriptor would lose glyphs that other font uses
  let users = 0;
  for (const [, obj] of ctx.enumerateIndirectObjects()) if (obj instanceof PDFDict && obj.get(N('FontFile2')) instanceof PDFRef && (obj.get(N('FontFile2')) as PDFRef).tag === fileRef.tag) users++;
  if (users !== 1) return none('the font program is shared with another font');
  const file = ctx.lookup(fileRef);
  if (!(file instanceof PDFRawStream)) return none('the font program could not be read');
  let raw: Uint8Array;
  try {
    raw = decodePDFRawStream(file).decode();
  } catch {
    return none('the font program could not be decoded');
  }
  const sfnt = parseSfnt(raw);
  if (!sfnt) return none('the font program is not a plain TrueType file');
  const glyphs = readGlyphs(sfnt.tables);
  if (!glyphs) return none('the glyph data could not be read');
  const cmaps = readCmap(sfnt.tables.get('cmap'));

  const gidOf = (code: number, ch: string | undefined): number | null => {
    if (subtype === 'Type0') {
      const map = resolve(ctx, cid!.get(N('CIDToGIDMap')));
      if (map instanceof PDFRawStream) {
        const bytes = streamData(ctx, map);
        if (!bytes || code * 2 + 1 >= bytes.length) return null;
        return (bytes[code * 2]! << 8) | bytes[code * 2 + 1]!;
      }
      if (map instanceof PDFName && map.decodeText() !== 'Identity') return null;
      return code;
    }
    if (!cmaps) return null;
    const cp = ch && ch !== '?' ? ch.codePointAt(0) : undefined;
    const tries: Array<[number, number | undefined]> = [
      [3, cp],
      [3, 0xf000 + code],
      [3, code],
      [1, code],
      [0, cp],
    ];
    for (const [platform, c] of tries) {
      if (c === undefined) continue;
      for (const m of cmaps) {
        if (m.platform !== platform) continue;
        const g = m.map.get(c);
        if (g !== undefined) return g;
      }
    }
    return null;
  };

  const keep = new Set<number>([0]);
  for (const code of target.shown) {
    const g = gidOf(code, undefined);
    if (g !== null) keep.add(g);
  }
  // any code not shown but kept alive some other way is not our concern; a glyph still shown anywhere is
  const blank = new Set<number>();
  const handled = new Set<number>();
  for (const [code, ch] of target.codes) {
    const g = gidOf(code, ch);
    if (g === null || g <= 0 || g >= glyphs.count || keep.has(g)) continue;
    blank.add(g);
    handled.add(code);
  }
  if (blank.size === 0) return none('no glyph could be tied to the removed characters');
  // glyphs a kept composite glyph is made from must stay
  for (let g = 0; g < glyphs.count; g++) {
    if (blank.has(g)) continue;
    for (const part of componentsOf(glyphs.data[g]!)) {
      if (blank.has(part)) {
        blank.delete(part);
        for (const [code, ch] of target.codes) if (gidOf(code, ch) === part) handled.delete(code);
      }
    }
  }
  if (blank.size === 0) return none('the glyphs are parts of other glyphs');

  const tables = sfnt.tables;
  writeGlyphs(tables, glyphs, blank);
  blankMetrics(tables, blank);
  if (cmaps) tables.set('cmap', writeCmap(cmaps.map((m) => ({ ...m, map: new Map([...m.map].filter(([, g]) => !blank.has(g))) }))));
  const post = tables.get('post');
  if (post && post.length >= 32) {
    const slim = post.slice(0, 32);
    slim.set([0, 3, 0, 0], 0); // format 3: no glyph names
    tables.set('post', slim);
  }
  for (const t of ['hdmx', 'LTSH', 'VDMX', 'kern', 'GPOS', 'GSUB', 'GDEF', 'DSIG']) tables.delete(t);
  const rebuilt = buildSfnt(sfnt.version, tables);
  const replacement = ctx.flateStream(rebuilt, { ...dictEntries(file.dict, ['Length', 'Filter', 'DecodeParms', 'DL', 'Length1']), Length1: rebuilt.length } as never);
  ctx.assign(fileRef, replacement);

  // the PDF's own copies of the same facts
  const holder = font;
  const tu = streamData(ctx, holder.get(N('ToUnicode')));
  if (tu) {
    const parsed = parseToUnicode(tu);
    const text = new TextDecoder('latin1').decode(tu);
    const width = (/begincodespacerange\s*<([0-9A-Fa-f]+)>/.exec(text)?.[1]?.length ?? (subtype === 'Type0' ? 4 : 2)) >= 4 ? 2 : 1;
    if (parsed) {
      for (const code of handled) parsed.delete(code);
      const ref = holder.get(N('ToUnicode'));
      const next = new TextEncoder().encode(cmapText(width, parsed));
      if (ref instanceof PDFRef) ctx.assign(ref, ctx.flateStream(next));
      else holder.set(N('ToUnicode'), ctx.register(ctx.flateStream(next)));
    }
  }
  if (subtype === 'TrueType') {
    const widths = arrayOf(ctx, font.get(N('Widths')));
    const first = numberOf(ctx, font.get(N('FirstChar'))) ?? 0;
    if (widths) {
      const list = items(widths).map((v) => numberOf(ctx, v) ?? 0);
      for (const code of handled) if (code >= first && code - first < list.length) list[code - first] = 0;
      font.set(N('Widths'), ctx.obj(list));
    }
  } else if (cid) {
    const w = arrayOf(ctx, cid.get(N('W')));
    if (w) {
      const map = new Map<number, number>();
      const flat = items(w);
      for (let i = 0; i < flat.length; ) {
        const start = numberOf(ctx, flat[i]);
        const second = resolve(ctx, flat[i + 1]);
        if (start === undefined) break;
        if (second instanceof PDFArray) {
          items(second).forEach((v, k) => map.set(start + k, numberOf(ctx, v) ?? 0));
          i += 2;
        } else {
          const end = numberOf(ctx, second);
          const width = numberOf(ctx, flat[i + 2]) ?? 0;
          if (end === undefined || end - start > 70000) break;
          for (let c = start; c <= end; c++) map.set(c, width);
          i += 3;
        }
      }
      for (const code of handled) map.delete(code);
      const keys = [...map.keys()].sort((a, b) => a - b);
      const out: Array<number | number[]> = [];
      for (let i = 0; i < keys.length; ) {
        let j = i;
        while (j + 1 < keys.length && keys[j + 1] === keys[j]! + 1) j++;
        out.push(keys[i]!, keys.slice(i, j + 1).map((k) => map.get(k)!));
        i = j + 1;
      }
      cid.set(N('W'), ctx.obj(out as never));
    }
  }
  void PDFNumber;
  return { key: target.key, handled, why: null };
}
