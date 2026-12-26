/**
 * Permanent redaction. What lies under a marked area is removed from the file, not covered:
 *  - text: the characters whose boxes touch the area are taken out of the text operations (the rest keeps its place, using
 *    position adjustments in place of the removed characters), so they cannot be selected, searched or extracted;
 *  - pictures: the pixels in the area are blacked out in a new copy of the image (the original data is dropped when nothing else
 *    uses it); pictures stored in a form this code cannot change pixel by pixel are removed whole and the area they covered is
 *    painted black;
 *  - shapes lying entirely inside the area are removed; links and comments under the area are removed;
 *  - a solid rectangle is painted over the area, and the page's stored thumbnail is dropped.
 * Afterwards the page is read again and the redaction is refused (the file left as it was) unless nothing readable remains
 * under any marked area. Anything that cannot be handled safely is refused, never skipped: text tagged with replacement text,
 * text whose font is missing, groups of drawing (form objects) that overlap the area, and form fields under it.
 */

import { PDFArray, PDFDict, PDFName, PDFRawStream, PDFRef, decodePDFRawStream, type PDFContext, type PDFDocument, type PDFObject } from 'pdf-lib';
import { PaperwrightError } from '../../shared/errors';
import { invert, readPageObjects, type PageObject } from '../content/objects';
import { multiply, pageContentStreams, readPageText, type Matrix, type TextRun } from '../content/text-runs';
import { hexString, parseContent, replaceRanges, stripContentComments, type Op, type Token } from '../content/tokenizer';
import { freshName, privatePageResources, privateSubDict, resourceNameStillUsed, writeContentStreams, xobjectStillUsed } from './content-write';
import { visibleBox } from './page-boxes';
import { N, arrayOf, dictOf, items, nameOf, numberOf, refKey, resolve } from './pdf-objects';
import { tellingLetters } from './font-file';
import { TextEditSession, bytesOf, type ByteEdit } from './text-edit';
import type { EditWarning } from './types';

const refuse = (detail: string): PaperwrightError => new PaperwrightError('edit-invalid-selection', `This cannot be redacted: ${detail}.`);
const fmt = (n: number): string => (Math.round(n * 1e6) / 1e6).toString();

type Box = { x0: number; y0: number; x1: number; y1: number };
export interface DisplayRect {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface RedactRequest {
  rects: DisplayRect[];
  color: { r: number; g: number; b: number };
}
export interface RedactOutcome {
  glyphs: number;
  images: number;
  shapes: number;
  annotations: number;
  /** The text that was removed (one string per run), for checking that it is not still readable elsewhere. */
  removed: string[];
  /** Codes removed from text set in embedded fonts, by font (the font object's key, or its name for a direct dictionary). */
  fontCodes: Map<string, { name: string; chars: Map<number, string> }>;
}

const MAX_RECTS = 5000;

function toUser(box: Box, rotation: number, dx: number, dy: number): { x: number; y: number } {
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
const apply = (m: Matrix, x: number, y: number): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
const overlap = (a: Box, b: Box): number => Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)) * Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
const area = (b: Box): number => Math.max(0, b.x1 - b.x0) * Math.max(0, b.y1 - b.y0);
const inside = (inner: Box, outer: Box, slack: number): boolean => inner.x0 >= outer.x0 - slack && inner.y0 >= outer.y0 - slack && inner.x1 <= outer.x1 + slack && inner.y1 <= outer.y1 + slack;
/**
 * Whether two boxes share any area. A box with no width or no height (text of size zero, a hairline) has no area to share, so it
 * counts as touching when it lies inside or on the edge of the other: text that cannot be seen must still be removed.
 */
const reaches = (a0: number, a1: number, b0: number, b1: number): boolean => (a1 > a0 && b1 > b0 ? a0 < b1 && a1 > b0 : a0 <= b1 && a1 >= b0);
const touches = (a: Box, b: Box): boolean => reaches(a.x0, a.x1, b.x0, b.x1) && reaches(a.y0, a.y1, b.y0, b.y1);

export interface Glyph {
  code: number;
  /** The box of the character in the page's own coordinates (its corners may be rotated; this is their bounds). */
  box: Box;
  /** Position adjustment (TJ units) that stands in for the character when it is removed. */
  gap: number;
}
interface RunGlyphs {
  glyphs: Glyph[];
  /** The pieces of the operation, in order: a number (adjustment) or a list of glyph indices. */
  pieces: Array<{ adjust: number } | { from: number; to: number }>;
}

/** Where each character of a text operation is. Null when it cannot be worked out (no font). */
export function glyphsOfRun(run: TextRun, op: Op): RunGlyphs | null {
  const font = run.font;
  if (!font) return null;
  const parts = run.style.split('|');
  const rise = Number(parts[6] ?? 0) || 0;
  const { tc, tw, tz } = run.spacing;
  const th = tz / 100;
  const fs = run.fontSize;
  const tokens: Token[] = op.op === 'TJ' ? (op.args[0]?.t === 'arr' ? op.args[0].items : []) : op.op === '"' ? op.args.slice(2, 3) : op.args.slice(0, 1);
  const asc = (font.ascent ?? 0.78) * fs + rise;
  const desc = (font.descent ?? -0.22) * fs + rise;
  const per = font.bytesPerCode;
  const glyphs: Glyph[] = [];
  const pieces: RunGlyphs['pieces'] = [];
  let x = 0;
  for (const t of tokens) {
    if (t.t === 'num') {
      x += (-t.v / 1000) * fs * th;
      pieces.push({ adjust: t.v });
      continue;
    }
    if (t.t !== 'str') continue;
    const from = glyphs.length;
    for (let i = 0; i < t.v.length; i += per) {
      const code = per === 2 ? ((t.v[i] as number) << 8) | (t.v[i + 1] ?? 0) : (t.v[i] as number);
      const w = font.width(code);
      const advance = ((w / 1000) * fs + tc + (per === 1 && code === 32 ? tw : 0)) * th;
      const corners = [apply(run.matrix, x, desc), apply(run.matrix, x + advance, desc), apply(run.matrix, x + advance, asc), apply(run.matrix, x, asc)];
      const xs = corners.map((c) => c[0]);
      const ys = corners.map((c) => c[1]);
      glyphs.push({
        code,
        box: { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) },
        gap: -(w + ((tc + (per === 1 && code === 32 ? tw : 0)) * 1000) / fs),
      });
      x += advance;
    }
    pieces.push({ from, to: glyphs.length });
  }
  return { glyphs, pieces };
}

/** A character is taken out when a tenth or more of its box lies in the area (so no sliver of a letter is left readable). */
function hit(glyph: Glyph, areas: Box[]): boolean {
  const a = area(glyph.box);
  if (a <= 0) return areas.some((r) => touches(glyph.box, r) && glyph.box.x0 >= r.x0 && glyph.box.x1 <= r.x1);
  return areas.some((r) => overlap(glyph.box, r) >= 0.1 * a);
}

/** The image's pixel rectangle covered by an area, or null when it does not reach the picture. */
function pixelRect(object: PageObject, areaBox: Box, width: number, height: number): { c0: number; r0: number; c1: number; r1: number } | null {
  const inv = invert(object.ctm);
  if (!inv) return null;
  const pts = [apply(inv, areaBox.x0, areaBox.y0), apply(inv, areaBox.x1, areaBox.y0), apply(inv, areaBox.x1, areaBox.y1), apply(inv, areaBox.x0, areaBox.y1)];
  const us = pts.map((p) => p[0]);
  const vs = pts.map((p) => p[1]);
  const u0 = Math.max(0, Math.min(...us));
  const u1 = Math.min(1, Math.max(...us));
  const v0 = Math.max(0, Math.min(...vs));
  const v1 = Math.min(1, Math.max(...vs));
  if (u1 <= u0 || v1 <= v0) return null;
  // Whole pixels, rounded outwards (a pixel the area only touches is blacked out too). Image rows run from the top.
  return { c0: Math.max(0, Math.floor(u0 * width)), c1: Math.min(width, Math.ceil(u1 * width)), r0: Math.max(0, Math.floor((1 - v1) * height)), r1: Math.min(height, Math.ceil((1 - v0) * height)) };
}

/** Pixel data of an 8-bit grey or RGB image, or null when this code cannot black out pixels in it. */
function decodeImage(ctx: PDFContext, ref: PDFObject | undefined): { stream: PDFRawStream; data: Uint8Array; width: number; height: number; components: number } | null {
  const stream = resolve(ctx, ref);
  if (!(stream instanceof PDFRawStream)) return null;
  const dict = stream.dict;
  const width = numberOf(ctx, dict.get(N('Width'))) ?? 0;
  const height = numberOf(ctx, dict.get(N('Height'))) ?? 0;
  const bpc = numberOf(ctx, dict.get(N('BitsPerComponent'))) ?? 0;
  if (!(width > 0 && height > 0 && bpc === 8)) return null;
  if (dict.has(N('Decode')) || dict.has(N('ImageMask')) || dict.has(N('SMaskInData'))) return null;
  const filter = resolve(ctx, dict.get(N('Filter')));
  const names = filter === undefined ? [] : filter instanceof PDFArray ? items(filter).map((f) => nameOf(ctx, f)?.decodeText()) : [nameOf(ctx, filter)?.decodeText()];
  if (names.some((n) => n !== 'FlateDecode' && n !== 'Fl')) return null;
  const cs = resolve(ctx, dict.get(N('ColorSpace')));
  let components = 0;
  if (cs instanceof PDFName) components = cs.decodeText() === 'DeviceRGB' ? 3 : cs.decodeText() === 'DeviceGray' ? 1 : 0;
  else if (cs instanceof PDFArray && nameOf(ctx, items(cs)[0])?.decodeText() === 'ICCBased') {
    const icc = resolve(ctx, items(cs)[1]);
    const n = icc instanceof PDFRawStream ? numberOf(ctx, icc.dict.get(N('N'))) : undefined;
    components = n === 3 ? 3 : n === 1 ? 1 : 0;
  }
  if (components === 0) return null;
  let data: Uint8Array;
  try {
    data = decodePDFRawStream(stream).decode();
  } catch {
    return null;
  }
  if (data.length < width * height * components) return null;
  return { stream, data, width, height, components };
}

export async function redactPage(doc: PDFDocument, leaf: PDFDict, rotation: number, request: RedactRequest, warnings: EditWarning[]): Promise<RedactOutcome> {
  const ctx = doc.context;
  if (!Array.isArray(request.rects) || request.rects.length === 0 || request.rects.length > MAX_RECTS) throw refuse('mark at least one area');
  for (const c of [request.color.r, request.color.g, request.color.b]) if (!(c >= 0 && c <= 1)) throw refuse('the fill colour is not valid');
  const { crop } = visibleBox(ctx, leaf);
  const landscape = rotation === 90 || rotation === 270;
  const dispH = landscape ? crop.x1 - crop.x0 : crop.y1 - crop.y0;
  const dispW = landscape ? crop.y1 - crop.y0 : crop.x1 - crop.x0;
  const areas: Box[] = [];
  for (const r of request.rects) {
    if (![r.x, r.y, r.width, r.height].every(Number.isFinite) || r.width <= 0 || r.height <= 0) throw refuse('a marked area is not valid');
    const x0 = Math.max(0, r.x);
    const y0 = Math.max(0, r.y);
    const x1 = Math.min(dispW, r.x + r.width);
    const y1 = Math.min(dispH, r.y + r.height);
    if (x1 - x0 < 0.1 || y1 - y0 < 0.1) continue;
    const a = toUser(crop, rotation, x0, dispH - y0);
    const b = toUser(crop, rotation, x1, dispH - y1);
    areas.push({ x0: Math.min(a.x, b.x), y0: Math.min(a.y, b.y), x1: Math.max(a.x, b.x), y1: Math.max(a.y, b.y) });
  }
  if (areas.length === 0) throw refuse('the marked areas are outside the page');

  const session = new TextEditSession(doc, leaf);
  const streams = session.streams;
  const edits: ByteEdit[] = [];
  const planned: Array<{ run: TextRun; text: string }> = [];
  const outcome: RedactOutcome = { glyphs: 0, images: 0, shapes: 0, annotations: 0, removed: [], fontCodes: new Map() };
  const filled: Box[] = [...areas];
  let lineAdvanceWarning = false;

  // Text.
  for (const run of session.page.runs) {
    if (!areas.some((r) => touches(run.box, r))) continue;
    const op = session.ops(run.streamIndex)[run.opIndex];
    if (!op) throw refuse('the page changed while it was being read');
    const g = glyphsOfRun(run, op);
    if (!g) {
      if (run.text.trim() === '') continue;
      throw refuse('text under the area uses a font that is missing from the page, so its characters cannot be located');
    }
    const doomed = g.glyphs.map((gl) => hit(gl, areas));
    if (!doomed.some(Boolean)) continue;
    if (run.reason && /tagged with replacement text/.test(run.reason)) throw refuse('some text under the area is tagged with replacement text (ActualText), which would still hold the words; remove the tags first');
    const font = run.font;
    const per = font.bytesPerCode;
    const keep = g.glyphs.map((gl, i) => !doomed[i]);
    outcome.glyphs += doomed.filter(Boolean).length;
    {
      let segment = '';
      g.glyphs.forEach((gl, i) => {
        if (doomed[i] && font.embedded) {
          const key = font.ref ?? `direct:${font.baseFont}`;
          const entry = outcome.fontCodes.get(key) ?? { name: font.baseFont, chars: new Map<number, string>() };
          entry.chars.set(gl.code, font.decode(gl.code) ?? '?');
          outcome.fontCodes.set(key, entry);
        }
        if (doomed[i]) segment += font.decode(gl.code) ?? '';
        else if (segment) (outcome.removed.push(segment), (segment = ''));
      });
      if (segment) outcome.removed.push(segment);
    }
    const remaining = g.glyphs.filter((_, i) => keep[i]).map((gl) => font.decode(gl.code) ?? '�').join('');
    if (op.op === "'" || op.op === '"') {
      // These move to the next line first; they cannot hold position adjustments, so the whole string goes.
      const operand = op.args[op.op === '"' ? 2 : 0];
      if (!operand || operand.t !== 'str') throw refuse('a text operation under the area is not written in a form that can be changed');
      edits.push({ streamIndex: run.streamIndex, s: operand.s, e: operand.e, text: '<>' });
      planned.push({ run, text: '' });
      lineAdvanceWarning = true;
      continue;
    }
    const list: string[] = [];
    let pending: number[] = [];
    let carry = 0;
    const flush = (): void => {
      if (pending.length > 0) list.push(hexString(bytesOf(pending, per)));
      pending = [];
    };
    const addAdjust = (v: number): void => {
      carry += v;
    };
    const emitCarry = (): void => {
      if (carry !== 0) list.push(fmt(carry));
      carry = 0;
    };
    for (const piece of g.pieces) {
      if ('adjust' in piece) {
        flush();
        addAdjust(piece.adjust);
        continue;
      }
      for (let i = piece.from; i < piece.to; i++) {
        const gl = g.glyphs[i] as Glyph;
        if (keep[i]) {
          if (pending.length === 0) emitCarry();
          pending.push(gl.code);
        } else {
          flush();
          addAdjust(gl.gap);
        }
      }
    }
    flush();
    emitCarry();
    const text = `[${list.join(' ')}]`;
    if (op.op === 'TJ') {
      const array = op.args[0];
      if (!array || array.t !== 'arr') throw refuse('a text operation under the area is not written in a form that can be changed');
      edits.push({ streamIndex: run.streamIndex, s: array.s, e: array.e, text });
    } else edits.push({ streamIndex: run.streamIndex, s: op.s, e: op.e, text: `${text} TJ` });
    planned.push({ run, text: remaining });
  }

  // Pictures, shapes and groups of drawing.
  let objects: PageObject[];
  try {
    const read = readPageObjects(ctx, leaf, streams);
    if (read.truncated) throw new Error('truncated');
    objects = read.objects;
  } catch {
    throw refuse('the pictures and shapes on the page could not be read safely');
  }
  const resources = privatePageResources(ctx, leaf);
  const xobjects = privateSubDict(ctx, resources, 'XObject');
  const masked = new Map<string, PDFRef>();
  for (const object of objects) {
    const hits = areas.filter((r) => touches(object.box, r));
    if (hits.length === 0) continue;
    const whole = hits.some((r) => inside(object.box, r, 0.5));
    if (object.kind === 'form') {
      if (!whole) throw refuse('a group of drawing (a form object) overlaps the area and may hold text or pictures; redaction of part of such a group is not supported yet');
      edits.push({ streamIndex: object.streamIndex, s: object.s, e: object.e, text: '' });
      outcome.shapes++;
      continue;
    }
    if (object.kind === 'path') {
      if (whole) {
        edits.push({ streamIndex: object.streamIndex, s: object.s, e: object.e, text: '' });
        outcome.shapes++;
      } else if (object.lastOp - object.firstOp + 1 > 8) {
        // A complicated shape that is only partly covered could be text turned into outlines: its covered part would stay in the file.
        throw refuse('a detailed drawing (possibly text converted to outlines) lies partly under the area; its hidden part would stay in the file. Mark the whole drawing or leave it out');
      }
      continue;
    }
    if (whole) {
      edits.push({ streamIndex: object.streamIndex, s: object.s, e: object.e, text: '' });
      outcome.images++;
      continue;
    }
    // A picture that is only partly under an area: black out its pixels there in a copy of the picture.
    const op = object.kind === 'image' ? session.ops(object.streamIndex)[object.lastOp] : undefined;
    const nameToken = op?.args[0];
    const entry = object.resource !== null ? xobjects.get(N(object.resource)) : undefined;
    const decoded = object.kind === 'image' ? decodeImage(ctx, entry) : null;
    if (decoded && op && nameToken?.t === 'name') {
      const key = `${object.resource}|${hits.map((h) => [h.x0, h.y0, h.x1, h.y1].map(fmt).join(',')).join(';')}`;
      let ref = masked.get(key);
      if (!ref) {
        const data = new Uint8Array(decoded.data);
        for (const r of hits) {
          const p = pixelRect(object, r, decoded.width, decoded.height);
          if (!p) continue;
          for (let row = p.r0; row < p.r1; row++) data.fill(0, (row * decoded.width + p.c0) * decoded.components, (row * decoded.width + p.c1) * decoded.components);
        }
        const dict: Record<string, PDFObject> = {};
        for (const [k, v] of decoded.stream.dict.entries()) if (k !== N('Filter') && k !== N('DecodeParms') && k !== N('Length') && k !== N('DL')) dict[k.decodeText()] = v;
        ref = ctx.register(ctx.flateStream(data, dict as never));
        masked.set(key, ref);
      }
      const name = freshName(xobjects, 'PWRd');
      xobjects.set(name, ref);
      edits.push({ streamIndex: object.streamIndex, s: nameToken.s, e: nameToken.e, text: `/${name.decodeText()}` });
      outcome.images++;
    } else {
      // Not a picture this code can change pixel by pixel (JPEG, indexed colour, masks, inline images): it goes whole and its place is painted.
      edits.push({ streamIndex: object.streamIndex, s: object.s, e: object.e, text: '' });
      filled.push(object.box);
      outcome.images++;
      warnings.push({ code: 'redact-picture-removed', message: 'A picture that is stored in a way that cannot be blacked out pixel by pixel was removed completely and its place painted over.' });
    }
  }

  // Comments, links and other annotations under the area go; a form field under it stops the redaction.
  const annots = arrayOf(ctx, leaf.get(N('Annots')));
  if (annots) {
    const keep: PDFObject[] = [];
    for (const entry of items(annots)) {
      const annot = dictOf(ctx, entry);
      const rect = items(arrayOf(ctx, annot?.get(N('Rect')))).map((v) => numberOf(ctx, v) ?? 0);
      if (!annot || rect.length !== 4) {
        keep.push(entry);
        continue;
      }
      const box = { x0: Math.min(rect[0] as number, rect[2] as number), y0: Math.min(rect[1] as number, rect[3] as number), x1: Math.max(rect[0] as number, rect[2] as number), y1: Math.max(rect[1] as number, rect[3] as number) };
      if (!areas.some((r) => touches(box, r))) {
        keep.push(entry);
        continue;
      }
      if (nameOf(ctx, annot.get(N('Subtype')))?.decodeText() === 'Widget') throw refuse('a form field lies under the area; flatten or remove the field first');
      outcome.annotations++;
    }
    if (outcome.annotations > 0) {
      if (keep.length > 0) leaf.set(N('Annots'), ctx.obj(keep));
      else leaf.delete(N('Annots'));
    }
  }

  // Write: all changes to the content together, proved by reading the page back.
  const check = session.commit(planned, edits);
  void check;
  // Comments inside the content stream can quote what was removed: the page content is rewritten as its operations alone.
  {
    const changed = new Map<number, Uint8Array>();
    const streams = pageContentStreams(ctx, leaf);
    streams.forEach((stream, index) => {
      const clean = stripContentComments(stream.bytes);
      if (clean && clean.length !== stream.bytes.length && new TextDecoder('latin1').decode(stream.bytes).includes('%')) changed.set(index, clean);
    });
    if (changed.size > 0) writeContentStreams(ctx, leaf, streams, changed);
  }
  // A picture nothing draws any more must not stay in the file under its resource name.
  const nowStreams = pageContentStreams(ctx, leaf);
  for (const object of objects) {
    if (object.resource !== null && xobjects.has(N(object.resource)) && !xobjectStillUsed(nowStreams, object.resource)) xobjects.delete(N(object.resource));
  }
  // Pictures and forms in the page's resources that its content never draws are hidden copies (for example a picture an earlier
  // editor "deleted" by no longer drawing it): they stay in the file otherwise. They show nothing, so dropping them changes no
  // page. Left alone when a drawn form has no resources of its own (it would then use the page's).
  {
    const drawn = new Set<string>();
    for (const stream of nowStreams) for (const op of parseContent(stream.bytes)) if (op.op === 'Do' && op.args[0]?.t === 'name') drawn.add(op.args[0].v);
    let inherits = false;
    for (const name of drawn) {
      const x = resolve(ctx, xobjects.get(N(name)));
      if (x instanceof PDFRawStream && nameOf(ctx, x.dict.get(N('Subtype')))?.decodeText() === 'Form' && !x.dict.has(N('Resources'))) inherits = true;
    }
    if (!inherits) for (const key of [...xobjects.keys()]) if (!drawn.has(key.decodeText())) xobjects.delete(key);
  }
  // A pattern or shading nothing paints with any more (the shape that used it was removed) stays in the file otherwise, and a
  // tiling pattern is a small page of its own that can hold text.
  for (const category of ['Pattern', 'Shading']) {
    if (!dictOf(ctx, resources.get(N(category)))) continue;
    const sub = privateSubDict(ctx, resources, category);
    for (const key of sub.keys()) if (!resourceNameStillUsed(nowStreams, key.decodeText())) sub.delete(key);
  }
  // A soft mask is a group of drawing of its own: if it holds text or pictures they would stay in the file under the marked area.
  const states = dictOf(ctx, resources.get(N('ExtGState')));
  if (states) {
    for (const [, entry] of states.entries()) {
      const mask = dictOf(ctx, dictOf(ctx, entry)?.get(N('SMask')));
      const group = resolve(ctx, mask?.get(N('G')));
      if (!(group instanceof PDFRawStream)) continue;
      let ops: string[] = [];
      try {
        ops = parseContent(decodePDFRawStream(group).decode()).map((o) => o.op);
      } catch {
        throw refuse('a soft mask used on the page could not be read, so what it draws under the area cannot be removed');
      }
      if (ops.some((o) => ['Tj', 'TJ', "'", '"', 'Do', 'BI'].includes(o))) throw refuse('a soft mask that contains text or pictures is used on this page; what it draws under the area would stay in the file');
    }
  }
  // A tiling pattern that is still painted and holds text or pictures could hide them under a shape that is only partly marked.
  const patterns = dictOf(ctx, resources.get(N('Pattern')));
  if (patterns) {
    for (const [, entry] of patterns.entries()) {
      const pattern = resolve(ctx, entry);
      if (!(pattern instanceof PDFRawStream) || numberOf(ctx, pattern.dict.get(N('PatternType'))) !== 1) continue;
      let ops: string[] = [];
      try {
        ops = parseContent(decodePDFRawStream(pattern).decode()).map((o) => o.op);
      } catch {
        throw refuse('a pattern used on the page could not be read, so what it draws under the area cannot be removed');
      }
      if (ops.some((o) => ['Tj', 'TJ', "'", '"', 'Do', 'BI', 'sh'].includes(o))) throw refuse('a pattern that contains text or pictures is used on this page; what it draws under the area would stay in the file');
    }
  }
  // Painted rectangles, over everything else.
  const rects = filled.map((b) => `${fmt(b.x0)} ${fmt(b.y0)} ${fmt(b.x1 - b.x0)} ${fmt(b.y1 - b.y0)} re`).join('\n');
  const paint = `q\n${fmt(request.color.r)} ${fmt(request.color.g)} ${fmt(request.color.b)} rg\n${rects}\nf\nQ\n`;
  const contents = leaf.get(N('Contents'));
  const resolved = contents === undefined ? undefined : ctx.lookup(contents);
  const existing: PDFObject[] = [];
  if (resolved instanceof PDFArray) existing.push(...items(resolved));
  else if (contents !== undefined) existing.push(contents);
  leaf.set(N('Contents'), ctx.obj([ctx.register(ctx.stream(new TextEncoder().encode('q\n'))), ...existing, ctx.register(ctx.stream(new TextEncoder().encode('\nQ\n'))), ctx.register(ctx.stream(new TextEncoder().encode(paint)))]));
  leaf.delete(N('Thumb'));
  void writeContentStreams;
  void multiply;
  void refKey;
  void replaceRanges;

  // Proof: nothing readable is left under any area.
  const after = new TextEditSession(doc, leaf);
  for (const run of after.page.runs) {
    if (!areas.some((r) => touches(run.box, r))) continue;
    const op = after.ops(run.streamIndex)[run.opIndex];
    const g = op ? glyphsOfRun(run, op) : null;
    if (!g) {
      if (run.text.trim() === '') continue;
      throw refuse('the page could not be checked after redaction, so nothing was changed');
    }
    if (g.glyphs.some((gl) => hit(gl, areas))) throw refuse('text under the area could not be removed, so nothing was changed');
  }
  if (lineAdvanceWarning) warnings.push({ code: 'redact-line-removed', message: 'Some text was set with a command that moves to a new line first; those lines were removed whole, and text that followed them may have moved.' });
  return outcome;
}

export interface FontResidue {
  font: string;
  characters: string;
  /** Font object key, the codes that carry the residue and the codes remaining text still shows (for scrubbing). */
  key: string;
  codes: Map<number, string>;
  /** The codes that must be dealt with; the others (the rest of an alphabet nobody uses any more) go as far as they can. */
  must: ReadonlySet<number>;
  shown: ReadonlySet<number>;
  /** Why the font program must not be rewritten (something other than page text may still draw with it), or null. */
  locked: string | null;
}

/**
 * Characters that were removed from text set in an embedded font and are shown nowhere else in the document with that font.
 * The font file (and its ToUnicode map) still holds their shapes, which says what the removed text contained. Shown text is
 * looked for on every page, so a character that only a form or an annotation uses is reported too: more refusals, never fewer.
 */
export function fontResidue(doc: PDFDocument, removed: Map<string, { name: string; chars: Map<number, string> }>): FontResidue[] {
  if (removed.size === 0) return [];
  const stillShown = new Map<string, Set<number>>();
  for (const page of doc.getPages()) {
    let session: TextEditSession;
    try {
      session = new TextEditSession(doc, page.node);
    } catch {
      continue;
    }
    for (const run of session.page.runs) {
      if (!run.font.embedded) continue;
      const key = run.font.ref ?? `direct:${run.font.baseFont}`;
      const set = stillShown.get(key) ?? new Set<number>();
      for (const code of run.codes) set.add(code);
      stillShown.set(key, set);
    }
  }
  // Text drawn by form XObjects (letterheads, annotation appearances) and tiling patterns counts as shown too, wherever they are
  // reached from. A drawing that has no resources of its own, and the fonts the form-filling defaults name, cannot be traced to
  // exact characters: their fonts are locked (never rewritten).
  const ctx = doc.context;
  let untraceable = false;
  const locked = new Map<string, string>();
  for (const [, obj] of ctx.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFRawStream)) continue;
    const kind = nameOf(ctx, obj.dict.get(N('Subtype')))?.decodeText();
    const pattern = numberOf(ctx, obj.dict.get(N('PatternType'))) === 1;
    if (kind !== 'Form' && !pattern) continue;
    let bytes: Uint8Array;
    try {
      bytes = decodePDFRawStream(obj).decode();
    } catch {
      untraceable = true;
      continue;
    }
    if (!dictOf(ctx, obj.dict.get(N('Resources')))) {
      if (/\bTf\b/.test(new TextDecoder('latin1').decode(bytes))) untraceable = true;
      continue;
    }
    try {
      for (const run of readPageText(ctx, obj.dict, [{ ref: null, bytes }]).runs) {
        if (!run.font.embedded) continue;
        const key = run.font.ref ?? `direct:${run.font.baseFont}`;
        const set = stillShown.get(key) ?? new Set<number>();
        for (const code of run.codes) set.add(code);
        stillShown.set(key, set);
      }
    } catch {
      untraceable = true;
    }
  }
  const acro = dictOf(ctx, dictOf(ctx, ctx.trailerInfo.Root)?.get(N('AcroForm')));
  const defaults = dictOf(ctx, dictOf(ctx, acro?.get(N('DR')))?.get(N('Font')));
  if (defaults) for (const [, v] of defaults.entries()) if (v instanceof PDFRef) locked.set(refKey(v), 'the font is also named by the form-filling defaults, which may draw with any of its characters');
  const out: FontResidue[] = [];
  for (const [key, entry] of removed) {
    const shown = stillShown.get(key);
    let pairs = [...entry.chars].filter(([code, ch]) => ch.trim() !== '' && !shown?.has(code));
    // a typeface put in here has whole alphabets: a letter says nothing while its alphabet is still in use, and goes with it otherwise
    const own = pairs.length > 0 ? tellingLetters(ctx, key) : null;
    let must = new Set(pairs.map(([code]) => code));
    if (own) {
      const inUse = new Set([...(shown ?? [])].map((code) => own.all.get(code)).filter((ch) => ch !== undefined && own.isTelling(ch)).map((ch) => own.groupOf(ch as string)));
      const gone = new Set(pairs.filter(([, ch]) => own.isTelling(ch) && !inUse.has(own.groupOf(ch))).map(([, ch]) => own.groupOf(ch)));
      must = new Set(pairs.filter(([, ch]) => own.isTelling(ch) && gone.has(own.groupOf(ch))).map(([code]) => code));
      pairs = [...own.all].filter(([, ch]) => own.isTelling(ch) && gone.has(own.groupOf(ch)));
    }
    const chars = pairs.map(([, ch]) => ch);
    if (chars.length > 0) out.push({ font: entry.name.replace(/^[A-Z]{6}\+/, ''), characters: [...new Set(chars)].join(''), key, codes: new Map(pairs), must, shown: shown ?? new Set<number>(), locked: untraceable ? 'a drawing without resources of its own may use any character of it' : (locked.get(key) ?? null) });
  }
  return out;
}
