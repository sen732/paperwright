/**
 * What the text editor needs to know about a font: how a code in a content stream maps to a character, how wide it is,
 * and whether a new character can be shown with it. Anything that cannot be known for certain makes the font
 * non-editable, with a reason the person can read.
 */

import { Encodings, Font } from '@pdf-lib/standard-fonts';
import { PDFArray, PDFDict, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFStream, decodePDFRawStream, type PDFContext, type PDFObject } from 'pdf-lib';
import { N, arrayOf, dictOf, items, nameOf, numberOf, refKey, resolve } from '../edit/pdf-objects';

export interface TextFont {
  /** Key of the font object, or null for a direct dictionary. */
  ref: string | null;
  baseFont: string;
  subtype: string;
  bytesPerCode: 1 | 2;
  subset: boolean;
  embedded: boolean;
  /** Why text in this font cannot be edited, or null. */
  readOnlyReason: string | null;
  /** The characters a code stands for, or null when that cannot be known. */
  decode(code: number): string | null;
  /** The glyph name the PDF's own encoding gives a code (simple fonts), or null when it does not say. */
  glyphName?(code: number): string | null;
  /** Advance of a code, in thousandths of the font size. */
  width(code: number): number;
  ascent: number;
  descent: number;
  /** True for the 14 standard fonts that are not embedded: every character the encoding has is available. */
  standardUnembedded: boolean;
  /** The font descriptor's flags (1 fixed pitch, 2 serif, 64 italic, 262144 forced bold), 0 when there is none. */
  flags: number;
  /** Codes for `text`, preferring codes in `used`; or the characters that cannot be shown. */
  encode(text: string, used: ReadonlySet<number>): { codes: number[] } | { missing: string[] };
}

const WINANSI_NAMES = new Map<number, string>();
const WINANSI_CP = new Map<number, number>();
const NAME_TO_CP = new Map<string, number>();
for (const cp of Encodings.WinAnsi.supportedCodePoints) {
  const { code, name } = Encodings.WinAnsi.encodeUnicodeCodePoint(cp);
  WINANSI_NAMES.set(code, name);
  WINANSI_CP.set(code, cp);
  NAME_TO_CP.set(name, cp);
}
const EXTRA_NAMES: Record<string, number> = { fi: 0xfb01, fl: 0xfb02, dotlessi: 0x131, Lslash: 0x141, lslash: 0x142, space: 32, hyphen: 45, nbspace: 160, sfthyphen: 173, fraction: 0x2044, dotaccent: 0x2d9, hungarumlaut: 0x2dd, ogonek: 0x2db, breve: 0x2d8, ring: 0x2da, caron: 0x2c7, cedilla: 0xb8, dieresis: 0xa8, grave: 0x60, acute: 0xb4, circumflex: 0x2c6, tilde: 0x2dc, macron: 0xaf, quoteright: 0x2019, quoteleft: 0x2018, quotesingle: 0x27, quotesinglbase: 0x201a, quotedblbase: 0x201e, guilsinglleft: 0x2039, guilsinglright: 0x203a, periodcentered: 0xb7 };
for (const [name, cp] of Object.entries(EXTRA_NAMES)) NAME_TO_CP.set(name, cp);

/** StandardEncoding (PDF 32000-1, Annex D.2): the built-in encoding of the standard fonts. */
const STANDARD_NAMES = new Map<number, string>();
{
  const ascii = 'space exclam quotedbl numbersign dollar percent ampersand quoteright parenleft parenright asterisk plus comma hyphen period slash zero one two three four five six seven eight nine colon semicolon less equal greater question at A B C D E F G H I J K L M N O P Q R S T U V W X Y Z bracketleft backslash bracketright asciicircum underscore quoteleft a b c d e f g h i j k l m n o p q r s t u v w x y z braceleft bar braceright asciitilde'.split(' ');
  ascii.forEach((name, i) => STANDARD_NAMES.set(32 + i, name));
  const high: Array<[number, string]> = [
    [161, 'exclamdown'], [162, 'cent'], [163, 'sterling'], [164, 'fraction'], [165, 'yen'], [166, 'florin'], [167, 'section'], [168, 'currency'], [169, 'quotesingle'], [170, 'quotedblleft'],
    [171, 'guillemotleft'], [172, 'guilsinglleft'], [173, 'guilsinglright'], [174, 'fi'], [175, 'fl'], [177, 'endash'], [178, 'dagger'], [179, 'daggerdbl'], [180, 'periodcentered'], [182, 'paragraph'],
    [183, 'bullet'], [184, 'quotesinglbase'], [185, 'quotedblbase'], [186, 'quotedblright'], [187, 'guillemotright'], [188, 'ellipsis'], [189, 'perthousand'], [191, 'questiondown'], [193, 'grave'],
    [194, 'acute'], [195, 'circumflex'], [196, 'tilde'], [197, 'macron'], [198, 'breve'], [199, 'dotaccent'], [200, 'dieresis'], [202, 'ring'], [203, 'cedilla'], [205, 'hungarumlaut'], [206, 'ogonek'],
    [207, 'caron'], [208, 'emdash'], [225, 'AE'], [227, 'ordfeminine'], [232, 'Lslash'], [233, 'Oslash'], [234, 'OE'], [235, 'ordmasculine'], [241, 'ae'], [245, 'dotlessi'], [248, 'lslash'], [249, 'oslash'],
    [250, 'oe'], [251, 'germandbls'],
  ];
  for (const [code, name] of high) STANDARD_NAMES.set(code, name);
}

export function glyphNameToUnicode(name: string): number | null {
  const known = NAME_TO_CP.get(name);
  if (known !== undefined) return known;
  const uni = /^uni([0-9A-Fa-f]{4})$/.exec(name) ?? /^u([0-9A-Fa-f]{4,6})$/.exec(name);
  if (uni) return parseInt(uni[1] as string, 16);
  return null;
}

const STANDARD_ALIASES: Array<[RegExp, string]> = [
  [/^(Arial|Helvetica)(MT)?([,-]?(Bold)?(Italic|Oblique)?(Bold)?)?$/i, 'Helvetica'],
  [/^(TimesNewRoman|Times-?Roman|Times)(PS)?(MT)?([,-]?(Bold)?(Italic)?(Bold)?)?$/i, 'Times'],
  [/^(CourierNew|Courier)(PS)?(MT)?([,-]?(Bold)?(Oblique|Italic)?(Bold)?)?$/i, 'Courier'],
];

function standardFace(base: string): string | null {
  const clean = base.replace(/^[A-Z]{6}\+/, '');
  for (const [pattern, family] of STANDARD_ALIASES) {
    if (!pattern.test(clean)) continue;
    const bold = /bold/i.test(clean);
    const italic = /italic|oblique/i.test(clean);
    if (family === 'Times') return bold && italic ? 'Times-BoldItalic' : bold ? 'Times-Bold' : italic ? 'Times-Italic' : 'Times-Roman';
    return `${family}${bold || italic ? '-' : ''}${bold ? 'Bold' : ''}${italic ? 'Oblique' : ''}`;
  }
  return null;
}

function streamBytes(ctx: PDFContext, object: PDFObject | undefined): Uint8Array | null {
  const s = resolve(ctx, object);
  if (s instanceof PDFRawStream) {
    try {
      return decodePDFRawStream(s).decode();
    } catch {
      return null;
    }
  }
  if (s instanceof PDFStream) return null;
  return null;
}

/** The glyph name StandardEncoding gives a code, or null. */
export function standardEncodingName(code: number): string | null {
  return STANDARD_NAMES.get(code) ?? null;
}

/** A /ToUnicode CMap: code -> text. Null when it cannot be read. */
export function parseToUnicode(bytes: Uint8Array): Map<number, string> | null {
  const text = new TextDecoder('latin1').decode(bytes);
  const map = new Map<number, string>();
  const u = (hex: string): string => {
    const b = hex.length % 4 === 0 ? hex : hex.padStart(Math.ceil(hex.length / 4) * 4, '0');
    let out = '';
    for (let i = 0; i < b.length; i += 4) out += String.fromCharCode(parseInt(b.slice(i, i + 4), 16));
    return out;
  };
  for (const block of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const m of (block[1] as string).matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]*)>/g)) map.set(parseInt(m[1] as string, 16), u(m[2] as string));
  }
  for (const block of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    const body = block[1] as string;
    for (const m of body.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(<([0-9A-Fa-f]*)>|\[([^\]]*)\])/g)) {
      const lo = parseInt(m[1] as string, 16);
      const hi = parseInt(m[2] as string, 16);
      if (hi < lo || hi - lo > 65535) return null;
      if (m[4] !== undefined) {
        const base = u(m[4]);
        for (let c = lo; c <= hi; c++) map.set(c, base.length === 0 ? '' : base.slice(0, -1) + String.fromCharCode(base.charCodeAt(base.length - 1) + c - lo));
      } else {
        const list = [...(m[5] as string).matchAll(/<([0-9A-Fa-f]*)>/g)].map((x) => u(x[1] as string));
        for (let c = lo; c <= hi; c++) map.set(c, list[c - lo] ?? '');
      }
    }
  }
  return map;
}

function widthsOfType0(ctx: PDFContext, descendant: PDFDict): { dw: number; w: Map<number, number> } {
  const dw = numberOf(ctx, descendant.get(N('DW'))) ?? 1000;
  const w = new Map<number, number>();
  const arr = arrayOf(ctx, descendant.get(N('W')));
  if (arr) {
    const list = items(arr);
    for (let i = 0; i < list.length; ) {
      const first = numberOf(ctx, list[i]);
      const second = resolve(ctx, list[i + 1]);
      if (first === undefined) break;
      if (second instanceof PDFArray) {
        items(second).forEach((x, k) => w.set(first + k, numberOf(ctx, x) ?? 0));
        i += 2;
      } else {
        const last = numberOf(ctx, second);
        const width = numberOf(ctx, list[i + 2]);
        if (last === undefined || width === undefined || last - first > 65535) break;
        for (let c = first; c <= last; c++) w.set(c, width);
        i += 3;
      }
    }
  }
  return { dw, w };
}

function isSubset(base: string): boolean {
  return /^[A-Z]{6}\+/.test(base);
}

/** Reads one font dictionary. */
export function loadFont(ctx: PDFContext, fontObject: PDFObject | undefined): TextFont {
  const font = dictOf(ctx, fontObject);
  const refId = fontObject instanceof PDFRef ? refKey(fontObject) : null;
  const dead = (reason: string, base = '', subtype = ''): TextFont => ({
    ref: refId,
    baseFont: base,
    subtype,
    bytesPerCode: 1,
    subset: false,
    embedded: false,
    readOnlyReason: reason,
    flags: 0,
    decode: () => null,
    width: () => 0,
    ascent: 0.78,
    descent: -0.22,
    standardUnembedded: false,
    encode: () => ({ missing: [] }),
  });
  if (!font) return dead('the font is missing from the page');
  const subtype = nameOf(ctx, font.get(N('Subtype')))?.decodeText() ?? '';
  const base = nameOf(ctx, font.get(N('BaseFont')))?.decodeText() ?? '';
  // a font this application put in says that every letter of its map is really there, although it has a subset's name
  const subset = isSubset(base) && !font.has(N('PWLetters'));
  const toUni = (() => {
    const bytes = streamBytes(ctx, font.get(N('ToUnicode')));
    return bytes ? parseToUnicode(bytes) : null;
  })();

  // Its letters are drawings, so it stays read-only; its ToUnicode map (when it has one) still says which text the codes stand for.
  if (subtype === 'Type3') return { ...dead('it is a Type 3 font, whose letters are drawings rather than text', base, subtype), decode: (code) => toUni?.get(code) ?? null };
  if (subtype === 'Type0') {
    const enc = resolve(ctx, font.get(N('Encoding')));
    const encName = enc instanceof PDFName ? enc.decodeText() : null;
    if (encName !== 'Identity-H' && encName !== 'Identity-V') return dead('it uses a character map other than Identity-H', base, subtype);
    const descendant = dictOf(ctx, items(arrayOf(ctx, font.get(N('DescendantFonts'))))[0]);
    if (!descendant) return dead('its descendant font is missing', base, subtype);
    const descriptor = dictOf(ctx, descendant.get(N('FontDescriptor')));
    const embedded = !!descriptor && (descriptor.has(N('FontFile')) || descriptor.has(N('FontFile2')) || descriptor.has(N('FontFile3')));
    const { dw, w } = widthsOfType0(ctx, descendant);
    // The PDF has no tab: a glyph whose map says "tab" (or another blank control character) is the font's blank glyph, drawn as
    // an ordinary space between words. It is read as a space (not as a tab stop that would show eight characters wide).
    const blank = (text: string): boolean => /^[\t\u000b\u000c]$/.test(text);
    const originallyBlank = new Set<number>();
    if (toUni) for (const [code, text] of toUni) if (blank(text)) { originallyBlank.add(code); toUni.set(code, ' '); }
    const reverse = new Map<string, number>();
    // A code that really is a space is preferred over one that was read as a space.
    if (toUni) for (const [code, text] of toUni) if (text.length > 0 && !reverse.has(text) && !originallyBlank.has(code)) reverse.set(text, code);
    if (toUni) for (const [code, text] of toUni) if (text.length > 0 && !reverse.has(text)) reverse.set(text, code);
    const longest = Math.max(1, ...[...reverse.keys()].map((k) => k.length));
    return {
      ref: refId,
      baseFont: base,
      subtype,
      bytesPerCode: 2,
      subset,
      embedded,
      readOnlyReason: toUni ? null : 'it has no map from its codes to characters (ToUnicode), so its text cannot be read reliably',
      decode: (code) => (toUni ? (toUni.get(code) ?? null) : null),
      width: (code) => w.get(code) ?? dw,
      ascent: (numberOf(ctx, descriptor?.get(N('Ascent'))) ?? 780) / 1000,
      // Some producers (Skia when Chrome or Edge prints to PDF on Windows) write the descent as a positive number; it is always below the baseline.
      descent: -Math.abs(numberOf(ctx, descriptor?.get(N('Descent'))) ?? 220) / 1000,
      standardUnembedded: false,
      flags: numberOf(ctx, descriptor?.get(N('Flags'))) ?? 0,
      encode: (text, used) => {
        const codes: number[] = [];
        const missing: string[] = [];
        for (let i = 0; i < text.length; ) {
          let hit: [string, number] | null = null;
          for (let n = Math.min(longest, text.length - i); n >= 1 && !hit; n--) {
            const piece = text.slice(i, i + n);
            const code = reverse.get(piece);
            if (code !== undefined) hit = [piece, code];
          }
          if (!hit || (embedded && subset && !used.has(hit[1]))) {
            missing.push(String.fromCodePoint(text.codePointAt(i) as number));
            i += text.codePointAt(i)! > 0xffff ? 2 : 1;
          } else {
            codes.push(hit[1]);
            i += hit[0].length;
          }
        }
        return missing.length > 0 ? { missing: [...new Set(missing)] } : { codes };
      },
    };
  }
  if (subtype !== 'Type1' && subtype !== 'TrueType' && subtype !== 'MMType1') return dead(`it is a "${subtype || 'unknown'}" font`, base, subtype);

  // Simple fonts: build code -> name -> character from the encoding.
  const descriptor = dictOf(ctx, font.get(N('FontDescriptor')));
  const embedded = !!descriptor && (descriptor.has(N('FontFile')) || descriptor.has(N('FontFile2')) || descriptor.has(N('FontFile3')));
  const face = standardFace(base);
  const standardUnembedded = !embedded && face !== null;
  const flags = numberOf(ctx, descriptor?.get(N('Flags'))) ?? (standardUnembedded ? 32 : 0);
  const symbolic = (flags & 4) !== 0 && (flags & 32) === 0;
  const encObj = resolve(ctx, font.get(N('Encoding')));
  let baseName: string | null = null;
  const differences = new Map<number, string>();
  if (encObj instanceof PDFName) baseName = encObj.decodeText();
  else if (encObj instanceof PDFDict) {
    baseName = nameOf(ctx, encObj.get(N('BaseEncoding')))?.decodeText() ?? null;
    const diff = arrayOf(ctx, encObj.get(N('Differences')));
    if (diff) {
      let code = 0;
      for (const item of items(diff)) {
        const n = resolve(ctx, item);
        if (n instanceof PDFNumber) code = n.asNumber();
        else if (n instanceof PDFName) differences.set(code++, n.decodeText());
      }
    }
  }
  let table: Map<number, string> | null; // code -> glyph name
  let reason: string | null = null;
  if (baseName === 'WinAnsiEncoding') table = WINANSI_NAMES;
  else if (baseName === 'StandardEncoding') table = STANDARD_NAMES;
  else if (baseName === null && !symbolic) table = standardUnembedded || !embedded ? STANDARD_NAMES : STANDARD_NAMES;
  else table = null;
  if (baseName === 'MacRomanEncoding' || baseName === 'MacExpertEncoding') reason = `its encoding is ${baseName}`;
  if (symbolic && baseName === null && !toUni) reason = 'it is a symbolic font without a map to characters';

  const decodeTable = new Map<number, string | null>();
  for (let code = 0; code < 256; code++) {
    let character: string | null = null;
    const name = differences.get(code) ?? table?.get(code);
    if (name !== undefined) {
      const cp = glyphNameToUnicode(name);
      if (cp !== null) character = String.fromCodePoint(cp);
    }
    const fromMap = toUni?.get(code);
    if (character === null && fromMap !== undefined) character = fromMap;
    else if (character !== null && fromMap !== undefined && fromMap !== character && fromMap.length > 0 && !(name !== undefined && glyphNameToUnicode(name) === null)) {
      // The encoding and the ToUnicode map disagree about this code: do not guess which is right.
      reason ??= `its encoding and its character map disagree about code ${code}`;
    }
    decodeTable.set(code, character);
  }

  const firstChar = numberOf(ctx, font.get(N('FirstChar'))) ?? 0;
  const widthsArray = arrayOf(ctx, font.get(N('Widths')));
  const widths = widthsArray ? items(widthsArray).map((x) => numberOf(ctx, x) ?? 0) : null;
  const missingWidth = numberOf(ctx, descriptor?.get(N('MissingWidth'))) ?? 0;
  const afm = face ? Font.load(face as never) : null;
  const widthOf = (code: number): number => {
    if (widths) {
      const w = widths[code - firstChar];
      if (w !== undefined && code >= firstChar) return w;
      return missingWidth;
    }
    if (afm) {
      const name = differences.get(code) ?? table?.get(code);
      const w = name === undefined ? undefined : afm.getWidthOfGlyph(name);
      return typeof w === 'number' ? w : 0;
    }
    return missingWidth;
  };
  const reverse = new Map<string, number[]>();
  for (const [code, character] of decodeTable) {
    if (character === null || character.length === 0) continue;
    const list = reverse.get(character) ?? [];
    list.push(code);
    reverse.set(character, list);
  }
  return {
    ref: refId,
    baseFont: base,
    subtype,
    bytesPerCode: 1,
    subset,
    embedded,
    readOnlyReason: reason,
    decode: (code) => decodeTable.get(code) ?? null,
    // only when the PDF itself names the glyph: a built-in encoding inside the font program is not consulted
    glyphName: (code) => differences.get(code) ?? (baseName !== null ? (table?.get(code) ?? null) : null),
    width: widthOf,
    ascent: (numberOf(ctx, descriptor?.get(N('Ascent'))) ?? 780) / 1000,
    // Some producers (Skia when Chrome or Edge prints to PDF on Windows) write the descent as a positive number; it is always below the baseline.
    descent: -Math.abs(numberOf(ctx, descriptor?.get(N('Descent'))) ?? 220) / 1000,
    standardUnembedded,
    flags,
    encode: (text, used) => {
      const codes: number[] = [];
      const missing: string[] = [];
      for (const ch of text) {
        const candidates = (reverse.get(ch) ?? []).filter((c) => {
          if (standardUnembedded) return true;
          if (used.has(c)) return true;
          // An embedded font that is a subset holds only the glyphs it was used for; a full one holds those it gives a width.
          return !subset && widthOf(c) > 0;
        });
        const best = candidates.find((c) => used.has(c)) ?? candidates[0];
        if (best === undefined) missing.push(ch);
        else codes.push(best);
      }
      return missing.length > 0 ? { missing: [...new Set(missing)] } : { codes };
    },
  };
}
