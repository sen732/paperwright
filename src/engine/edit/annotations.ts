/**
 * Annotations: highlight, underline, strikeout, squiggly, sticky note, text box, rectangle, ellipse, line, arrow and freehand.
 * Each is a standard annotation dictionary with an appearance stream, so every PDF reader draws it, and with /Contents, /T (author)
 * and /M (date) so comment lists work. Editing changes the dictionary and rebuilds the appearance; flattening draws the appearance
 * into the page's content and removes the annotation.
 */

import { PDFArray, PDFDict, PDFHexString, PDFNumber, PDFRef, PDFStream, PDFString, StandardFonts, type PDFContext, type PDFDocument, type PDFObject } from 'pdf-lib';
import { PaperwrightError } from '../../shared/errors';
import { visibleBox } from './page-boxes';
import { N, arrayOf, dictOf, items, nameOf, numberOf, refKey, textOf } from './pdf-objects';
import { freshName, privatePageResources, privateSubDict } from './content-write';
import type { AnnotationKind, AnnotationSpec, StampArt } from './types';

/** pdf-lib's JPEG reader looks at the whole backing buffer, so bytes that are a view into a larger (pooled) buffer are copied first. */
const ownBytes = (b: Uint8Array): Uint8Array => (b.byteOffset === 0 && b.byteLength === b.buffer.byteLength ? b : b.slice());

const fail = (detail: string): PaperwrightError => new PaperwrightError('edit-invalid-selection', `This annotation cannot be added: ${detail}.`);
const num = (n: number): string => (Math.round(n * 10000) / 10000).toString();
type Box = { x0: number; y0: number; x1: number; y1: number };
type Pt = { x: number; y: number };
const KINDS: readonly AnnotationKind[] = ['highlight', 'underline', 'strikeout', 'squiggly', 'note', 'freetext', 'square', 'circle', 'line', 'arrow', 'ink', 'stamp', 'callout'];
/** The standard stamps (ISO 32000 names) and the wording drawn on each. */
export const STANDARD_STAMPS: Readonly<Record<string, string>> = {
  Approved: 'APPROVED',
  AsIs: 'AS IS',
  Completed: 'COMPLETED',
  Confidential: 'CONFIDENTIAL',
  Departmental: 'DEPARTMENTAL',
  Draft: 'DRAFT',
  Experimental: 'EXPERIMENTAL',
  Expired: 'EXPIRED',
  Final: 'FINAL',
  ForComment: 'FOR COMMENT',
  ForPublicRelease: 'FOR PUBLIC RELEASE',
  NotApproved: 'NOT APPROVED',
  NotForPublicRelease: 'NOT FOR PUBLIC RELEASE',
  Sold: 'SOLD',
  TopSecret: 'TOP SECRET',
  Void: 'VOID',
};
const MAX_STAMP_IMAGE = 20 * 1024 * 1024;
/** The wording lines of a text stamp: its own, or the standard wording of its name. */
const stampLines = (art: StampArt): string[] | null => art.lines ?? (Object.hasOwn(STANDARD_STAMPS, art.name) ? [STANDARD_STAMPS[art.name] as string] : null);
const MAX_POINTS = 20000;

export function validateAnnotation(spec: AnnotationSpec): void {
  if (!spec || !KINDS.includes(spec.kind)) throw fail('that kind of annotation is not available');
  for (const c of [spec.color?.r, spec.color?.g, spec.color?.b]) if (!(typeof c === 'number' && c >= 0 && c <= 1)) throw fail('the colour is not valid');
  if (!(spec.opacity > 0 && spec.opacity <= 1)) throw fail('the opacity must be above 0 and at most 100%');
  if (typeof spec.contents !== 'string' || spec.contents.length > 20000) throw fail('the comment is longer than 20000 characters');
  if (typeof spec.author !== 'string' || spec.author.length > 200) throw fail('the author name is too long');
  if (spec.id !== undefined && (typeof spec.id !== 'string' || spec.id.length === 0 || spec.id.length > 200)) throw fail('the annotation name is not valid');
  if (spec.fill !== undefined) for (const c of [spec.fill?.r, spec.fill?.g, spec.fill?.b]) if (!(typeof c === 'number' && c >= 0 && c <= 1)) throw fail('the colour inside is not valid');
  if (spec.width !== undefined && !(spec.width > 0 && spec.width <= 100)) throw fail('the line width must be between 0 and 100 points');
  if (spec.fontSize !== undefined && !(spec.fontSize >= 4 && spec.fontSize <= 200)) throw fail('the text size must be between 4 and 200 points');
  const finite = (p: Pt | undefined): boolean => !!p && Number.isFinite(p.x) && Number.isFinite(p.y) && Math.abs(p.x) < 1e6 && Math.abs(p.y) < 1e6;
  const rects = spec.rects ?? [];
  if (rects.length > 500) throw fail('too many text lines are marked at once');
  for (const r of rects) if (!(finite(r) && Number.isFinite(r.width) && Number.isFinite(r.height) && r.width >= 0 && r.height >= 0)) throw fail('a marked area is not valid');
  switch (spec.kind) {
    case 'highlight':
    case 'underline':
    case 'strikeout':
    case 'squiggly':
      if (rects.length === 0 || rects.some((r) => r.width < 0.5 || r.height < 0.5)) throw fail('mark at least one line of text');
      break;
    case 'note':
      if (rects.length < 1) throw fail('choose where the note goes');
      break;
    case 'freetext':
      if (rects.length < 1 || rects[0]!.width < 8 || rects[0]!.height < 8) throw fail('draw a larger box for the text');
      if (spec.contents.trim() === '') throw fail('type the text for the box');
      break;
    case 'square':
    case 'circle':
      if (rects.length < 1 || rects[0]!.width < 1 || rects[0]!.height < 1) throw fail('draw a larger shape');
      break;
    case 'line':
    case 'arrow':
      if (!spec.points || spec.points.length !== 2 || !spec.points.every(finite)) throw fail('a line needs two end points');
      if (Math.hypot(spec.points[0]!.x - spec.points[1]!.x, spec.points[0]!.y - spec.points[1]!.y) < 2) throw fail('the line is too short');
      break;
    case 'stamp': {
      if (rects.length < 1 || rects[0]!.width < 12 || rects[0]!.height < 8) throw fail('draw a larger box for the stamp');
      const art = spec.stamp;
      if (!art || typeof art.name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9 _-]{0,63}$/.test(art.name)) throw fail('the stamp has no valid name');
      if (art.image) {
        const b = art.image.bytes;
        const png = b instanceof Uint8Array && b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
        const jpeg = b instanceof Uint8Array && b.length > 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
        if (!((art.image.format === 'png' && png) || (art.image.format === 'jpeg' && jpeg))) throw fail('the stamp picture is not a PNG or JPEG file');
        if (b.length > MAX_STAMP_IMAGE) throw fail('the stamp picture is larger than 20 MB');
      } else {
        const lines = stampLines(art);
        if (!lines || lines.length < 1 || lines.length > 4) throw fail('a stamp needs between one and four lines of text, or a picture');
        for (const l of lines) {
          if (typeof l !== 'string' || l.trim() === '' || l.length > 100) throw fail('each stamp line must have text and be at most 100 characters');
          if (!WINANSI.test(l) || /[\n\r]/.test(l)) throw fail('the stamp text has characters the built-in text font cannot show (it covers Western European languages)');
        }
      }
      break;
    }
    case 'callout': {
      if (rects.length < 1 || rects[0]!.width < 30 || rects[0]!.height < 14) throw fail('draw a larger box for the callout text');
      if (spec.contents.trim() === '') throw fail('type the text for the callout');
      const tip = spec.points?.[0];
      if (!spec.points || spec.points.length !== 1 || !finite(tip)) throw fail('a callout needs the point it points at');
      const r = rects[0]!;
      if (tip!.x > r.x - 4 && tip!.x < r.x + r.width + 4 && tip!.y > r.y - 4 && tip!.y < r.y + r.height + 4) throw fail('the callout must point at something outside its text box');
      break;
    }
    case 'ink': {
      const strokes = spec.strokes ?? [];
      if (strokes.length === 0 || strokes.some((s) => s.length < 2 || !s.every(finite))) throw fail('draw at least one stroke');
      if (strokes.reduce((n, s) => n + s.length, 0) > MAX_POINTS) throw fail('the drawing has too many points');
      break;
    }
  }
}

/** From the page's own space to the displayed page, measured from its top-left (the inverse of `toUser`). */
export function userToDisplay(crop: Box, rotation: number, p: Pt): Pt {
  switch (rotation) {
    case 90:
      return { x: p.y - crop.y0, y: p.x - crop.x0 };
    case 180:
      return { x: crop.x1 - p.x, y: p.y - crop.y0 };
    case 270:
      return { x: crop.y1 - p.y, y: crop.x1 - p.x };
    default:
      return { x: p.x - crop.x0, y: crop.y1 - p.y };
  }
}

export function toUser(box: Box, rotation: number, dx: number, dy: number): Pt {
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

export const pdfDate = (d: Date): string => {
  const two = (n: number): string => String(n).padStart(2, '0');
  return `D:${d.getUTCFullYear()}${two(d.getUTCMonth() + 1)}${two(d.getUTCDate())}${two(d.getUTCHours())}${two(d.getUTCMinutes())}${two(d.getUTCSeconds())}Z`;
};
let counter = 0;
export const uniqueId = (): string => `pw-${Date.now().toString(36)}-${(counter++).toString(36)}-${Math.floor(Math.random() * 0xffffff).toString(16)}`;

function bounds(points: Pt[], pad: number): Box {
  return {
    x0: Math.min(...points.map((p) => p.x)) - pad,
    y0: Math.min(...points.map((p) => p.y)) - pad,
    x1: Math.max(...points.map((p) => p.x)) + pad,
    y1: Math.max(...points.map((p) => p.y)) + pad,
  };
}
const corners = (b: Box): Pt[] => [{ x: b.x0, y: b.y0 }, { x: b.x1, y: b.y0 }, { x: b.x1, y: b.y1 }, { x: b.x0, y: b.y1 }];

/** The path operators that draw an ellipse inside `b`. */
function ellipse(b: Box): string {
  const k = 0.5522847498;
  const cx = (b.x0 + b.x1) / 2;
  const cy = (b.y0 + b.y1) / 2;
  const rx = (b.x1 - b.x0) / 2;
  const ry = (b.y1 - b.y0) / 2;
  return [
    `${num(cx + rx)} ${num(cy)} m`,
    `${num(cx + rx)} ${num(cy + k * ry)} ${num(cx + k * rx)} ${num(cy + ry)} ${num(cx)} ${num(cy + ry)} c`,
    `${num(cx - k * rx)} ${num(cy + ry)} ${num(cx - rx)} ${num(cy + k * ry)} ${num(cx - rx)} ${num(cy)} c`,
    `${num(cx - rx)} ${num(cy - k * ry)} ${num(cx - k * rx)} ${num(cy - ry)} ${num(cx)} ${num(cy - ry)} c`,
    `${num(cx + k * rx)} ${num(cy - ry)} ${num(cx + rx)} ${num(cy - k * ry)} ${num(cx + rx)} ${num(cy)} c h`,
  ].join('\n');
}

export interface AnnotationContext {
  doc: PDFDocument;
}

/** Splits `text` into lines no wider than `width` using the font's own widths. */
function wrap(measure: (s: string) => number, text: string, width: number): string[] {
  const out: string[] = [];
  for (const paragraph of text.split(/\r?\n/)) {
    let line = '';
    for (const word of paragraph.split(/ +/)) {
      const next = line === '' ? word : `${line} ${word}`;
      if (line !== '' && measure(next) > width) {
        out.push(line);
        line = word;
      } else line = next;
    }
    out.push(line);
  }
  return out;
}

const WINANSI = /^[ -~ -ÿ‘’“”–—•…€\n\r]*$/;

/** Where an annotation is, in the page's own coordinates. */
interface Geometry {
  boxes?: Box[];
  line?: [Pt, Pt];
  strokes?: Pt[][];
  /** Callout: the point it points at. */
  tip?: Pt;
}
interface Look {
  kind: AnnotationKind;
  color: { r: number; g: number; b: number };
  fill?: { r: number; g: number; b: number } | undefined;
  opacity: number;
  width: number;
  fontSize: number;
  contents: string;
  /** Stamp: what it shows, how the page is turned (so the stamp reads upright) and the stamp's size as displayed. */
  stamp?: StampArt;
  rotation?: number;
  display?: { w: number; h: number };
}
interface Built {
  rect: Box;
  body: string;
  multiply: boolean;
  extra: Record<string, PDFObject>;
  fontSize?: number;
  /** The appearance's own box and matrix, when it is not simply the annotation's rectangle (a stamp on a turned page). */
  bbox?: [number, number, number, number];
  matrix?: number[];
  /** Extra resources of the appearance. */
  fonts?: Record<string, PDFRef>;
  xobjects?: Record<string, PDFRef>;
}

/** The drawing operators and dictionary entries for an annotation of the given look and place. */
async function build(ctx: PDFContext, doc: PDFDocument, look: Look, geo: Geometry, fontRef: { current: PDFRef | null }): Promise<Built> {
  const colour = `${num(look.color.r)} ${num(look.color.g)} ${num(look.color.b)}`;
  const w = look.width;
  const extra: Record<string, PDFObject> = {};
  switch (look.kind) {
    case 'highlight':
    case 'underline':
    case 'strikeout':
    case 'squiggly': {
      const boxes = geo.boxes as Box[];
      const rect = bounds(boxes.flatMap(corners), 0);
      // QuadPoints: top-left, top-right, bottom-left, bottom-right of each line, in the page's own space.
      extra['QuadPoints'] = ctx.obj(boxes.flatMap((b) => [b.x0, b.y1, b.x1, b.y1, b.x0, b.y0, b.x1, b.y0]));
      if (look.kind === 'highlight') return { rect, multiply: true, extra, body: `${colour} rg\n` + boxes.map((b) => `${num(b.x0)} ${num(b.y0)} ${num(b.x1 - b.x0)} ${num(b.y1 - b.y0)} re f`).join('\n') };
      if (look.kind === 'underline') return { rect, multiply: false, extra, body: `${colour} RG ${num(w)} w\n` + boxes.map((b) => `${num(b.x0)} ${num(b.y0 + w / 2)} m ${num(b.x1)} ${num(b.y0 + w / 2)} l S`).join('\n') };
      if (look.kind === 'strikeout') return { rect, multiply: false, extra, body: `${colour} RG ${num(w)} w\n` + boxes.map((b) => `${num(b.x0)} ${num((b.y0 + b.y1) / 2)} m ${num(b.x1)} ${num((b.y0 + b.y1) / 2)} l S`).join('\n') };
      const lines = boxes.map((b) => {
        const step = Math.max(2, w * 1.6);
        const base = b.y0 + w + step / 2;
        let d = `${num(b.x0)} ${num(base)} m`;
        let up = true;
        for (let x = b.x0 + step; x < b.x1 + step; x += step) {
          d += ` ${num(Math.min(x, b.x1))} ${num(up ? base + step / 2 : base - step / 2)} l`;
          up = !up;
        }
        return `${d} S`;
      });
      return { rect: { ...rect, y0: rect.y0 - 0.5 }, multiply: false, extra, body: `${colour} RG ${num(Math.max(0.5, w * 0.6))} w 1 j 1 J\n${lines.join('\n')}` };
    }
    case 'note': {
      const rect = (geo.boxes as Box[])[0] as Box;
      extra['Name'] = N('Comment');
      extra['Open'] = ctx.obj(false);
      const body =
        `${colour} rg 0 0 0 RG 1 w\n${num(rect.x0 + 1)} ${num(rect.y0 + 5)} 18 14 re B\n` +
        `0 0 0 rg ${num(rect.x0 + 4)} ${num(rect.y0 + 5)} m ${num(rect.x0 + 4)} ${num(rect.y0)} l ${num(rect.x0 + 10)} ${num(rect.y0 + 5)} l f\n` +
        `0 0 0 RG 0.8 w\n${[8, 11, 14].map((y) => `${num(rect.x0 + 4)} ${num(rect.y0 + y)} m ${num(rect.x0 + 16)} ${num(rect.y0 + y)} l S`).join('\n')}`;
      return { rect, body, multiply: false, extra };
    }
    case 'freetext': {
      const r = (geo.boxes as Box[])[0] as Box;
      const size = look.fontSize;
      if (!WINANSI.test(look.contents)) throw fail('the text has characters the built-in text font cannot show (it covers Western European languages)');
      const font = await doc.embedFont(StandardFonts.Helvetica, { subset: false });
      fontRef.current = font.ref;
      const pad = 3;
      const lines = wrap((t) => font.widthOfTextAtSize(t, size), look.contents, r.x1 - r.x0 - 2 * pad);
      const lead = size * 1.2;
      if (pad * 2 + lines.length * lead > r.y1 - r.y0 + 0.01) throw fail('the text does not fit in the box; draw a larger box or use a smaller text size');
      const body =
        `${colour} rg\nBT\n/Helv ${num(size)} Tf\n${num(lead)} TL\n${num(r.x0 + pad)} ${num(r.y1 - pad - size * 0.9)} Td\n` +
        lines.map((l, i) => `${i > 0 ? 'T* ' : ''}${font.encodeText(l).toString()} Tj`).join('\n') +
        '\nET';
      extra['DA'] = PDFString.of(`/Helv ${num(size)} Tf ${colour} rg`);
      return { rect: r, body, multiply: false, extra, fontSize: size };
    }
    case 'square':
    case 'circle': {
      const r = (geo.boxes as Box[])[0] as Box;
      const rect = { x0: r.x0 - w / 2, y0: r.y0 - w / 2, x1: r.x1 + w / 2, y1: r.y1 + w / 2 };
      extra['BS'] = ctx.obj({ W: w, S: 'S' });
      extra['RD'] = ctx.obj([w / 2, w / 2, w / 2, w / 2]);
      const f = look.fill;
      if (f) extra['IC'] = ctx.obj([f.r, f.g, f.b]);
      const paint = f ? 'B' : 'S';
      const inside = f ? `${num(f.r)} ${num(f.g)} ${num(f.b)} rg ` : '';
      return { rect, multiply: false, extra, body: `${inside}${colour} RG ${num(w)} w\n` + (look.kind === 'square' ? `${num(r.x0)} ${num(r.y0)} ${num(r.x1 - r.x0)} ${num(r.y1 - r.y0)} re ${paint}` : `${ellipse(r)} ${paint}`) };
    }
    case 'line':
    case 'arrow': {
      const [a, b] = geo.line as [Pt, Pt];
      const head = look.kind === 'arrow' ? Math.max(8, w * 5) : 0;
      const rect = bounds([a, b], w / 2 + head);
      extra['L'] = ctx.obj([a.x, a.y, b.x, b.y]);
      extra['LE'] = ctx.obj([N('None'), N(look.kind === 'arrow' ? 'OpenArrow' : 'None')]);
      extra['BS'] = ctx.obj({ W: w, S: 'S' });
      let body = `${colour} RG ${num(w)} w 1 J 1 j\n${num(a.x)} ${num(a.y)} m ${num(b.x)} ${num(b.y)} l S`;
      if (head > 0) {
        const angle = Math.atan2(b.y - a.y, b.x - a.x);
        const spread = Math.PI / 7;
        const p1 = { x: b.x - head * Math.cos(angle - spread), y: b.y - head * Math.sin(angle - spread) };
        const p2 = { x: b.x - head * Math.cos(angle + spread), y: b.y - head * Math.sin(angle + spread) };
        body += `\n${num(p1.x)} ${num(p1.y)} m ${num(b.x)} ${num(b.y)} l ${num(p2.x)} ${num(p2.y)} l S`;
      }
      return { rect, body, multiply: false, extra };
    }
    case 'callout': {
      const r = (geo.boxes as Box[])[0] as Box;
      const tip = geo.tip as Pt;
      const size = look.fontSize;
      if (!WINANSI.test(look.contents)) throw fail('the text has characters the built-in text font cannot show (it covers Western European languages)');
      const font = await doc.embedFont(StandardFonts.Helvetica, { subset: false });
      fontRef.current = font.ref;
      const pad = 3;
      const lines = wrap((t) => font.widthOfTextAtSize(t, size), look.contents, r.x1 - r.x0 - 2 * pad);
      const lead = size * 1.2;
      if (pad * 2 + lines.length * lead > r.y1 - r.y0 + 0.01) throw fail('the text does not fit in the box; draw a larger box or use a smaller text size');
      // The line leaves the middle of the side of the box that faces the point.
      const anchor: Pt = tip.x < r.x0 ? { x: r.x0, y: (r.y0 + r.y1) / 2 } : tip.x > r.x1 ? { x: r.x1, y: (r.y0 + r.y1) / 2 } : tip.y > r.y1 ? { x: (r.x0 + r.x1) / 2, y: r.y1 } : { x: (r.x0 + r.x1) / 2, y: r.y0 };
      const head = Math.max(8, w * 5);
      const rect = bounds([...corners(r), tip], w / 2 + head / 2);
      extra['IT'] = N('FreeTextCallout');
      extra['CL'] = ctx.obj([tip.x, tip.y, anchor.x, anchor.y]);
      extra['LE'] = N('OpenArrow');
      extra['BS'] = ctx.obj({ W: w, S: 'S' });
      extra['RD'] = ctx.obj([r.x0 - rect.x0, r.y0 - rect.y0, rect.x1 - r.x1, rect.y1 - r.y1]);
      extra['DA'] = PDFString.of(`/Helv ${num(size)} Tf ${colour} rg`);
      const angle = Math.atan2(anchor.y - tip.y, anchor.x - tip.x);
      const spread = Math.PI / 7;
      const p1 = { x: tip.x + head * Math.cos(angle - spread), y: tip.y + head * Math.sin(angle - spread) };
      const p2 = { x: tip.x + head * Math.cos(angle + spread), y: tip.y + head * Math.sin(angle + spread) };
      const body =
        `1 1 1 rg ${colour} RG ${num(w)} w\n${num(r.x0)} ${num(r.y0)} ${num(r.x1 - r.x0)} ${num(r.y1 - r.y0)} re B\n` +
        `1 J 1 j ${num(anchor.x)} ${num(anchor.y)} m ${num(tip.x)} ${num(tip.y)} l S\n` +
        `${num(p1.x)} ${num(p1.y)} m ${num(tip.x)} ${num(tip.y)} l ${num(p2.x)} ${num(p2.y)} l S\n` +
        `${colour} rg\nBT\n/Helv ${num(size)} Tf\n${num(lead)} TL\n${num(r.x0 + pad)} ${num(r.y1 - pad - size * 0.9)} Td\n` +
        lines.map((l, i) => `${i > 0 ? 'T* ' : ''}${font.encodeText(l).toString()} Tj`).join('\n') +
        '\nET';
      return { rect, body, multiply: false, extra, fontSize: size };
    }
    case 'stamp': {
      const art = look.stamp as StampArt;
      const box = (geo.boxes as Box[])[0] as Box;
      const { w: W, h: H } = look.display as { w: number; h: number };
      const R = look.rotation ?? 0;
      const rad = (R * Math.PI) / 180;
      const matrix = [Math.round(Math.cos(rad)), Math.round(Math.sin(rad)), -Math.round(Math.sin(rad)), Math.round(Math.cos(rad)), 0, 0];
      extra['Name'] = N(art.name.replace(/[^A-Za-z0-9_-]/g, '_'));
      const base = { rect: box, multiply: false, extra, bbox: [0, 0, W, H] as [number, number, number, number], matrix };
      if (art.image) {
        const image = art.image.format === 'png' ? await doc.embedPng(ownBytes(art.image.bytes)) : await doc.embedJpg(ownBytes(art.image.bytes));
        const scale = Math.min(W / image.width, H / image.height);
        const dw = image.width * scale;
        const dh = image.height * scale;
        return { ...base, xobjects: { Im: image.ref }, body: `q ${num(dw)} 0 0 ${num(dh)} ${num((W - dw) / 2)} ${num((H - dh) / 2)} cm /Im Do Q` };
      }
      const lines = stampLines(art) as string[];
      const bold = await doc.embedFont(StandardFonts.HelveticaBold, { subset: false });
      const pad = Math.max(3, Math.min(W, H) * 0.08);
      const bw = Math.max(1.5, Math.min(W, H) * 0.05);
      const availW = W - 2 * pad - 2 * bw;
      const availH = H - 2 * pad - 2 * bw;
      const unit = lines.map((l) => bold.widthOfTextAtSize(l, 1));
      // The first line is the large one; the others are half its size.
      const f1 = Math.min(200, availW / Math.max(unit[0] as number, 1e-6), ...unit.slice(1).map((u) => (2 * availW) / Math.max(u, 1e-6)), availH / (1.15 + 0.6 * (lines.length - 1)));
      if (!(f1 >= 4)) throw fail('the stamp text does not fit in the box; draw a larger box');
      const sizes = lines.map((_, i) => (i === 0 ? f1 : f1 / 2));
      const total = sizes.reduce((sum, s, i) => sum + s * (i === 0 ? 1.15 : 1.2), 0);
      let y = (H + total) / 2;
      const r = Math.min(W, H) * 0.12;
      const x0 = bw / 2;
      const y0 = bw / 2;
      const x1 = W - bw / 2;
      const y1 = H - bw / 2;
      const k = 0.5523 * r;
      let body =
        `${colour} RG ${colour} rg ${num(bw)} w\n` +
        `${num(x0 + r)} ${num(y0)} m ${num(x1 - r)} ${num(y0)} l ${num(x1 - r + k)} ${num(y0)} ${num(x1)} ${num(y0 + r - k)} ${num(x1)} ${num(y0 + r)} c ` +
        `${num(x1)} ${num(y1 - r)} l ${num(x1)} ${num(y1 - r + k)} ${num(x1 - r + k)} ${num(y1)} ${num(x1 - r)} ${num(y1)} c ` +
        `${num(x0 + r)} ${num(y1)} l ${num(x0 + r - k)} ${num(y1)} ${num(x0)} ${num(y1 - r + k)} ${num(x0)} ${num(y1 - r)} c ` +
        `${num(x0)} ${num(y0 + r)} l ${num(x0)} ${num(y0 + r - k)} ${num(x0 + r - k)} ${num(y0)} ${num(x0 + r)} ${num(y0)} c S\n`;
      lines.forEach((l, i) => {
        const size = sizes[i] as number;
        y -= size * (i === 0 ? 1.0 : 1.05);
        const width = bold.widthOfTextAtSize(l, size);
        body += `BT /Hb ${num(size)} Tf ${num((W - width) / 2)} ${num(y)} Td ${bold.encodeText(l).toString()} Tj ET\n`;
        y -= size * (i === 0 ? 0.15 : 0.15);
      });
      return { ...base, fonts: { Hb: bold.ref }, body };
    }
    case 'ink': {
      const strokes = geo.strokes as Pt[][];
      const rect = bounds(strokes.flat(), w / 2);
      extra['InkList'] = ctx.obj(strokes.map((st) => st.flatMap((p) => [p.x, p.y])));
      extra['BS'] = ctx.obj({ W: w, S: 'S' });
      return { rect, multiply: false, extra, body: `${colour} RG ${num(w)} w 1 J 1 j\n` + strokes.map((st) => `${num((st[0] as Pt).x)} ${num((st[0] as Pt).y)} m ${st.slice(1).map((p) => `${num(p.x)} ${num(p.y)} l`).join(' ')} S`).join('\n') };
    }
  }
}

function appearance(ctx: PDFContext, built: Built, look: Look, fontRef: PDFRef | null): PDFRef {
  const resources = PDFDict.withContext(ctx);
  let body = built.body;
  if (look.opacity < 1 || built.multiply) {
    resources.set(N('ExtGState'), ctx.obj({ GS: ctx.obj({ Type: 'ExtGState', ca: look.opacity, CA: look.opacity, ...(built.multiply ? { BM: 'Multiply' } : {}) }) }));
    body = `/GS gs\n${body}`;
  }
  const fonts: Record<string, PDFRef> = { ...(fontRef ? { Helv: fontRef } : {}), ...(built.fonts ?? {}) };
  if (Object.keys(fonts).length > 0) resources.set(N('Font'), ctx.obj(fonts));
  if (built.xobjects) resources.set(N('XObject'), ctx.obj(built.xobjects));
  const { rect } = built;
  const dict: Record<string, unknown> = { Type: 'XObject', Subtype: 'Form', BBox: built.bbox ?? [rect.x0, rect.y0, rect.x1, rect.y1], Resources: resources };
  if (built.matrix && built.matrix.some((v, i) => v !== [1, 0, 0, 1, 0, 0][i])) dict['Matrix'] = built.matrix;
  return ctx.register(ctx.stream(new TextEncoder().encode(`${body}\n`), dict as never));
}

const SUBTYPE: Record<AnnotationKind, string> = { highlight: 'Highlight', underline: 'Underline', strikeout: 'StrikeOut', squiggly: 'Squiggly', note: 'Text', freetext: 'FreeText', square: 'Square', circle: 'Circle', line: 'Line', arrow: 'Line', ink: 'Ink', stamp: 'Stamp', callout: 'FreeText' };

/** Adds one annotation to a page and returns its reference. `rotation` is the page's /Rotate. */
export async function addAnnotation(ac: AnnotationContext, leaf: PDFDict, leafRef: PDFRef, rotation: number, spec: AnnotationSpec): Promise<PDFRef> {
  const doc = ac.doc;
  const ctx = doc.context;
  if ((spec.kind === 'freetext' || spec.kind === 'callout') && rotation !== 0) throw fail('text boxes and callouts cannot be added to a rotated page yet');
  const { crop } = visibleBox(ctx, leaf);
  const landscape = rotation === 90 || rotation === 270;
  const dispH = landscape ? crop.x1 - crop.x0 : crop.y1 - crop.y0;
  const user = (x: number, y: number): Pt => toUser(crop, rotation, x, dispH - y);
  const rectBox = (r: { x: number; y: number; width: number; height: number }): Box => bounds([user(r.x, r.y), user(r.x + r.width, r.y + r.height)], 0);
  const rects = spec.rects ?? [];
  const geo: Geometry = {};
  if (spec.kind === 'note') {
    const first = rects[0] as { x: number; y: number };
    geo.boxes = [bounds([user(first.x, first.y), user(first.x + 20, first.y + 20)], 0)];
  } else if (rects.length > 0) geo.boxes = rects.map(rectBox);
  if (spec.points) geo.line = spec.points.map((p) => user(p.x, p.y)) as [Pt, Pt];
  if (spec.strokes) geo.strokes = spec.strokes.map((st) => st.map((p) => user(p.x, p.y)));
  if (spec.kind === 'callout') geo.tip = user((spec.points as Pt[])[0]!.x, (spec.points as Pt[])[0]!.y);
  const look: Look = { kind: spec.kind, color: spec.color, fill: spec.fill, opacity: spec.opacity, width: spec.width ?? 1.5, fontSize: spec.fontSize ?? 12, contents: spec.contents };
  if (spec.kind === 'stamp') {
    look.stamp = spec.stamp as StampArt;
    look.rotation = rotation;
    look.display = { w: rects[0]!.width, h: rects[0]!.height };
  }
  const fontRef = { current: null as PDFRef | null };
  const built = await build(ctx, doc, look, geo, fontRef);
  const apRef = appearance(ctx, built, look, fontRef.current);
  const now = pdfDate(new Date());
  const dict = PDFDict.withContext(ctx);
  const set = (k: string, v: PDFObject): void => dict.set(N(k), v);
  set('Type', N('Annot'));
  set('Subtype', N(SUBTYPE[spec.kind]));
  set('Rect', ctx.obj([built.rect.x0, built.rect.y0, built.rect.x1, built.rect.y1]));
  set('F', PDFNumber.of(4));
  set('C', ctx.obj([spec.color.r, spec.color.g, spec.color.b]));
  set('CA', PDFNumber.of(spec.opacity));
  set('NM', PDFHexString.fromText(spec.id ?? uniqueId()));
  set('T', PDFHexString.fromText(spec.author));
  set('M', PDFString.of(now));
  set('CreationDate', PDFString.of(now));
  set('P', leafRef);
  set('Contents', PDFHexString.fromText(spec.contents));
  set('AP', ctx.obj({ N: apRef }));
  for (const [k, v] of Object.entries(built.extra)) set(k, v);
  const ref = ctx.register(dict);
  const existing = ctx.lookup(leaf.get(N('Annots')));
  if (existing instanceof PDFArray) existing.push(ref);
  else leaf.set(N('Annots'), ctx.obj([ref]));
  return ref;
}

// ---------------------------------------------------------------------------
// Reading, editing, deleting
// ---------------------------------------------------------------------------

export interface AnnotationInfo {
  /** Stable within a document: the annotation's object number. */
  id: string;
  /** 0-based page. */
  page: number;
  subtype: string;
  contents: string;
  author: string;
  date: string;
  color: { r: number; g: number; b: number } | null;
  opacity: number;
  /** The annotation's box in points on the displayed page, from its top-left. */
  rect: { x: number; y: number; width: number; height: number };
  /** Annotations this tool can change; the rest (links, form fields, others' special kinds) are listed but left alone. */
  editable: boolean;
}

const OURS = new Set(Object.values(SUBTYPE));

function textValue(ctx: PDFContext, object: PDFObject | undefined): string {
  return textOf(ctx, object) ?? '';
}

/** Every comment-like annotation on the pages (links, widgets and popups are not comments). */
export function listAnnotations(doc: PDFDocument, rotations: number[]): AnnotationInfo[] {
  const ctx = doc.context;
  const out: AnnotationInfo[] = [];
  doc.getPages().forEach((page, index) => {
    const { crop } = visibleBox(ctx, page.node);
    const rotation = rotations[index] ?? 0;
    const landscape = rotation === 90 || rotation === 270;
    const dispW = landscape ? crop.y1 - crop.y0 : crop.x1 - crop.x0;
    const dispH = landscape ? crop.x1 - crop.x0 : crop.y1 - crop.y0;
    const display = (p: Pt): Pt => userToDisplay(crop, rotation, p);
    void dispW;
    void dispH;
    for (const entry of items(arrayOf(ctx, page.node.get(N('Annots'))))) {
      const annot = dictOf(ctx, entry);
      if (!annot || !(entry instanceof PDFRef)) continue;
      const subtype = nameOf(ctx, annot.get(N('Subtype')))?.decodeText() ?? '';
      if (subtype === 'Link' || subtype === 'Widget' || subtype === 'Popup' || subtype === '') continue;
      const box = arrayOf(ctx, annot.get(N('Rect')));
      const nums = items(box).map((v) => numberOf(ctx, v) ?? 0);
      if (nums.length !== 4) continue;
      const a = display({ x: Math.min(nums[0] as number, nums[2] as number), y: Math.min(nums[1] as number, nums[3] as number) });
      const b = display({ x: Math.max(nums[0] as number, nums[2] as number), y: Math.max(nums[1] as number, nums[3] as number) });
      const c = items(arrayOf(ctx, annot.get(N('C')))).map((v) => numberOf(ctx, v) ?? 0);
      out.push({
        id: refKey(entry),
        page: index,
        subtype,
        contents: textValue(ctx, annot.get(N('Contents'))),
        author: textValue(ctx, annot.get(N('T'))),
        date: textValue(ctx, annot.get(N('M'))),
        color: c.length === 3 ? { r: c[0] as number, g: c[1] as number, b: c[2] as number } : null,
        opacity: numberOf(ctx, annot.get(N('CA'))) ?? 1,
        rect: { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(b.x - a.x), height: Math.abs(b.y - a.y) },
        editable: OURS.has(subtype) && annot.get(N('AP')) !== undefined,
      });
    }
  });
  return out;
}

/** The /NM names of the annotations already on a page. */
export function annotationNames(ctx: PDFContext, leaf: PDFDict): Set<string> {
  const out = new Set<string>();
  for (const entry of items(arrayOf(ctx, leaf.get(N('Annots'))))) {
    const name = textOf(ctx, dictOf(ctx, entry)?.get(N('NM')));
    if (name) out.add(name);
  }
  return out;
}

function findAnnotation(doc: PDFDocument, leaf: PDFDict, id: string): { ref: PDFRef; dict: PDFDict; index: number; list: PDFArray } {
  const ctx = doc.context;
  const list = arrayOf(ctx, leaf.get(N('Annots')));
  const entries = items(list);
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (entry instanceof PDFRef && refKey(entry) === id) {
      const dict = dictOf(ctx, entry);
      if (dict && list) return { ref: entry, dict, index, list };
    }
  }
  throw new PaperwrightError('edit-invalid-selection', 'That annotation is no longer on the page.');
}

/** Removes annotations (and their popups) from a page. */
export function deleteAnnotations(doc: PDFDocument, leaf: PDFDict, ids: string[]): void {
  if (ids.length === 0 || ids.length > 5000) throw new PaperwrightError('edit-invalid-selection', 'Choose the annotations to remove.');
  const ctx = doc.context;
  for (const id of ids) {
    const { dict, index, list } = findAnnotation(doc, leaf, id);
    list.remove(index);
    const popup = dict.get(N('Popup'));
    if (popup instanceof PDFRef) {
      const entries = items(list);
      const at = entries.findIndex((e) => e instanceof PDFRef && refKey(e) === refKey(popup));
      if (at >= 0) list.remove(at);
    }
  }
  if (arrayOf(ctx, leaf.get(N('Annots')))?.size() === 0) leaf.delete(N('Annots'));
}

/** Changes an annotation's comment, colour or opacity, and redraws its appearance to match. */
export async function updateAnnotation(doc: PDFDocument, leaf: PDFDict, id: string, change: { contents?: string; color?: { r: number; g: number; b: number }; opacity?: number }): Promise<void> {
  const ctx = doc.context;
  const { dict } = findAnnotation(doc, leaf, id);
  const subtype = nameOf(ctx, dict.get(N('Subtype')))?.decodeText() ?? '';
  const kind = (Object.keys(SUBTYPE) as AnnotationKind[]).find((k) => SUBTYPE[k] === subtype && (k !== 'arrow' || isArrow(ctx, dict)) && (k !== 'line' || !isArrow(ctx, dict)) && (k !== 'callout' || isCallout(ctx, dict)) && (k !== 'freetext' || !isCallout(ctx, dict)));
  if (!kind || dict.get(N('AP')) === undefined) throw new PaperwrightError('edit-invalid-selection', 'This kind of annotation cannot be changed here.');
  if (change.contents !== undefined && (typeof change.contents !== 'string' || change.contents.length > 20000)) throw new PaperwrightError('edit-invalid-selection', 'The comment is longer than 20000 characters.');
  if (change.opacity !== undefined && !(change.opacity > 0 && change.opacity <= 1)) throw new PaperwrightError('edit-invalid-selection', 'The opacity must be above 0 and at most 100%.');
  if (change.color && ![change.color.r, change.color.g, change.color.b].every((c) => c >= 0 && c <= 1)) throw new PaperwrightError('edit-invalid-selection', 'The colour is not valid.');
  if (kind === 'stamp') {
    // A stamp's picture and wording are fixed when it is placed; only its comment can change.
    if (change.color || change.opacity !== undefined) throw new PaperwrightError('edit-invalid-selection', 'A stamp cannot be recoloured; delete it and place a new one.');
    dict.set(N('Contents'), PDFHexString.fromText(change.contents ?? textValue(ctx, dict.get(N('Contents')))));
    dict.set(N('M'), PDFString.of(pdfDate(new Date())));
    return;
  }
  const c = items(arrayOf(ctx, dict.get(N('C')))).map((v) => numberOf(ctx, v) ?? 0);
  const color = change.color ?? { r: c[0] ?? 0, g: c[1] ?? 0, b: c[2] ?? 0 };
  const opacity = change.opacity ?? numberOf(ctx, dict.get(N('CA'))) ?? 1;
  const contents = change.contents ?? textValue(ctx, dict.get(N('Contents')));
  const bs = dictOf(ctx, dict.get(N('BS')));
  const rectNums = items(arrayOf(ctx, dict.get(N('Rect')))).map((v) => numberOf(ctx, v) ?? 0);
  const rd = items(arrayOf(ctx, dict.get(N('RD')))).map((v) => numberOf(ctx, v) ?? 0);
  const width = (bs ? numberOf(ctx, bs.get(N('W'))) : undefined) ?? 1.5;
  const da = textValue(ctx, dict.get(N('DA')));
  const fontSize = Number(/ ([\d.]+) Tf/.exec(da)?.[1] ?? 12);
  const look: Look = { kind, color, opacity, width, fontSize, contents };
  const geo: Geometry = {};
  const box: Box = { x0: rectNums[0] as number, y0: rectNums[1] as number, x1: rectNums[2] as number, y1: rectNums[3] as number };
  if (kind === 'highlight' || kind === 'underline' || kind === 'strikeout' || kind === 'squiggly') {
    const q = items(arrayOf(ctx, dict.get(N('QuadPoints')))).map((v) => numberOf(ctx, v) ?? 0);
    geo.boxes = [];
    for (let i = 0; i + 7 < q.length; i += 8) geo.boxes.push({ x0: q[i + 4] as number, y0: q[i + 5] as number, x1: q[i + 2] as number, y1: q[i + 3] as number });
  } else if (kind === 'note' || kind === 'freetext') geo.boxes = [box];
  else if (kind === 'callout') {
    const cl = items(arrayOf(ctx, dict.get(N('CL')))).map((v) => numberOf(ctx, v) ?? Number.NaN);
    if (cl.length < 4 || cl.some((v) => !Number.isFinite(v)) || rd.length !== 4) throw new PaperwrightError('edit-invalid-selection', 'This callout has no shape that can be redrawn.');
    geo.boxes = [{ x0: box.x0 + (rd[0] as number), y0: box.y0 + (rd[1] as number), x1: box.x1 - (rd[2] as number), y1: box.y1 - (rd[3] as number) }];
    geo.tip = { x: cl[0] as number, y: cl[1] as number };
  } else if (kind === 'square' || kind === 'circle') {
    const inset = rd[0] ?? width / 2;
    geo.boxes = [{ x0: box.x0 + inset, y0: box.y0 + inset, x1: box.x1 - inset, y1: box.y1 - inset }];
  } else if (kind === 'line' || kind === 'arrow') {
    const l = items(arrayOf(ctx, dict.get(N('L')))).map((v) => numberOf(ctx, v) ?? 0);
    geo.line = [{ x: l[0] as number, y: l[1] as number }, { x: l[2] as number, y: l[3] as number }];
  } else if (kind === 'ink') {
    geo.strokes = items(arrayOf(ctx, dict.get(N('InkList')))).map((s) => {
      const v = items(s instanceof PDFArray ? s : arrayOf(ctx, s)).map((x) => numberOf(ctx, x) ?? 0);
      const pts: Pt[] = [];
      for (let i = 0; i + 1 < v.length; i += 2) pts.push({ x: v[i] as number, y: v[i + 1] as number });
      return pts;
    });
  }
  if (!geo.boxes && !geo.line && !geo.strokes) throw new PaperwrightError('edit-invalid-selection', 'This annotation has no shape that can be redrawn.');
  if (geo.boxes && geo.boxes.length === 0) throw new PaperwrightError('edit-invalid-selection', 'This annotation has no marked text that can be redrawn.');
  const fontRef = { current: null as PDFRef | null };
  const built = await build(ctx, doc, look, geo, fontRef);
  const apRef = appearance(ctx, built, look, fontRef.current);
  dict.set(N('AP'), ctx.obj({ N: apRef }));
  dict.set(N('C'), ctx.obj([color.r, color.g, color.b]));
  dict.set(N('CA'), PDFNumber.of(opacity));
  dict.set(N('Contents'), PDFHexString.fromText(contents));
  dict.set(N('M'), PDFString.of(pdfDate(new Date())));
  if (kind === 'freetext' || kind === 'callout') for (const [k, v] of Object.entries(built.extra)) dict.set(N(k), v);
}

function isCallout(ctx: PDFContext, dict: PDFDict): boolean {
  return nameOf(ctx, dict.get(N('IT')))?.decodeText() === 'FreeTextCallout';
}

function isArrow(ctx: PDFContext, dict: PDFDict): boolean {
  const le = items(arrayOf(ctx, dict.get(N('LE'))));
  return le.some((e) => nameOf(ctx, e)?.decodeText() === 'OpenArrow');
}

// ---------------------------------------------------------------------------
// Flattening
// ---------------------------------------------------------------------------

/** Draws each annotation's appearance into the page and removes the annotation. Returns how many were flattened. */
export function flattenAnnotations(doc: PDFDocument, leaf: PDFDict, warnings: Array<{ code: string; message: string }>, only?: ReadonlySet<PDFObject>): number {
  const ctx = doc.context;
  const list = arrayOf(ctx, leaf.get(N('Annots')));
  const entries = items(list);
  if (!list || entries.length === 0) return 0;
  const draws: string[] = [];
  const keep: PDFObject[] = [];
  let skipped = 0;
  const resources = privatePageResources(ctx, leaf);
  const xobjects = privateSubDict(ctx, resources, 'XObject');
  for (const entry of entries) {
    if (only && !only.has(entry)) {
      keep.push(entry);
      continue;
    }
    const annot = dictOf(ctx, entry);
    if (!annot) continue;
    const subtype = nameOf(ctx, annot.get(N('Subtype')))?.decodeText() ?? '';
    if (subtype === 'Link' || subtype === 'Widget') {
      keep.push(entry);
      continue;
    }
    if (subtype === 'Popup') continue;
    const flags = numberOf(ctx, annot.get(N('F'))) ?? 0;
    if (flags & 2 || flags & 32) continue; // hidden or no-view: nothing to draw, and it is removed
    const ap = dictOf(ctx, annot.get(N('AP')));
    let normal: PDFObject | undefined = ap ? ctx.lookup(ap.get(N('N'))) : undefined;
    if (normal instanceof PDFDict && !(normal instanceof PDFStream)) {
      const state = nameOf(ctx, annot.get(N('AS')));
      normal = state ? ctx.lookup(normal.get(state)) : undefined;
    }
    const rect = items(arrayOf(ctx, annot.get(N('Rect')))).map((v) => numberOf(ctx, v) ?? 0);
    if (!(normal instanceof PDFStream) || rect.length !== 4) {
      skipped++;
      keep.push(entry);
      continue;
    }
    const bbox = items(arrayOf(ctx, normal.dict.get(N('BBox')))).map((v) => numberOf(ctx, v) ?? 0);
    if (bbox.length !== 4) {
      skipped++;
      keep.push(entry);
      continue;
    }
    const m = (items(arrayOf(ctx, normal.dict.get(N('Matrix')))).map((v) => numberOf(ctx, v) ?? 0) as number[]);
    const matrix = m.length === 6 ? m : [1, 0, 0, 1, 0, 0];
    const xs = [bbox[0], bbox[2]] as number[];
    const ys = [bbox[1], bbox[3]] as number[];
    const pts = [[xs[0], ys[0]], [xs[1], ys[0]], [xs[1], ys[1]], [xs[0], ys[1]]].map(([x, y]) => ({ x: (matrix[0] as number) * (x as number) + (matrix[2] as number) * (y as number) + (matrix[4] as number), y: (matrix[1] as number) * (x as number) + (matrix[3] as number) * (y as number) + (matrix[5] as number) }));
    const t = bounds(pts, 0);
    const rx0 = Math.min(rect[0] as number, rect[2] as number);
    const ry0 = Math.min(rect[1] as number, rect[3] as number);
    const rw = Math.abs((rect[2] as number) - (rect[0] as number));
    const rh = Math.abs((rect[3] as number) - (rect[1] as number));
    const sx = t.x1 - t.x0 > 0 ? rw / (t.x1 - t.x0) : 1;
    const sy = t.y1 - t.y0 > 0 ? rh / (t.y1 - t.y0) : 1;
    const name = freshName(xobjects, 'PWA');
    const ref = entry instanceof PDFRef ? undefined : undefined;
    void ref;
    xobjects.set(name, ctx.getObjectRef(normal) ?? ctx.register(normal));
    draws.push(`q ${num(sx)} 0 0 ${num(sy)} ${num(rx0 - t.x0 * sx)} ${num(ry0 - t.y0 * sy)} cm /${name.decodeText()} Do Q`);
  }
  if (skipped > 0) warnings.push({ code: 'annotations-not-flattened', message: `${skipped} annotation${skipped === 1 ? ' has' : 's have'} no appearance to draw and ${skipped === 1 ? 'was' : 'were'} left as annotation${skipped === 1 ? '' : 's'}.` });
  const flattened = entries.length - keep.length;
  if (flattened === 0) return 0;
  if (draws.length > 0) {
    const stream = ctx.register(ctx.stream(new TextEncoder().encode(`q\n${draws.join('\n')}\nQ\n`)));
    const open = ctx.register(ctx.stream(new TextEncoder().encode('q\n')));
    const close = ctx.register(ctx.stream(new TextEncoder().encode('\nQ\n')));
    const contents = leaf.get(N('Contents'));
    const resolved = contents === undefined ? undefined : ctx.lookup(contents);
    const existing: PDFObject[] = [];
    if (resolved instanceof PDFArray) existing.push(...items(resolved));
    else if (contents !== undefined) existing.push(contents);
    leaf.set(N('Contents'), ctx.obj([open, ...existing, close, stream]));
  }
  if (keep.length > 0) leaf.set(N('Annots'), ctx.obj(keep));
  else leaf.delete(N('Annots'));
  return flattened;
}
