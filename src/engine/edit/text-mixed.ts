/**
 * Editing a paragraph that mixes typefaces or colours at one size (a bold word, a red word, an italic phrase). The text is edited
 * as plain characters; every character keeps the style it had, and new characters take the style of what they replace or of the
 * character before them. The paragraph is wrapped with each character's own font widths and every line is written again as text
 * operations, one piece per stretch of one style, in the page's own fonts and colours (no overlay). Lines before the first changed
 * one are left exactly as they were. The text state and fill colour are put back after the written lines.
 *
 * Not supported here yet (refused, file untouched): paragraph breaks and joins, justified small capitals, words of another size.
 */

import { PDFDict, PDFName, PDFRef, type PDFDocument } from 'pdf-lib';
import { PaperwrightError } from '../../shared/errors';
import { invert, readPageObjects } from '../content/objects';
import { loadFont, type TextFont } from '../content/fonts';
import { multiply, type TextRun } from '../content/text-runs';
import { hexString } from '../content/tokenizer';
import { visibleBox } from './page-boxes';
import { pageResources, subDict, uniqueName } from './stamp';
import { afterTextObject, marksUnder, readUnderlines, underlineContent, type UnderlineBar } from './underline';
import { TextEditSession, bytesOf, groupLines, type ByteEdit } from './text-edit';
import { blockAlignment, dominantKey, lineRight, paragraphText, styleKey, virtualSpaces, type Align } from './text-layout';
import { embedFontFile, embeddedBefore, readFontFile } from './font-file';
import type { EditWarning, FontFiles } from './types';

const refuse = (detail: string): PaperwrightError => new PaperwrightError('edit-invalid-selection', `This text cannot be edited: ${detail}.`);
const MAX_NEW_LINES = 200;
const fmt = (n: number): string => (Math.round(n * 1e6) / 1e6).toString();

interface Style {
  id: number;
  font: TextFont;
  resource: string;
  size: number;
  /** The colour as the operator that sets it: "1 0 0 rg". */
  fill: string;
  /** The colour as a run reads it back ("rg 1 0 0"). */
  colour: string;
  /** What a run in this style reads back as: the font object (or resource), the colour and the size. */
  key: string;
  /** Underlined: a bar is drawn below the text (see underline.ts). */
  underline: boolean;
}
const styleKeyOf = (font: TextFont, resource: string, colour: string, size: number): string => `${font.ref ?? resource}|${colour}|${fmt(size)}`;
interface Char {
  ch: string;
  style: number;
}

const nameOf = (resource: string): string => '/' + resource.replace(/[^A-Za-z0-9_.+-]/g, (c) => `#${c.charCodeAt(0).toString(16).padStart(2, '0')}`);
function fillOperator(run: TextRun): string {
  const [op, ...args] = (run.style.split('|')[2] ?? '').split(' ');
  return `${args.join(' ')} ${op}`.trim();
}

/** For each character of `to`, the index in `from` it came from, or -1 when it is new (a plain longest-common-subsequence walk with a cap). */
export function matchChars(from: string, to: string): number[] {
  const out = new Array<number>(to.length).fill(-1);
  let head = 0;
  while (head < from.length && head < to.length && from[head] === to[head]) {
    out[head] = head;
    head++;
  }
  let tail = 0;
  while (tail < from.length - head && tail < to.length - head && from[from.length - 1 - tail] === to[to.length - 1 - tail]) {
    out[to.length - 1 - tail] = from.length - 1 - tail;
    tail++;
  }
  const a = from.slice(head, from.length - tail);
  const b = to.slice(head, to.length - tail);
  if (a.length === 0 || b.length === 0) return out;
  if (a.length * b.length > 4_000_000) return out; // too large to align exactly: the middle takes the style next to it
  // Longest common subsequence of the middle parts.
  const cols = b.length + 1;
  const table = new Uint16Array((a.length + 1) * cols);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i * cols + j] = a[i] === b[j] ? (table[(i + 1) * cols + j + 1] as number) + 1 : Math.max(table[(i + 1) * cols + j] as number, table[i * cols + j + 1] as number);
    }
  }
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out[head + j] = head + i;
      i++;
      j++;
    } else if ((table[(i + 1) * cols + j] as number) >= (table[i * cols + j + 1] as number)) i++;
    else j++;
  }
  return out;
}

/** A change of formatting for the characters [from, to) of a paragraph's text (the text itself stays as it is). */
export interface FormatChange {
  from: number;
  to: number;
  color?: { r: number; g: number; b: number };
  bold?: boolean;
  italic?: boolean;
  /** The size (the font size operand, in points) for the whole paragraph. Partial sizes would leave a paragraph that mixes sizes, which cannot be edited afterwards. */
  size?: number;
  /** Another typeface family: one of the three standard families (not embedded; the characters must exist in it). */
  family?: 'helvetica' | 'times' | 'courier';
  /** A typeface from font files, put into the document. */
  fontFiles?: FontFiles;
  /** For bold and italic: font files of the text's own typeface, used when the document has no such version of it. */
  variantFiles?: FontFiles;
  /** A multiple of the paragraph's present line spacing (0.5 to 4), for the whole paragraph. */
  lineSpacing?: number;
  /** The space added after every character (the text state's Tc), in points of text space (-5 to 50), for the whole paragraph. */
  charSpacing?: number;
  /** Draws or removes a line under the characters. */
  underline?: boolean;
  /** How the paragraph lines up, for the whole paragraph. */
  align?: Align;
  /** The width the paragraph is wrapped to, in the page's own units, measured from its left edge. */
  width?: number;
}

export interface MixedRequest {
  text: string;
  mergeAt?: number;
  format?: FormatChange;
}

/** The typeface family of a font name, without its weight or slant: "ABCDEF+Arial-BoldMT" and "Arial" are both "arial". */
const familyOf = (baseFont: string): string =>
  baseFont
    .replace(/^[A-Z]{6}\+/, '')
    .replace(/(BoldItalic|BoldOblique|Bold|Italic|Oblique|Regular|Roman|Semibold|Demi|Black|Heavy|MT|PS)/gi, '')
    .replace(/[-,_ ]/g, '')
    .toLowerCase();
const isBoldFont = (f: TextFont): boolean => /bold|black|heavy|demi/i.test(f.baseFont) || (f.flags & 262144) !== 0;
const isItalicFont = (f: TextFont): boolean => /italic|oblique/i.test(f.baseFont) || (f.flags & 64) !== 0;
const STANDARD: Array<{ test: RegExp; names: [string, string, string, string] }> = [
  { test: /^(helvetica|arial)/, names: ['Helvetica', 'Helvetica-Bold', 'Helvetica-Oblique', 'Helvetica-BoldOblique'] },
  { test: /^times/, names: ['Times-Roman', 'Times-Bold', 'Times-Italic', 'Times-BoldItalic'] },
  { test: /^courier/, names: ['Courier', 'Courier-Bold', 'Courier-Oblique', 'Courier-BoldOblique'] },
];

/**
 * The typeface with the weight and slant asked for, in the same family as `base`: one the page already has, or (for the
 * standard fonts that are not embedded) the standard font itself, added to the page. Refuses when there is none.
 */
function variantFont(doc: PDFDocument, leaf: PDFDict, base: TextFont, baseResource: string, bold: boolean, italic: boolean): { font: TextFont; resource: string } {
  if (isBoldFont(base) === bold && isItalicFont(base) === italic) return { font: base, resource: baseResource };
  const ctx = doc.context;
  const family = familyOf(base.baseFont);
  const resources = ctx.lookup(leaf.get(PDFName.of('Resources')));
  const fonts = resources instanceof PDFDict ? ctx.lookup(resources.get(PDFName.of('Font'))) : undefined;
  if (fonts instanceof PDFDict) {
    for (const [name, entry] of fonts.entries()) {
      const resource = name.decodeText();
      let font: TextFont;
      try {
        font = loadFont(ctx, entry);
      } catch {
        continue;
      }
      if (font.ref !== null && font.readOnlyReason === null && familyOf(font.baseFont) === family && isBoldFont(font) === bold && isItalicFont(font) === italic) return { font, resource };
    }
  }
  const wanted = (bold ? 1 : 0) + (italic ? 2 : 0);
  const standard = base.standardUnembedded ? STANDARD.find((e) => e.test.test(family)) : undefined;
  if (standard && resources instanceof PDFDict) {
    const baseName = standard.names[wanted] as string;
    const dict = ctx.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: baseName, ...(/^(Symbol|ZapfDingbats)$/.test(baseName) ? {} : { Encoding: 'WinAnsiEncoding' }) });
    const ref: PDFRef = ctx.register(dict);
    let target = ctx.lookup(resources.get(PDFName.of('Font')));
    if (!(target instanceof PDFDict)) {
      target = ctx.obj({});
      resources.set(PDFName.of('Font'), target);
    }
    let n = 1;
    while ((target as PDFDict).has(PDFName.of(`PWT${n}`))) n++;
    (target as PDFDict).set(PDFName.of(`PWT${n}`), ref);
    return { font: loadFont(ctx, ref), resource: `PWT${n}` };
  }
  throw refuse(`the document has no ${bold ? 'bold ' : ''}${italic ? 'italic ' : ''}${bold || italic ? 'version' : 'regular version'} of the font “${base.baseFont}” to use (a font that is only partly included in the file cannot be styled)`);
}

/** `variantFont`, and the font files of the same typeface when the document has no such version with the letters of `text`. */
function variantOrFile(doc: PDFDocument, leaf: PDFDict, base: Style, bold: boolean, italic: boolean, files: FontFiles | undefined, text: string): { font: TextFont; resource: string } {
  if (!files) return variantFont(doc, leaf, base.font, base.resource, bold, italic);
  try {
    const own = variantFont(doc, leaf, base.font, base.resource, bold, italic);
    if (!('missing' in own.font.encode(text, new Set()))) return own;
  } catch (e) {
    if (!(e instanceof PaperwrightError)) throw e;
  }
  return fileFont(doc, leaf, files, bold, italic, true, text);
}

/** A typeface from font files, in the weight and slant asked for, with the letters of `text`: put in earlier, or now. */
function fileFont(doc: PDFDocument, leaf: PDFDict, files: FontFiles, bold: boolean, italic: boolean, mustMatch: boolean, text: string): { font: TextFont; resource: string } {
  const ctx = doc.context;
  const exact = bold && italic ? files.boldItalic : bold ? files.bold : italic ? files.italic : files.regular;
  if (!exact && mustMatch) throw refuse(`this typeface has no ${bold ? 'bold ' : ''}${italic ? 'italic ' : ''}version on this computer`);
  const file = exact ?? files.regular ?? files.bold ?? files.italic ?? files.boldItalic;
  if (!(file instanceof Uint8Array)) throw refuse('no font file was given');
  const { info } = readFontFile(file);
  const covers = (f: TextFont): boolean => !('missing' in f.encode(text, new Set()));
  const known = embeddedBefore(doc, info.postScript).find((ref) => covers(loadFont(ctx, ref)));
  const ref = known ?? embedFontFile(doc, file, text).ref;
  const fonts = subDict(ctx, pageResources(ctx, leaf), 'Font');
  for (const [name, value] of fonts.entries()) if (value === ref) return { font: loadFont(ctx, ref), resource: name.decodeText() };
  const name = uniqueName(fonts, 'PWT');
  fonts.set(name, ref);
  return { font: loadFont(ctx, ref), resource: name.decodeText() };
}

/** One of the three standard families, in the weight and slant asked for: a font the page already has or the standard font added to the page. */
function familyFont(doc: PDFDocument, leaf: PDFDict, family: 'helvetica' | 'times' | 'courier', bold: boolean, italic: boolean): { font: TextFont; resource: string } {
  const ctx = doc.context;
  const entry = STANDARD.find((e) => e.test.test(family));
  if (!entry) throw refuse('that typeface is not available');
  const baseName = entry.names[(bold ? 1 : 0) + (italic ? 2 : 0)] as string;
  const resources = ctx.lookup(leaf.get(PDFName.of('Resources')));
  if (!(resources instanceof PDFDict)) throw refuse('the page has no font resources to add the typeface to');
  let fonts = ctx.lookup(resources.get(PDFName.of('Font')));
  if (!(fonts instanceof PDFDict)) {
    fonts = ctx.obj({});
    resources.set(PDFName.of('Font'), fonts);
  }
  // A standard font of that name that the page already has (not an embedded one that merely has the name).
  for (const [name, value] of (fonts as PDFDict).entries()) {
    try {
      const f = loadFont(ctx, value);
      if (f.standardUnembedded && f.baseFont === baseName) return { font: f, resource: name.decodeText() };
    } catch {
      // not a usable font: ignore
    }
  }
  const dict = ctx.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: baseName, Encoding: 'WinAnsiEncoding' });
  const ref: PDFRef = ctx.register(dict);
  let n = 1;
  while ((fonts as PDFDict).has(PDFName.of(`PWT${n}`))) n++;
  (fonts as PDFDict).set(PDFName.of(`PWT${n}`), ref);
  return { font: loadFont(ctx, ref), resource: `PWT${n}` };
}

export function editMixedBlock(doc: PDFDocument, leaf: PDFDict, request: MixedRequest, session: TextEditSession, block: TextRun[][]): { warnings: EditWarning[] } {
  const ctx = doc.context;
  const page = session.page;
  const streams = session.streams;
  if (!request.format && (request.mergeAt !== undefined || /\n/.test(request.text))) throw refuse('this paragraph mixes fonts or colours or has underlined words, and splitting or joining such a paragraph is not supported yet');
  const runs = block.flat();

  // Underlines drawn under this paragraph earlier: they are taken away and drawn again under the text as it ends up.
  const allMarks = readUnderlines(ctx, streams);
  const underlined = new Map<TextRun, boolean>(runs.map((r) => [r, marksUnder(r, allMarks).length > 0]));
  const oldMarks = [...new Set(runs.flatMap((r) => marksUnder(r, allMarks)))];

  // Styles: one per distinct typeface, colour and underlining.
  const styles: Style[] = [];
  const idOf = new Map<string, number>();
  for (const r of runs) {
    const key = `${styleKey(r)}|${underlined.get(r) === true}`;
    if (idOf.has(key)) continue;
    idOf.set(key, styles.length);
    const colour = r.style.split('|')[2] ?? '';
    styles.push({ id: styles.length, font: r.font, resource: r.fontResource, size: r.fontSize, fill: fillOperator(r), colour, key: styleKeyOf(r.font, r.fontResource, colour, r.fontSize), underline: underlined.get(r) === true });
  }
  const styleOf = (r: TextRun): number => idOf.get(`${styleKey(r)}|${underlined.get(r) === true}`) as number;
  const mainKey = dominantKey(runs) as string;
  const reference = runs.find((r) => styleKey(r) === mainKey) as TextRun;
  const scale = Math.abs(reference.matrix[0]);
  const unit = reference.fontSize * scale;
  const { tc, tw, tz } = reference.spacing;
  const tcUsed = request.format?.charSpacing ?? tc;

  // The paragraph as styled characters, in the same form paragraphText gives the editor.
  const lineChars: Char[][] = block.map((line) => {
    const spaces = virtualSpaces(line);
    const out: Char[] = [];
    let previous = -1;
    line.forEach((r, i) => {
      const st = styleOf(r);
      if (spaces[i] && previous >= 0) out.push({ ch: ' ', style: previous });
      for (const ch of Array.from(r.text)) out.push({ ch, style: st });
      if (r.text.length > 0) previous = st;
    });
    return out;
  });
  const trimmed = lineChars.map((chars) => {
    let a = 0;
    let b = chars.length;
    while (b > a && /\s/.test((chars[b - 1] as Char).ch)) b--;
    return chars.slice(a, b);
  });
  const oldChars: Char[] = [];
  trimmed.forEach((chars, i) => {
    let line = chars;
    if (i > 0) {
      let a = 0;
      while (a < line.length && /\s/.test((line[a] as Char).ch)) a++;
      line = line.slice(a);
      const out = oldChars.map((c) => c.ch).join('');
      const joinDirect = /[a-z]-$/.test(out) && /^[a-z]/.test(line.map((c) => c.ch).join(''));
      if (!joinDirect) oldChars.push({ ch: ' ', style: (oldChars[oldChars.length - 1] as Char | undefined)?.style ?? 0 });
    }
    oldChars.push(...line);
  });
  const oldText = oldChars.map((c) => c.ch).join('');
  const oldLines = block.map((line) => paragraphText([lineStr(line)]));
  function lineStr(line: TextRun[]): string {
    const spaces = virtualSpaces(line);
    return line.map((r, i) => (spaces[i] ? ' ' : '') + r.text).join('');
  }
  if (paragraphText(block.map(lineStr)) !== oldText) throw refuse('the paragraph could not be read character by character, so it cannot be changed safely');

  const newText = request.format ? oldText : request.text.replace(/\s+$/, '');
  if (newText === oldText && !request.format) throw refuse('the text is unchanged');
  if (newText.trim().length === 0) throw refuse('the paragraph would be left empty; delete it with the object tools or leave some text');

  // New characters keep the style of the character they came from; inserted ones take the style of what they replace or precede.
  const source = matchChars(oldText, newText);
  const newStyle: number[] = new Array<number>(newText.length).fill(-1);
  newText.split('').forEach((_, j) => {
    const from = source[j] as number;
    if (from >= 0) newStyle[j] = (oldChars[from] as Char).style;
  });
  for (let j = 0; j < newText.length; j++) {
    if (newStyle[j] !== -1) continue;
    let k = j;
    while (k < newText.length && newStyle[k] === -1) k++;
    // The run [j, k) is new. Typed over old text: the style of the first old character it replaced; else the one before it, else after.
    const before = j > 0 ? (newStyle[j - 1] as number) : -1;
    const afterIdx = k < newText.length ? (source[k] as number) : -1;
    const prevIdx = j > 0 ? (source[j - 1] as number) : -1;
    let chosen = before;
    if (prevIdx >= 0 && afterIdx > prevIdx + 1) chosen = (oldChars[prevIdx + 1] as Char).style; // replaced old characters sit between the neighbours
    else if (chosen === -1 && afterIdx >= 0) chosen = (oldChars[afterIdx] as Char).style;
    if (chosen === -1) chosen = styleOf(reference);
    for (let m = j; m < k; m++) newStyle[m] = chosen;
    j = k - 1;
  }

  // A change of formatting: the characters in the range get a new colour and/or the bold or italic version of their typeface.
  const change = request.format;
  if (change) {
    if (!(change.from >= 0 && change.to > change.from && change.to <= newText.length)) throw refuse('nothing is selected to format');
    if (change.color === undefined && change.bold === undefined && change.italic === undefined && change.size === undefined && change.family === undefined && change.fontFiles === undefined && change.lineSpacing === undefined && change.charSpacing === undefined && change.underline === undefined && change.align === undefined && change.width === undefined) throw refuse('no formatting was asked for');
    if (change.size !== undefined && (!Number.isFinite(change.size) || change.size < 1 || change.size > 400)) throw refuse('the size must be between 1 and 400 points');
    if (change.lineSpacing !== undefined && !(Number.isFinite(change.lineSpacing) && change.lineSpacing >= 0.5 && change.lineSpacing <= 4)) throw refuse('the line spacing must be between 0.5 and 4 times the present spacing');
    if (change.charSpacing !== undefined && !(Number.isFinite(change.charSpacing) && change.charSpacing >= -5 && change.charSpacing <= 50)) throw refuse('the character spacing must be between -5 and 50 points');
    if (change.size !== undefined || change.lineSpacing !== undefined || change.charSpacing !== undefined) {
      for (let j = 0; j < newText.length; j++) if (newText[j] !== ' ' && !(j >= change.from && j < change.to)) throw refuse('size, line spacing and character spacing apply to the whole paragraph (a paragraph that mixes them cannot be edited afterwards); select nothing to change all of it');
    }
    if (change.align !== undefined && !['left', 'center', 'right', 'justify'].includes(change.align)) throw refuse('that alignment is not known');
    if (change.width !== undefined && !(Number.isFinite(change.width) && change.width > 0 && change.width <= 14400)) throw refuse('the width must be between 0 and 14400 points');
    const channel = (v: number): number => Math.round(Math.min(1, Math.max(0, v)) * 1e4) / 1e4;
    const letters = [...new Set(newText.slice(change.from, change.to))].join('');
    const derived = new Map<string, number>();
    /** `bare` changes only the underline (a space keeps its own font, which may be the only one that has a space). */
    const derive = (id: number, bare: boolean): number => {
      const base = styles[id] as Style;
      const cacheKey = `${id}|${bare}`;
      const known = derived.get(cacheKey);
      if (known !== undefined) return known;
      let font = base.font;
      let resource = base.resource;
      const wantBold = change.bold ?? isBoldFont(base.font);
      const wantItalic = change.italic ?? isItalicFont(base.font);
      if (bare) void 0;
      else if (change.fontFiles !== undefined) ({ font, resource } = fileFont(doc, leaf, change.fontFiles, wantBold, wantItalic, change.bold === true || change.italic === true, letters));
      else if (change.family !== undefined) ({ font, resource } = familyFont(doc, leaf, change.family, wantBold, wantItalic));
      else if (change.bold !== undefined || change.italic !== undefined) ({ font, resource } = variantOrFile(doc, leaf, base, wantBold, wantItalic, change.variantFiles, letters));
      const fillWords = change.color && !(bare && change.underline === undefined) ? ['rg', fmt(channel(change.color.r)), fmt(channel(change.color.g)), fmt(channel(change.color.b))] : null;
      const fill = fillWords ? `${fillWords.slice(1).join(' ')} rg` : base.fill;
      const colour = fillWords ? fillWords.join(' ') : base.colour;
      const size = change.size ?? base.size;
      const next: Style = { id: styles.length, font, resource, size, fill, colour, key: styleKeyOf(font, resource, colour, size), underline: change.underline ?? base.underline };
      const same = styles.find((x) => x.key === next.key && x.resource === next.resource && x.fill === next.fill && x.underline === next.underline);
      if (same) {
        derived.set(cacheKey, same.id);
        return same.id;
      }
      styles.push(next);
      derived.set(cacheKey, next.id);
      return next.id;
    };
    for (let j = change.from; j < change.to; j++) {
      const space = newText[j] === ' ' && change.size === undefined && change.fontFiles === undefined;
      if (space && change.underline === undefined) continue;
      newStyle[j] = derive(newStyle[j] as number, space);
    }
  }

  // Characters: codes and widths in their own fonts.
  const usedOf = new Map<TextFont, ReadonlySet<number>>();
  const used = (font: TextFont): ReadonlySet<number> => {
    let set = usedOf.get(font);
    if (!set) usedOf.set(font, (set = session.used(font)));
    return set;
  };
  const codeCache = new Map<string, number>();
  const codeOf = (ch: string, st: Style): number => {
    const key = `${st.id}|${ch}`;
    const known = codeCache.get(key);
    if (known !== undefined) return known;
    const encoded = st.font.encode(ch, used(st.font));
    if ('missing' in encoded) throw refuse(`the font “${st.font.baseFont || st.resource}” does not have the character “${ch}”${st.font.subset ? ' (this PDF keeps only the letters it uses from the font; choosing another typeface for the text first makes them available)' : ''}`);
    if (encoded.codes.length !== 1) throw refuse(`the character “${ch}” is not written as one character in this font`);
    codeCache.set(key, encoded.codes[0] as number);
    return encoded.codes[0] as number;
  };
  const widthAt = (j: number): number => {
    const st = styles[newStyle[j] as number] as Style;
    const code = codeOf(newText[j] as string, st);
    return (((st.font.width(code) / 1000) * st.size + tcUsed + (st.font.bytesPerCode === 1 && code === 32 ? tw : 0)) * (tz / 100)) * scale;
  };

  // Geometry, as for an ordinary paragraph.
  const first = block[0] as TextRun[];
  const last = block[block.length - 1] as TextRun[];
  let firstLeft = (first[0] as TextRun).matrix[4];
  let bodyLeft = block.length > 1 ? (block[1] as TextRun[])[0]!.matrix[4] : firstLeft;
  const lastBaseline = (last[0] as TextRun).matrix[5];
  const leading = block.length > 1 ? (first[0] as TextRun).matrix[5] - (block[1] as TextRun[])[0]!.matrix[5] : 1.2 * unit;
  const blockRight = Math.max(...block.map((l) => lineRight(l)));
  const { crop } = visibleBox(ctx, leaf);
  const ascent = (reference.font.ascent ?? 0.78) * unit;
  const descent = (reference.font.descent ?? -0.22) * unit;
  const inBlock = new Set(runs.map((r) => r.id));
  const others = page.runs.filter((r) => !inBlock.has(r.id) && r.text.trim().length > 0 && !r.decorative);
  let objects: Array<{ x0: number; y0: number; x1: number; y1: number }> = [];
  try {
    const pageArea = (crop.x1 - crop.x0) * (crop.y1 - crop.y0);
    objects = readPageObjects(ctx, leaf, streams)
      .objects.filter((o) => (o.kind === 'image' || o.kind === 'inline-image') && (o.box.x1 - o.box.x0) * (o.box.y1 - o.box.y0) < 0.3 * pageArea)
      .map((o) => o.box);
  } catch {
    // Pictures only keep new lines off them.
  }
  const obstacles = [...others.map((r) => r.box), ...objects];
  const overlaps = (a: { x0: number; y0: number; x1: number; y1: number }, b: { x0: number; y0: number; x1: number; y1: number }): boolean => a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;

  const oldAlign = blockAlignment(block, crop);
  const align = change?.align ?? oldAlign;
  /** The paragraph gets a new alignment or width: every line is placed again. */
  const relaid = change?.align !== undefined || change?.width !== undefined;
  const leftMost = Math.min(...block.map((l) => (l[0] as TextRun).matrix[4]));
  let centre = (leftMost + blockRight) / 2;
  let right = blockRight;
  let edge = bodyLeft;
  if (relaid) {
    // The column the paragraph is set in: its own box or, for a single line that gets an alignment, the text column of the page.
    let left = Math.min(leftMost, bodyLeft);
    if (block.length === 1 && change?.width === undefined) {
      const margin = Math.min(72, 0.1 * (crop.x1 - crop.x0));
      left = Math.min(left, ...others.map((r) => r.box.x0).filter((x) => x >= crop.x0 + 0.5 * margin), Math.max(crop.x0 + margin, 0));
      right = Math.max(blockRight, ...others.map((r) => r.box.x1).filter((x) => x <= crop.x1 - 0.5 * margin), crop.x1 - margin);
    }
    if (change?.width !== undefined) right = left + change.width;
    // An indented first line stays indented while the text stays on its left edge.
    const indent = (oldAlign === 'left' || oldAlign === 'justify') && block.length > 1 ? firstLeft - bodyLeft : 0;
    bodyLeft = left;
    firstLeft = left + (align === 'left' || align === 'justify' ? Math.max(0, indent) : 0);
    edge = left;
    centre = (left + right) / 2;
    if (right - left < unit) throw refuse('the paragraph would be narrower than one letter');
    if (left < crop.x0 - 0.5 || right > crop.x1 + 0.5) throw refuse('the paragraph would run off the page');
  } else if (align === 'center') {
    const half = block.length === 1 ? Math.max((blockRight - leftMost) / 2, Math.min(centre - crop.x0 - 36, crop.x1 - 36 - centre)) : (blockRight - leftMost) / 2;
    right = centre + half;
    edge = centre - half;
  } else if (align === 'right') {
    edge = leftMost;
  } else if (block.length === 1) {
    const band = { x0: blockRight, x1: crop.x1, y0: lastBaseline + descent, y1: lastBaseline + ascent };
    const hits = obstacles.filter((o) => overlaps(o, band)).map((o) => o.x0 - 0.5 * unit);
    right = Math.max(blockRight, Math.min(crop.x1 - 36, ...(hits.length > 0 ? hits : [Infinity])));
  }
  const centred = align === 'center' || align === 'right';

  // Wrap: words are runs of non-space characters; a space takes the width of its own character.
  // Lines the page already has were set with the producer's own measures (kerning, rounding), so a line that fills the width may be a
  // fraction of a point wider here than there: a small slack keeps such lines as they are.
  const slack = 0.05 * unit;
  const lineRanges: Array<[number, number]> = [];
  {
    let start = -1;
    let end = -1;
    let width = 0;
    const limit = (): number => (lineRanges.length === 0 ? (centred ? right - edge : right - firstLeft) : right - (centred ? edge : bodyLeft));
    const push = (): void => {
      if (start >= 0) lineRanges.push([start, end]);
      start = -1;
      end = -1;
      width = 0;
    };
    for (const m of newText.matchAll(/[^ ]+/g)) {
      const s = m.index ?? 0;
      const e = s + m[0].length;
      let w = 0;
      for (let j = s; j < e; j++) w += widthAt(j);
      const gap = start >= 0 ? (() => { let g = 0; for (let j = end; j < s; j++) g += widthAt(j); return g; })() : 0;
      if (start >= 0 && width + gap + w > limit() + slack) push();
      if (start < 0 && w > limit() + slack) {
        // A word wider than the line is broken between characters.
        for (let j = s; j < e; j++) {
          const cw = widthAt(j);
          if (start >= 0 && width + cw > limit() + slack) push();
          if (start < 0) start = j;
          end = j + 1;
          width += cw;
        }
        continue;
      }
      if (start < 0) {
        start = s;
        end = e;
        width = w;
      } else {
        width += gap + w;
        end = e;
      }
    }
    push();
  }
  if (lineRanges.length > MAX_NEW_LINES) throw refuse('the new text needs too many lines');
  const newLines = lineRanges.map(([s, e]) => newText.slice(s, e));
  const lineWidth = ([s, e]: [number, number]): number => {
    let w = 0;
    for (let j = s; j < e; j++) w += widthAt(j);
    return w;
  };

  const extra = Math.max(0, newLines.length - block.length);
  // A new size scales the line spacing with it, from the first line down, so the lines keep their relation to each other (and the
  // paragraph is still recognised as one). The first line stays where it is.
  const sizeRatio = (change?.size !== undefined ? change.size / reference.fontSize : 1) * (change?.lineSpacing ?? 1);
  const firstBaseline = ((block[0] as TextRun[])[0] as TextRun).matrix[5];
  const grid = (i: number): number => (sizeRatio !== 1 ? firstBaseline - i * leading * sizeRatio : i < block.length ? ((block[i] as TextRun[])[0] as TextRun).matrix[5] : lastBaseline - (i - block.length + 1) * leading);
  const clearLine = (i: number): boolean => {
    const base = grid(i);
    const box = { x0: centred ? edge : bodyLeft, x1: right, y0: base + descent * Math.max(1, sizeRatio), y1: base + ascent * Math.max(1, sizeRatio) };
    return !obstacles.some((o) => overlaps(o, box)) && box.y0 >= crop.y0;
  };
  for (let i = change?.width !== undefined ? 0 : sizeRatio !== 1 ? 1 : block.length; i < newLines.length; i++) {
    if (!clearLine(i)) throw refuse(change?.width !== undefined ? 'at that width the lines would run into other content or off the page, and nothing else is moved' : sizeRatio !== 1 ? 'with the new size the lines would run into other content or off the page, and nothing else is moved' : `the new text needs ${extra} more line${extra === 1 ? '' : 's'} but the space below the paragraph is used by other content or the page edge, and nothing else is moved`);
  }
  const lastRun = runs[runs.length - 1] as TextRun;
  const inverse = invert(lastRun.ctm);
  const refMatrix = (first[0] as TextRun).matrix;

  /** Lines before the first one that differs (in text or in the style of any character) are not touched. */
  const oldStyled = trimmed.map((chars) => chars.map((c) => `${c.style}${c.ch}`).join(''));
  const newStyled = lineRanges.map(([s, e]) => {
    let out = '';
    for (let j = s; j < e; j++) out += `${newStyle[j]}${newText[j]}`;
    return out;
  });
  let firstChanged = 0;
  while (!relaid && sizeRatio === 1 && tcUsed === tc && firstChanged < block.length && firstChanged < newLines.length && oldStyled[firstChanged] === newStyled[firstChanged]) firstChanged++;

  let operations = 0;
  const bars: UnderlineBar[] = [];
  const placed = (i: number): string => {
    if (!inverse) throw refuse('the position of the text on the page cannot be worked out');
    const range = lineRanges[i] as [number, number];
    const w = lineWidth(range);
    const x = align === 'center' ? centre - w / 2 : align === 'right' ? right - w : i === 0 ? firstLeft : bodyLeft;
    const tm = multiply([refMatrix[0], refMatrix[1], refMatrix[2], refMatrix[3], x, grid(i)], inverse);
    // A justified line (every one but the last) is spread over the full width by widening its spaces.
    const spaces: number[] = [];
    for (let j = range[0]; j < range[1]; j++) if (newText[j] === ' ') spaces.push(j);
    let spread = 0;
    if (align === 'justify' && i < newLines.length - 1 && spaces.length > 0) {
      const more = right - (i === 0 ? firstLeft : bodyLeft) - w;
      if (more > 0.01) spread = more / spaces.length;
    }
    const pieces: Array<{ style: number; from: number; to: number }> = [];
    for (let j = range[0]; j < range[1]; j++) {
      const p = pieces[pieces.length - 1];
      if (p && p.style === newStyle[j]) p.to = j + 1;
      else pieces.push({ style: newStyle[j] as number, from: j, to: j + 1 });
    }
    let fill = '';
    let penX = x;
    const parts = pieces.map((p) => {
      const st = styles[p.style] as Style;
      let pieceWidth = 0;
      for (let j = p.from; j < p.to; j++) pieceWidth += widthAt(j) + (newText[j] === ' ' ? spread : 0);
      if (st.underline) addBar({ x: penX, baseline: grid(i), width: pieceWidth, em: st.size * scale, fill: st.fill });
      penX += pieceWidth;
      let head = `${nameOf(st.resource)} ${fmt(st.size)} Tf`;
      if (st.fill !== fill) {
        head += ` ${st.fill}`;
        fill = st.fill;
      }
      const adjust = spread > 0 ? -(spread / (scale * st.size * (tz / 100))) * 1000 : 0;
      const codes: number[] = [];
      const array: string[] = [];
      for (let j = p.from; j < p.to; j++) {
        codes.push(codeOf(newText[j] as string, st));
        if (adjust !== 0 && newText[j] === ' ') {
          array.push(hexString(bytesOf(codes.splice(0), st.font.bytesPerCode)), fmt(adjust));
        }
      }
      operations++;
      if (array.length > 0) {
        if (codes.length > 0) array.push(hexString(bytesOf(codes, st.font.bytesPerCode)));
        return `${head} [${array.join(' ')}] TJ`;
      }
      return `${head} ${hexString(bytesOf(codes, st.font.bytesPerCode))} Tj`;
    });
    return `\n${tm.map(fmt).join(' ')} Tm${tcUsed !== tc ? ` ${fmt(tcUsed)} Tc` : ''} ${parts.join(' ')}`;
  };

  /** Bars that touch in one colour and size become one. */
  function addBar(bar: UnderlineBar): void {
    const previous = bars[bars.length - 1];
    if (previous && previous.fill === bar.fill && previous.em === bar.em && previous.baseline === bar.baseline && Math.abs(previous.x + previous.width - bar.x) < 0.01) previous.width += bar.width;
    else bars.push({ ...bar });
  }

  // Old lines from the first changed one are emptied; every line from there on is written again below the paragraph's last run.
  const planned: Array<{ run: TextRun; text: string }> = [];
  const edits: ByteEdit[] = [];
  let insert = '';
  block.forEach((line, i) => {
    if (i < firstChanged) return;
    line.forEach((run) => {
      if (run.text === '') return;
      const p = session.plan(run, '');
      planned.push(p.planned);
      edits.push(p.edit);
    });
  });
  for (let i = firstChanged; i < newLines.length; i++) insert += placed(i);
  if (insert !== '') {
    const op = session.ops(lastRun.streamIndex)[lastRun.opIndex];
    if (!op) throw refuse('the page changed while it was being edited');
    // The text state and the fill colour are put back as they were after the paragraph.
    insert += `\n${lastRun.tlmAfter.map(fmt).join(' ')} Tm ${nameOf(lastRun.fontResource)} ${fmt(lastRun.fontSize)} Tf ${fillOperator(lastRun)}${tcUsed !== tc ? ` ${fmt(tc)} Tc` : ''}`;
    edits.push({ streamIndex: lastRun.streamIndex, s: op.e, e: op.e, text: insert });
  }
  // Underlines: the old ones under the rewritten lines go, the new ones are drawn just after the text object.
  const rewritten = new Set(block.slice(firstChanged).flat());
  for (const m of oldMarks) if ([...rewritten].some((r) => marksUnder(r, [m]).length > 0)) edits.push({ streamIndex: m.streamIndex, s: m.s, e: m.e, text: '' });
  if (bars.length > 0) {
    const at = afterTextObject(session.ops(lastRun.streamIndex), lastRun.opIndex);
    const drawn = at < 0 ? null : underlineContent(bars, lastRun.ctm);
    if (drawn === null) throw refuse('the place for the underline in the page cannot be worked out');
    edits.push({ streamIndex: lastRun.streamIndex, s: at, e: at, text: drawn });
  }

  const after = session.commit(planned, edits, operations);
  const firstIndex = after.runs.findIndex((r) => r.streamIndex === (runs[0] as TextRun).streamIndex && r.opIndex === (runs[0] as TextRun).opIndex);
  const lastIndex = after.runs.findIndex((r) => r.streamIndex === lastRun.streamIndex && r.opIndex === lastRun.opIndex);
  if (firstIndex < 0 || lastIndex < firstIndex) throw refuse('the result did not read back as expected, so it was not applied');
  const readBack = after.runs.slice(firstIndex, lastIndex + 1 + operations).filter((r) => r.text.length > 0);
  const squash = (t: string): string => t.replace(/\s+/g, '');
  if (squash(readBack.map((r) => r.text).join('')) !== squash(newLines.join(''))) throw refuse('the result did not read back as the new text, so it was not applied');
  // Every character must also read back in the typeface and colour it was given.
  const styledBack = readBack.flatMap((r) => Array.from(r.text).filter((c) => c.trim() !== '').map(() => styleOfKey(r)));
  const wantedStyles: string[] = [];
  for (let j = 0; j < newText.length; j++) if (newText[j] !== ' ') wantedStyles.push(keyOfStyle(newStyle[j] as number));
  if (styledBack.length !== wantedStyles.length || styledBack.some((k, n) => k !== wantedStyles[n])) throw refuse('the result did not read back in the same fonts and colours, so it was not applied');
  function styleOfKey(r: TextRun): string {
    return styleKeyOf(r.font, r.fontResource, r.style.split('|')[2] ?? '', r.fontSize);
  }
  function keyOfStyle(id: number): string {
    return (styles[id] as Style).key;
  }
  void oldLines;
  void groupLines;

  const warnings: EditWarning[] = [];
  if (extra > 0) warnings.push({ code: 'text-grew', message: `The paragraph now takes ${extra} more line${extra === 1 ? '' : 's'}. Nothing below it was moved.` });
  if (newLines.length < block.length) warnings.push({ code: 'text-shrank', message: `The paragraph now takes ${block.length - newLines.length} fewer line${block.length - newLines.length === 1 ? '' : 's'}; the space it left was not filled.` });
  return { warnings };
}
