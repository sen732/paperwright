/**
 * Page geometry edits: cropping (CropBox) and resizing (MediaBox / CropBox, optionally scaling the content). These edit
 * the page dictionary and, for scaling, wrap the page's content in a transform and move annotation geometry with it.
 * Nothing is drawn over the page.
 */

import { PDFArray, PDFDict, PDFName, PDFNumber, PDFRef, type PDFContext, type PDFObject } from 'pdf-lib';
import { PaperwrightError, makeError } from '../../shared/errors';
import { N, arrayOf, dictOf, items, numberOf, refKey } from './pdf-objects';
import type { CropMargins, EditWarning } from './types';

export interface Rect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

const MIN_SIZE = 3;
const MAX_SIZE = 14400;

function refuse(detail: string): PaperwrightError {
  return new PaperwrightError('edit-invalid-selection', `The selected pages cannot be used for this operation: ${detail}.`);
}

export function readBox(ctx: PDFContext, page: PDFDict, name: string): Rect | null {
  const array = arrayOf(ctx, page.get(N(name)));
  if (!array || array.size() !== 4) return null;
  const v = items(array).map((o) => numberOf(ctx, o));
  if (v.some((n) => n === undefined || !Number.isFinite(n))) return null;
  const [a, b, c, d] = v as number[];
  return { x0: Math.min(a as number, c as number), y0: Math.min(b as number, d as number), x1: Math.max(a as number, c as number), y1: Math.max(b as number, d as number) };
}

export function writeBox(ctx: PDFContext, page: PDFDict, name: string, r: Rect): void {
  const n = (x: number): PDFNumber => PDFNumber.of(Math.round(x * 10000) / 10000);
  page.set(N(name), ctx.obj([n(r.x0), n(r.y0), n(r.x1), n(r.y1)]));
}

const sizeOf = (r: Rect): { w: number; h: number } => ({ w: r.x1 - r.x0, h: r.y1 - r.y0 });

/** The visible region: the CropBox clipped to the MediaBox (or the MediaBox when there is none). */
export function visibleBox(ctx: PDFContext, page: PDFDict): { media: Rect; crop: Rect } {
  const media = readBox(ctx, page, 'MediaBox');
  if (!media) throw makeError('edit-refused-unsupported');
  const crop = readBox(ctx, page, 'CropBox');
  if (!crop) return { media, crop: media };
  const clipped = { x0: Math.max(crop.x0, media.x0), y0: Math.max(crop.y0, media.y0), x1: Math.min(crop.x1, media.x1), y1: Math.min(crop.y1, media.y1) };
  if (clipped.x1 - clipped.x0 < MIN_SIZE || clipped.y1 - clipped.y0 < MIN_SIZE) return { media, crop: media };
  return { media, crop: clipped };
}

function rejectUserUnit(ctx: PDFContext, page: PDFDict): void {
  const unit = numberOf(ctx, page.get(N('UserUnit')));
  if (unit !== undefined && unit !== 1) throw refuse('a page with a UserUnit other than 1 cannot be cropped or resized yet');
}

function validMargin(n: number): boolean {
  return Number.isFinite(n) && n >= 0 && n <= MAX_SIZE;
}

/**
 * Margins are given as the reader sees the page (top, right, bottom, left of the displayed page). Converts them into the
 * page's own coordinates, which differ when the page has a /Rotate.
 */
export function cropRect(base: Rect, margins: CropMargins, rotation: number): Rect {
  const { top, right, bottom, left } = margins;
  if (![top, right, bottom, left].every(validMargin)) throw refuse('margins must be numbers of zero or more');
  const r = { ...base };
  switch (((rotation % 360) + 360) % 360) {
    case 0:
      r.y1 -= top;
      r.x1 -= right;
      r.y0 += bottom;
      r.x0 += left;
      break;
    case 90:
      r.x0 += top;
      r.y1 -= right;
      r.x1 -= bottom;
      r.y0 += left;
      break;
    case 180:
      r.y0 += top;
      r.x0 += right;
      r.y1 -= bottom;
      r.x1 -= left;
      break;
    case 270:
      r.x1 -= top;
      r.y0 += right;
      r.x0 += bottom;
      r.y1 -= left;
      break;
    default:
      throw makeError('edit-refused-unsupported');
  }
  if (r.x1 - r.x0 < MIN_SIZE || r.y1 - r.y0 < MIN_SIZE) throw refuse('the margins leave less than a few points of page');
  return r;
}

/** Sets the CropBox of one page from visible-orientation margins (or removes it). Returns the box now in effect. */
export function cropPage(ctx: PDFContext, page: PDFDict, rotation: number, margins: CropMargins | null): Rect {
  rejectUserUnit(ctx, page);
  const { media, crop } = visibleBox(ctx, page);
  if (margins === null) {
    page.delete(N('CropBox'));
    return media;
  }
  const next = cropRect(crop, margins, rotation);
  writeBox(ctx, page, 'CropBox', next);
  return next;
}

export interface ResizeTarget {
  /** Visible (as displayed) size in points. */
  width: number;
  height: number;
  /** Scale the content to fit, or leave it at its size and only change the page. */
  scaleContent: boolean;
}

/**
 * Resizes one page to a visible size. Without scaling the page is a window onto the same content, centred; with
 * scaling, the content is scaled uniformly to fit and centred.
 * Returns the new box (the page's MediaBox and CropBox) and whether anything had to be approximated.
 */
export function resizePage(ctx: PDFContext, doc: { register(object: PDFObject): PDFRef }, page: PDFDict, rotation: number, target: ResizeTarget, warnings: EditWarning[]): Rect {
  rejectUserUnit(ctx, page);
  const { width, height } = target;
  if (!(width >= MIN_SIZE && height >= MIN_SIZE && width <= MAX_SIZE && height <= MAX_SIZE)) throw refuse('the page size is not valid');
  const { crop } = visibleBox(ctx, page);
  const old = sizeOf(crop);
  const sideways = rotation === 90 || rotation === 270;
  // The page's own coordinates: width and height swap for a page shown turned.
  const nw = sideways ? height : width;
  const nh = sideways ? width : height;

  if (!target.scaleContent) {
    const cx = (crop.x0 + crop.x1) / 2;
    const cy = (crop.y0 + crop.y1) / 2;
    const box = { x0: cx - nw / 2, y0: cy - nh / 2, x1: cx + nw / 2, y1: cy + nh / 2 };
    writeBox(ctx, page, 'MediaBox', box);
    page.delete(N('CropBox'));
    for (const name of ['TrimBox', 'BleedBox', 'ArtBox']) {
      const b = readBox(ctx, page, name);
      if (b && (b.x0 < box.x0 || b.y0 < box.y0 || b.x1 > box.x1 || b.y1 > box.y1)) {
        writeBox(ctx, page, name, { x0: Math.max(b.x0, box.x0), y0: Math.max(b.y0, box.y0), x1: Math.min(b.x1, box.x1), y1: Math.min(b.y1, box.y1) });
      }
    }
    return box;
  }

  const s = Math.min(nw / old.w, nh / old.h);
  const e = (nw - s * old.w) / 2 - s * crop.x0;
  const f = (nh - s * old.h) / 2 - s * crop.y0;
  wrapContent(ctx, doc, page, s, e, f);
  transformAnnotations(ctx, page, s, e, f, warnings);
  for (const name of ['TrimBox', 'BleedBox', 'ArtBox']) {
    const b = readBox(ctx, page, name);
    if (b) writeBox(ctx, page, name, { x0: b.x0 * s + e, y0: b.y0 * s + f, x1: b.x1 * s + e, y1: b.y1 * s + f });
  }
  const box = { x0: 0, y0: 0, x1: nw, y1: nh };
  writeBox(ctx, page, 'MediaBox', box);
  page.delete(N('CropBox'));
  return box;
}

const fmt = (x: number): string => String(Math.round(x * 1e6) / 1e6);

/** Puts `q <matrix> cm` before the page's content and `Q` after it, without touching the content streams themselves. */
function wrapContent(ctx: PDFContext, doc: { register(object: PDFObject): PDFRef }, page: PDFDict, s: number, e: number, f: number): void {
  const make = (text: string): PDFRef => doc.register(ctx.stream(new TextEncoder().encode(text)));
  const head = make(`q ${fmt(s)} 0 0 ${fmt(s)} ${fmt(e)} ${fmt(f)} cm\n`);
  const tail = make('\nQ\n');
  const contents = page.get(N('Contents'));
  const existing: PDFObject[] = [];
  const resolved = contents === undefined ? undefined : ctx.lookup(contents);
  if (resolved instanceof PDFArray) existing.push(...items(resolved));
  else if (contents !== undefined) existing.push(contents);
  const array = ctx.obj([head, ...existing, tail]);
  page.set(N('Contents'), array);
}

const POINT_ARRAYS = ['QuadPoints', 'Vertices', 'L', 'CL'] as const;

function mapPoints(ctx: PDFContext, array: PDFArray, s: number, e: number, f: number): PDFArray {
  const values = items(array).map((o) => numberOf(ctx, o));
  if (values.some((v) => v === undefined)) return array;
  const out: PDFNumber[] = [];
  (values as number[]).forEach((v, i) => out.push(PDFNumber.of(i % 2 === 0 ? v * s + e : v * s + f)));
  return ctx.obj(out) as PDFArray;
}

/** Moves annotation geometry with the scaled content. Appearance streams follow their /Rect on their own. */
function transformAnnotations(ctx: PDFContext, page: PDFDict, s: number, e: number, f: number, warnings: EditWarning[]): void {
  const annots = arrayOf(ctx, page.get(N('Annots')));
  if (!annots) return;
  let touched = 0;
  for (const object of items(annots)) {
    const annot = dictOf(ctx, object);
    if (!annot) continue;
    const rect = readBox(ctx, annot, 'Rect');
    if (rect) writeBox(ctx, annot, 'Rect', { x0: rect.x0 * s + e, y0: rect.y0 * s + f, x1: rect.x1 * s + e, y1: rect.y1 * s + f });
    for (const key of POINT_ARRAYS) {
      const a = arrayOf(ctx, annot.get(N(key)));
      if (a) annot.set(N(key), mapPoints(ctx, a, s, e, f));
    }
    const ink = arrayOf(ctx, annot.get(N('InkList')));
    if (ink) {
      const list = items(ink).map((stroke) => {
        const sa = arrayOf(ctx, stroke);
        return sa ? mapPoints(ctx, sa, s, e, f) : stroke;
      });
      annot.set(N('InkList'), ctx.obj(list));
    }
    touched++;
  }
  if (touched > 0 && !warnings.some((w) => w.code === 'resize-destinations')) {
    warnings.push({
      code: 'resize-destinations',
      message: 'Link and annotation rectangles on the resized pages were moved and scaled with the content. No link or bookmark in this document points at a position on those pages.',
    });
  }
}

const COORDINATE_FITS: Record<string, number[]> = { XYZ: [2, 3], FitH: [2], FitBH: [2], FitV: [2], FitBV: [2], FitR: [2, 3, 4, 5] };

/**
 * How many destinations anywhere in the document (links, bookmarks, named destinations, actions) open a position on one
 * of `pageKeys` by coordinates. Scaling a page moves its content, so such a destination would then land in the wrong
 * place. Whole-page destinations (/Fit, /FitB) and ones whose coordinates are all null are not affected.
 */
export function coordinateDestinationsOn(ctx: PDFContext, pageKeys: ReadonlySet<string>): number {
  let count = 0;
  const seen = new Set<PDFObject>();
  const visit = (object: PDFObject | undefined, depth: number): void => {
    if (object === undefined || depth > 60) return;
    if (object instanceof PDFRef) return; // every indirect object is visited on its own below
    if (seen.has(object)) return;
    seen.add(object);
    if (object instanceof PDFArray) {
      const first = object.get(0);
      const kind = object.get(1);
      if (first instanceof PDFRef && pageKeys.has(refKey(first)) && kind instanceof PDFName) {
        const indexes = COORDINATE_FITS[kind.decodeText()];
        if (indexes && indexes.some((i) => numberOf(ctx, object.get(i)) !== undefined)) count++;
      }
      for (const item of items(object)) visit(item, depth + 1);
    } else if (object instanceof PDFDict) {
      for (const [, value] of object.entries()) visit(value, depth + 1);
    }
  };
  for (const [, object] of ctx.enumerateIndirectObjects()) {
    visit(object instanceof PDFDict || object instanceof PDFArray ? object : (object as { dict?: PDFDict }).dict, 0);
  }
  return count;
}
