/**
 * Headers, footers, page numbers, Bates numbers and watermarks. All of them are one thing: a line of text placed on
 * the page, in the page's displayed orientation, in a real content stream (selectable and searchable). The page's own
 * content is never rewritten: it is isolated between `q` and `Q` and the stamp is a separate stream before or after it.
 */

import { PDFArray, PDFDict, PDFDocument, PDFName, StandardFontEmbedder, StandardFonts, type PDFContext, type PDFObject, type PDFRef } from 'pdf-lib';
import { PaperwrightError } from '../../shared/errors';
import { embedFontFile, readFontFile } from './font-file';
import { N, dictOf, items } from './pdf-objects';
import { visibleBox } from './page-boxes';
import type { StampSpec } from './types';

const fail = (detail: string): PaperwrightError => new PaperwrightError('edit-invalid-selection', `This text cannot be added: ${detail}.`);

const FONTS: Record<StampSpec['font'], [StandardFonts, StandardFonts, StandardFonts, StandardFonts]> = {
  Helvetica: [StandardFonts.Helvetica, StandardFonts.HelveticaBold, StandardFonts.HelveticaOblique, StandardFonts.HelveticaBoldOblique],
  Times: [StandardFonts.TimesRoman, StandardFonts.TimesRomanBold, StandardFonts.TimesRomanItalic, StandardFonts.TimesRomanBoldItalic],
  Courier: [StandardFonts.Courier, StandardFonts.CourierBold, StandardFonts.CourierOblique, StandardFonts.CourierBoldOblique],
};

const num = (n: number): string => (Math.round(n * 10000) / 10000).toString();

export function validateStamp(spec: StampSpec): void {
  if (typeof spec.text !== 'string' || spec.text.length === 0) throw fail('the text is empty');
  if (spec.text.length > 500) throw fail('the text is longer than 500 characters');
  if (/[\u0000-\u001f\u007f]/.test(spec.text)) throw fail('the text contains a line break or control character');
  if (!(spec.size >= 1 && spec.size <= 500)) throw fail('the size must be between 1 and 500 points');
  if (!(spec.opacity > 0 && spec.opacity <= 1)) throw fail('the opacity must be above 0 and at most 100%');
  for (const c of [spec.color.r, spec.color.g, spec.color.b]) if (!(c >= 0 && c <= 1)) throw fail('the colour is not valid');
  if (!Number.isFinite(spec.rotation)) throw fail('the angle is not a number');
  if (!(spec.marginX >= 0 && spec.marginY >= 0 && spec.marginX <= 14400 && spec.marginY <= 14400)) throw fail('the margins are not valid');
  if (!Number.isInteger(spec.pageNumberStart) || spec.pageNumberStart < -99999 || spec.pageNumberStart > 999999) throw fail('the first page number is not valid');
  if (!Number.isInteger(spec.batesDigits) || spec.batesDigits < 1 || spec.batesDigits > 12) throw fail('the Bates number length must be 1 to 12 digits');
  if (!Number.isInteger(spec.batesStart) || spec.batesStart < 0 || spec.batesStart > 999999999) throw fail('the Bates start is not valid');
  if (spec.batesPages && (!Array.isArray(spec.batesPages) || spec.batesPages.some((v, i, a) => !Number.isInteger(v) || v < 0 || (i > 0 && v <= (a[i - 1] as number))))) throw fail('the Bates page list is not valid');
}

function roman(n: number): string {
  if (n < 1 || n > 3999) return String(n);
  const table: Array<[number, string]> = [[1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']];
  let out = '';
  let rest = n;
  for (const [v, s] of table) while (rest >= v) ((out += s), (rest -= v));
  return out;
}

/** The Bates number of the page at this 0-based place in the document, as written on it. */
export function batesLabel(spec: StampSpec, index: number): string {
  let n = index;
  if (spec.batesPages) {
    // numbered one after another: the place of this page among the numbered ones (binary search; the list is ascending)
    let lo = 0;
    let hi = spec.batesPages.length - 1;
    n = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const v = spec.batesPages[mid] as number;
      if (v === index) {
        n = mid;
        break;
      }
      if (v < index) lo = mid + 1;
      else hi = mid - 1;
    }
    if (n < 0) throw fail('a page that is not in the Bates page list was numbered');
  }
  return `${spec.batesPrefix}${String(spec.batesStart + n).padStart(spec.batesDigits, '0')}${spec.batesSuffix}`;
}

/** Replaces {page} {pages} {roman} {date} {bates}. `index` is the page's place in the whole document (0-based). */
export function expandTokens(spec: StampSpec, index: number, total: number): string {
  const page = spec.pageNumberStart + index;
  const bates = batesLabel(spec, index);
  return spec.text
    .replaceAll('{pages}', String(total))
    .replaceAll('{page}', String(page))
    .replaceAll('{roman}', roman(page))
    .replaceAll('{date}', spec.date)
    .replaceAll('{bates}', bates);
}

/** A direct copy of a dictionary one level deep, so that adding to it cannot change pages that share the original. */
export function privateCopy(ctx: PDFContext, dict: PDFDict | undefined): PDFDict {
  const copy = PDFDict.withContext(ctx);
  if (dict) for (const [k, v] of dict.entries()) copy.set(k, v);
  return copy;
}

export function pageResources(ctx: PDFContext, page: PDFDict): PDFDict {
  const resources = privateCopy(ctx, dictOf(ctx, page.get(N('Resources'))));
  page.set(N('Resources'), resources);
  return resources;
}

export function subDict(ctx: PDFContext, resources: PDFDict, key: string): PDFDict {
  const sub = privateCopy(ctx, dictOf(ctx, resources.get(N(key))));
  resources.set(N(key), sub);
  return sub;
}

export function uniqueName(dict: PDFDict, prefix: string): PDFName {
  for (let i = 1; ; i++) {
    const name = N(`${prefix}${i}`);
    if (!dict.has(name)) return name;
  }
}

/** Where the displayed point (dx, dy) — from the lower-left of the page as shown — lies in the page's own coordinates. */
function toUser(box: { x0: number; y0: number; x1: number; y1: number }, rotation: number, dx: number, dy: number): { x: number; y: number } {
  switch (rotation) {
    case 90:
      return { x: box.x1 - dy, y: box.y0 + dx };
    case 180:
      return { x: box.x1 - dx, y: box.y1 - dy };
    case 270:
      return { x: box.x0 + dy, y: box.y1 - dx };
    default:
      return { x: box.x0 + dx, y: box.y0 + dy };
  }
}

/** What setting a line of text needs: a standard typeface or one from a font file. */
export interface StampFont {
  ref: PDFRef;
  /** The text as an operand of `Tj`. */
  encode(text: string): string;
  width(text: string, size: number): number;
}

export interface StampContext {
  doc: PDFDocument;
  fonts: Map<string, StampFont>;
}

/** Everything a line can show, apart from the page numbers and dates written with digits and Latin letters. */
const shownText = (spec: StampSpec): string => `${spec.text}${spec.batesPrefix}${spec.batesSuffix}${spec.date}`;

function fontFromFile(sc: StampContext, file: Uint8Array, text: string): StampFont {
  // digits and Roman numerals are in every font put in, so the text with its places and marks has all the letters needed
  const cacheKey = `${readFontFile(file).info.postScript}/${text}`;
  const known = sc.fonts.get(cacheKey);
  if (known) return known;
  const made = embedFontFile(sc.doc, file, text);
  const font: StampFont = { ref: made.ref, encode: made.encode, width: (t, size) => (made.width(t) * size) / 1000 };
  sc.fonts.set(cacheKey, font);
  return font;
}

export async function loadStampFont(sc: StampContext, spec: StampSpec): Promise<StampFont> {
  if (spec.fontFiles) {
    const f = spec.fontFiles;
    const exact = spec.bold && spec.italic ? f.boldItalic : spec.bold ? f.bold : spec.italic ? f.italic : f.regular;
    if (!exact) throw fail(`this typeface has no ${spec.bold ? 'bold ' : ''}${spec.italic ? 'italic ' : ''}${spec.bold || spec.italic ? '' : 'regular '}version on this computer`);
    return fontFromFile(sc, exact, shownText(spec));
  }
  const key = `${spec.font}/${spec.bold}/${spec.italic}`;
  const cached = sc.fonts.get(key);
  if (cached && !spec.fontFallbacks?.length) return cached;
  const family = FONTS[spec.font];
  if (!family) throw fail('that font is not available');
  const name = family[(spec.bold ? 1 : 0) + (spec.italic ? 2 : 0)] as StandardFonts;
  if (spec.fontFallbacks?.length) {
    try {
      StandardFontEmbedder.for(name as unknown as Parameters<typeof StandardFontEmbedder.for>[0]).encodeText(shownText(spec));
    } catch {
      let problem: unknown;
      for (const file of spec.fontFallbacks) {
        try {
          return fontFromFile(sc, file, shownText(spec));
        } catch (e) {
          problem ??= e;
        }
      }
      throw problem;
    }
  }
  const embedded = await sc.doc.embedFont(name, { subset: false });
  const font: StampFont = { ref: embedded.ref, encode: (t) => embedded.encodeText(t).toString(), width: (t, size) => embedded.widthOfTextAtSize(t, size) };
  sc.fonts.set(key, font);
  return font;
}

export function stampPage(sc: StampContext, font: StampFont, page: PDFDict, rotation: number, spec: StampSpec, index: number, total: number): void {
  const ctx = sc.doc.context;
  const text = expandTokens(spec, index, total);
  let width: number;
  let encoded: string;
  try {
    encoded = font.encode(text);
    width = font.width(text, spec.size);
  } catch {
    throw fail('it has characters the built-in fonts cannot show (they cover Western European languages)');
  }
  const { crop } = visibleBox(ctx, page);
  const landscape = rotation === 90 || rotation === 270;
  const dw = landscape ? crop.y1 - crop.y0 : crop.x1 - crop.x0;
  const dh = landscape ? crop.x1 - crop.x0 : crop.y1 - crop.y0;

  const [vertical, horizontal] = spec.anchor === 'center' ? ['middle', 'center'] : (spec.anchor.split('-') as [string, string]);
  const cx = horizontal === 'left' ? spec.marginX + width / 2 : horizontal === 'right' ? dw - spec.marginX - width / 2 : dw / 2;
  const cy = vertical === 'top' ? dh - spec.marginY - spec.size / 2 : vertical === 'bottom' ? spec.marginY + spec.size / 2 : dh / 2;
  const centre = toUser(crop, rotation, cx, cy);
  const angle = ((spec.rotation + rotation) * Math.PI) / 180;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);

  const resources = pageResources(ctx, page);
  const fonts = subDict(ctx, resources, 'Font');
  const fontName = uniqueName(fonts, spec.editable === true ? 'PWT' : 'PWF');
  fonts.set(fontName, font.ref);
  let gs = '';
  if (spec.opacity < 1) {
    const states = subDict(ctx, resources, 'ExtGState');
    const name = uniqueName(states, 'PWG');
    states.set(name, ctx.obj({ Type: 'ExtGState', ca: spec.opacity, CA: spec.opacity }));
    gs = `/${name.decodeText()} gs\n`;
  }
  const ops =
    `q\n${gs}${num(spec.color.r)} ${num(spec.color.g)} ${num(spec.color.b)} rg\n` +
    `${num(cos)} ${num(sin)} ${num(-sin)} ${num(cos)} ${num(centre.x)} ${num(centre.y)} cm\n` +
    `BT\n/${fontName.decodeText()} ${num(spec.size)} Tf\n${num(-width / 2)} ${num(-spec.size * 0.35)} Td\n${encoded} Tj\nET\nQ\n`;
  const stamp = sc.doc.context.register(ctx.stream(new TextEncoder().encode(ops)));
  const open = ctx.register(ctx.stream(new TextEncoder().encode('q\n')));
  const close = ctx.register(ctx.stream(new TextEncoder().encode('\nQ\n')));

  const contents = page.get(N('Contents'));
  const resolved = contents === undefined ? undefined : ctx.lookup(contents);
  const existing: PDFObject[] = [];
  if (resolved instanceof PDFArray) existing.push(...items(resolved));
  else if (contents !== undefined) existing.push(contents);
  // Under: the stamp is its own q…Q block placed first, so the page's content is untouched and draws on top of it.
  const list: PDFObject[] = spec.layer === 'under' ? [stamp, ...existing] : [open, ...existing, close, stamp];
  page.set(N('Contents'), ctx.obj(list));
}
