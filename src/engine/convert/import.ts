/**
 * Other formats to PDF without any outside program: pictures (PNG and JPEG are embedded as they are, never recompressed; the camera's
 * turn flag is honoured by turning the page) and plain text (set in a standard typeface, wrapped, paginated; letters outside the
 * Western European set cannot be drawn in a standard typeface and are counted and reported rather than silently dropped).
 */

import { PDFDocument, StandardFonts, concatTransformationMatrix, degrees, drawObject, popGraphicsState, pushGraphicsState, type PDFRef } from 'pdf-lib';
import { PaperwrightError } from '../../shared/errors';
import { deflate } from '../image/deflate';
import type { RawPicture } from '../image/tiff';

export type ImageInput = { name: string; kind: 'png' | 'jpeg'; data: Uint8Array } | { name: string; kind: 'raw'; picture: RawPicture };
export type PageSize = 'fit' | 'a4' | 'letter';
export const PAGE_SIZES: Record<Exclude<PageSize, 'fit'>, [number, number]> = { a4: [595.276, 841.89], letter: [612, 792] };

/** The EXIF orientation of a JPEG (1 when there is none or it cannot be read). */
export function jpegOrientation(data: Uint8Array): number {
  if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) return 1;
  let i = 2;
  while (i + 4 < data.length) {
    if (data[i] !== 0xff) return 1;
    const marker = data[i + 1] as number;
    if (marker === 0xda || marker === 0xd9) return 1;
    const len = ((data[i + 2] as number) << 8) | (data[i + 3] as number);
    if (marker === 0xe1 && data[i + 4] === 0x45 && data[i + 5] === 0x78 && data[i + 6] === 0x69 && data[i + 7] === 0x66) {
      const t = i + 10; // start of the TIFF header
      const little = data[t] === 0x49;
      const u16 = (o: number): number => (little ? (data[t + o] as number) | ((data[t + o + 1] as number) << 8) : ((data[t + o] as number) << 8) | (data[t + o + 1] as number));
      const u32 = (o: number): number => (little ? (u16(o) | (u16(o + 2) << 16)) >>> 0 : ((u16(o) << 16) | u16(o + 2)) >>> 0);
      const dir = u32(4);
      if (t + dir + 2 > data.length) return 1;
      const n = u16(dir);
      for (let k = 0; k < n && t + dir + 2 + k * 12 + 12 <= data.length; k++) {
        const e = dir + 2 + k * 12;
        if (u16(e) === 0x0112) {
          const v = u16(e + 8);
          return v >= 1 && v <= 8 ? v : 1;
        }
      }
      return 1;
    }
    i += 2 + len;
  }
  return 1;
}

/** Bare pixels as a picture of the file, compressed without loss. */
async function embedRaw(doc: PDFDocument, p: RawPicture): Promise<PDFRef> {
  const rowBytes = p.bits === 1 ? (p.width + 7) >> 3 : p.width * p.components;
  let data = p.data;
  if (p.bits === 8) {
    // differences between neighbours compress far better than the colours themselves
    data = new Uint8Array(p.data.length);
    for (let y = 0; y < p.height; y++) {
      const s = y * rowBytes;
      for (let i = 0; i < rowBytes; i++) data[s + i] = (p.data[s + i] as number) - (i >= p.components ? (p.data[s + i - p.components] as number) : 0);
    }
  }
  const dict = {
    Type: 'XObject',
    Subtype: 'Image',
    Width: p.width,
    Height: p.height,
    BitsPerComponent: p.bits,
    ColorSpace: p.components === 1 ? 'DeviceGray' : p.components === 3 ? 'DeviceRGB' : 'DeviceCMYK',
    Filter: 'FlateDecode',
    ...(p.bits === 8 ? { DecodeParms: { Predictor: 2, Colors: p.components, BitsPerComponent: 8, Columns: p.width } } : {}),
  };
  return doc.context.register(doc.context.stream(await deflate(data), dict));
}

export interface ImagesToPdfOptions {
  pageSize: PageSize;
  /** Margin around the picture, points (ignored for `fit`). */
  margin: number;
  title?: string;
}

export async function imagesToPdf(images: ImageInput[], o: ImagesToPdfOptions): Promise<{ bytes: Uint8Array; warnings: string[] }> {
  if (images.length === 0) throw new PaperwrightError('edit-invalid-selection', 'There are no pictures to put in a PDF.');
  const doc = await PDFDocument.create({ updateMetadata: false });
  const warnings: string[] = [];
  if (o.title) doc.setTitle(o.title);
  for (const img of images) {
    let embedded;
    let raw: PDFRef | null = null;
    // the size in points when shown at its own size: by its resolution when the file says it, else one point a pixel
    let own: { width: number; height: number };
    if (img.kind === 'raw') {
      raw = await embedRaw(doc, img.picture);
      const { width, height, dpi } = img.picture;
      own = dpi ? { width: (width * 72) / dpi.x, height: (height * 72) / dpi.y } : { width, height };
    } else {
      try {
        embedded = img.kind === 'png' ? await doc.embedPng(img.data) : await doc.embedJpg(img.data);
      } catch (e) {
        throw new PaperwrightError('edit-invalid-selection', `${img.name} could not be read as a ${img.kind.toUpperCase()} picture${e instanceof Error ? ` (${e.message.slice(0, 80)})` : ''}.`);
      }
      own = { width: embedded.width, height: embedded.height };
    }
    const orientation = img.kind === 'jpeg' ? jpegOrientation(img.data) : img.kind === 'raw' ? img.picture.orientation : 1;
    if ([2, 4, 5, 7].includes(orientation)) warnings.push(`${img.name}: the file says the picture is mirrored; it is shown as stored.`);
    const turn = orientation === 6 || orientation === 5 ? 90 : orientation === 3 || orientation === 4 ? 180 : orientation === 8 || orientation === 7 ? 270 : 0;
    // the picture as it should look: width/height swap when turned a quarter
    const sideways = turn === 90 || turn === 270;
    const shownW = sideways ? own.height : own.width;
    const shownH = sideways ? own.width : own.height;
    let pw: number;
    let ph: number;
    let drawW: number;
    let drawH: number;
    if (o.pageSize === 'fit') {
      // never absurdly large
      const k = Math.min(1, 14400 / Math.max(shownW, shownH, 1));
      pw = Math.max(1, shownW * k);
      ph = Math.max(1, shownH * k);
      drawW = pw;
      drawH = ph;
    } else {
      const base = PAGE_SIZES[o.pageSize];
      const landscape = shownW > shownH;
      pw = landscape ? base[1] : base[0];
      ph = landscape ? base[0] : base[1];
      const m = Math.max(0, Math.min(o.margin, Math.min(pw, ph) / 3));
      const k = Math.min((pw - 2 * m) / shownW, (ph - 2 * m) / shownH);
      drawW = shownW * k;
      drawH = shownH * k;
    }
    // The page is the turned picture's size; drawing happens in the unturned frame and the page's /Rotate shows it upright.
    const page = doc.addPage(sideways ? [ph, pw] : [pw, ph]);
    const w = sideways ? drawH : drawW;
    const h = sideways ? drawW : drawH;
    const cx = (sideways ? ph : pw) / 2;
    const cy = (sideways ? pw : ph) / 2;
    if (raw) page.pushOperators(pushGraphicsState(), concatTransformationMatrix(w, 0, 0, h, cx - w / 2, cy - h / 2), drawObject(page.node.newXObject('Im', raw)), popGraphicsState());
    else if (embedded) page.drawImage(embedded, { x: cx - w / 2, y: cy - h / 2, width: w, height: h });
    if (turn !== 0) page.setRotation(degrees(turn));
  }
  return { bytes: new Uint8Array(await doc.save()), warnings };
}

export interface TextToPdfOptions {
  pageSize: Exclude<PageSize, 'fit'>;
  fontSize: number;
  monospace: boolean;
  margin: number;
  title?: string;
}

function drawable(ch: string, font: { encodeText(t: string): unknown }): boolean {
  try {
    font.encodeText(ch);
    return true;
  } catch {
    return false;
  }
}

export async function textToPdf(text: string, o: TextToPdfOptions): Promise<{ bytes: Uint8Array; warnings: string[]; replaced: number }> {
  if (!(o.fontSize >= 6 && o.fontSize <= 72)) throw new PaperwrightError('edit-invalid-selection', 'The text size must be 6 to 72 points.');
  const doc = await PDFDocument.create({ updateMetadata: false });
  if (o.title) doc.setTitle(o.title);
  const font = await doc.embedFont(o.monospace ? StandardFonts.Courier : StandardFonts.Helvetica);
  const [pw, ph] = PAGE_SIZES[o.pageSize];
  const m = Math.max(18, Math.min(o.margin, 144));
  const width = pw - 2 * m;
  const lead = o.fontSize * 1.25;
  let replaced = 0;
  const cache = new Map<string, boolean>();
  const clean = (line: string): string => {
    let out = '';
    for (const ch of line.normalize('NFC')) {
      if (ch === '\t') {
        out += '    ';
        continue;
      }
      const cp = ch.codePointAt(0) as number;
      if (cp < 0x20 || cp === 0x7f) continue;
      let ok = cache.get(ch);
      if (ok === undefined) {
        ok = drawable(ch, font);
        cache.set(ch, ok);
      }
      if (ok) out += ch;
      else {
        out += '?';
        replaced++;
      }
    }
    return out;
  };
  const wrap = (line: string): string[] => {
    if (line === '') return [''];
    const out: string[] = [];
    let cur = '';
    for (const word of line.split(/(?<= )/)) {
      const tryLine = cur + word;
      if (font.widthOfTextAtSize(tryLine.trimEnd(), o.fontSize) <= width) {
        cur = tryLine;
        continue;
      }
      if (cur !== '') (out.push(cur.trimEnd()), (cur = ''));
      let rest = word;
      while (font.widthOfTextAtSize(rest.trimEnd(), o.fontSize) > width) {
        let k = rest.length - 1;
        while (k > 1 && font.widthOfTextAtSize(rest.slice(0, k), o.fontSize) > width) k--;
        out.push(rest.slice(0, k));
        rest = rest.slice(k);
      }
      cur = rest;
    }
    if (cur !== '') out.push(cur.trimEnd());
    return out;
  };
  let page = doc.addPage([pw, ph]);
  let y = ph - m - o.fontSize;
  const newPage = (): void => {
    page = doc.addPage([pw, ph]);
    y = ph - m - o.fontSize;
  };
  for (const raw of text.replace(/\r\n?/g, '\n').split('\n')) {
    const parts = raw.split('\f');
    for (let pi = 0; pi < parts.length; pi++) {
      if (pi > 0) newPage();
      for (const visual of wrap(clean(parts[pi] as string))) {
        if (y < m) newPage();
        if (visual !== '') page.drawText(visual, { x: m, y, size: o.fontSize, font });
        y -= lead;
      }
    }
    if (doc.getPageCount() > 5000) throw new PaperwrightError('edit-invalid-selection', 'The text is too long to put in one PDF (over 5000 pages).');
  }
  const warnings = replaced > 0 ? [`${replaced} character${replaced === 1 ? '' : 's'} outside the Western European letters could not be drawn in a standard typeface and were shown as "?".`] : [];
  return { bytes: new Uint8Array(await doc.save()), warnings, replaced };
}

/** True when every character can be drawn in a standard typeface. */
export async function textIsDrawable(text: string): Promise<boolean> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const seen = new Set<string>();
  for (const ch of text.normalize('NFC')) {
    if (seen.has(ch) || ch === '\n' || ch === '\r' || ch === '\t' || ch === '\f') continue;
    seen.add(ch);
    if (!drawable(ch, font)) return false;
  }
  return true;
}
