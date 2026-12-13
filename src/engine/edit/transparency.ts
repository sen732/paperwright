/**
 * Transparency flattening that keeps what it can.
 *
 * Transparent painting (opacity below 100 %, blend modes, soft masks, pictures with a soft mask, drawing groups that use any of
 * these) is found in each page's content. Where it is found, the page *as drawn up to that point* is rendered (by a renderer
 * the caller supplies: the application's own, or poppler in tests), and that picture takes the transparent painting's place.
 * Everything else stays as it was: text and shapes that are opaque stay vector and searchable; the text of a translucent mark
 * stays in the page as invisible text (so it can still be found, but not selected visibly); the transparency entries of the
 * graphics states are removed so nothing transparent is left in the page content.
 *
 * What it costs, always reported: inside each flattened region everything that was painted so far is now pixels at the chosen
 * resolution (the vector copies stay underneath, covered); drawings that were flattened lose their searchable text; colours in
 * the region become device RGB; annotation appearances are not flattened (counted and reported). Nothing here claims PDF/A,
 * PDF/X or any other conformance.
 */

import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, decodePDFRawStream, type PDFContext, type PDFObject } from 'pdf-lib';
import { PaperwrightError } from '../../shared/errors';
import { multiply, pageContentStreams, readPageText, type ContentStream, type Matrix } from '../content/text-runs';
import { invert } from '../content/objects';
import { parseContent, replaceRanges, type Op, type Token } from '../content/tokenizer';
import { freshName, privatePageResources, privateSubDict, resourceNameStillUsed, xobjectStillUsed, writeContentStreams } from './content-write';
import { visibleBox } from './page-boxes';
import { N, arrayOf, dictOf, items, nameOf, numberOf, refKey, resolve } from './pdf-objects';
import { pruneUnreachable } from './structure';

export type PaintKind = 'path' | 'text' | 'image' | 'inline-image' | 'form' | 'shading';

export interface TransparentPaint {
  kind: PaintKind;
  /** The operation that paints it. */
  streamIndex: number;
  opIndex: number;
  s: number;
  e: number;
  /** For text: the text object's end (the picture goes after it). For the others the same operation. */
  endStream: number;
  endOpIndex: number;
  endE: number;
  /** Bounds in the page's own coordinates. Deliberately generous: a region too large is correct, one too small is not. */
  box: { x0: number; y0: number; x1: number; y1: number };
  reasons: string[];
  /** Text rendering mode in force (text only) and the matrix in force where the picture will go. */
  textMode: number;
  ctmAtEnd: Matrix;
}

export interface FlattenRegion {
  id: string;
  page: number;
  /** In the page's own coordinates, snapped to the pixel grid. */
  box: { x0: number; y0: number; x1: number; y1: number };
  width: number;
  height: number;
  /** The resolution used (lower than asked when the region would be too large). */
  dpi: number;
  paints: number;
  reasons: string[];
  insertStream: number;
  insertAt: number;
  ctmAtInsert: Matrix;
  /** Index of the last paint of the region in its stream (the vector copy is cut after it for rendering). */
  cutStream: number;
  cutAt: number;
}

export interface PageTransparency {
  page: number;
  paints: TransparentPaint[];
  regions: FlattenRegion[];
  /** Why this page is left as it is, when it is. */
  refusal: string | null;
  /** Operations in the page content that set transparency (kept for rewriting). */
  stateOps: Array<{ streamIndex: number; s: number; e: number; name: string }>;
  /** Paint operations that are NOT transparent (they stay as they are), with their generous bounds: what can end up under a flattened picture. */
  opaque: Array<{ kind: PaintKind; streamIndex: number; e: number; box: TransparentPaint['box'] }>;
}

export interface TransparencyReport {
  pages: PageTransparency[];
  /** Annotations whose appearance or own settings are transparent: not flattened. */
  annotations: Array<{ page: number; count: number }>;
  messages: string[];
}

export interface FlattenJob {
  id: string;
  page: number;
  dpi: number;
  width: number;
  height: number;
  /** A one-page PDF (box = the region, no rotation, no annotations, content cut after the region's last transparent paint). */
  bytes: Uint8Array;
}

export interface FlattenRaster {
  id: string;
  width: number;
  height: number;
  /** width × height × 3, device RGB, top row first. */
  rgb: Uint8Array;
}

const MAX_PAINTS = 4000;
const MAX_REGIONS_PER_PAGE = 8;
const MAX_PIXELS = 24_000_000;
const MIN_DPI = 36;

function refuse(detail: string): PaperwrightError {
  return new PaperwrightError('edit-invalid-selection', `Transparency cannot be flattened here: ${detail}.`);
}

const num = (t: Token | undefined): number => (t && t.t === 'num' ? t.v : 0);
const apply = (m: Matrix, x: number, y: number): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
const boxOf = (pts: Array<[number, number]>): TransparentPaint['box'] => ({ x0: Math.min(...pts.map((p) => p[0])), y0: Math.min(...pts.map((p) => p[1])), x1: Math.max(...pts.map((p) => p[0])), y1: Math.max(...pts.map((p) => p[1])) });
const grow = (b: TransparentPaint['box'], by: number): TransparentPaint['box'] => ({ x0: b.x0 - by, y0: b.y0 - by, x1: b.x1 + by, y1: b.y1 + by });
const overlaps = (a: TransparentPaint['box'], b: TransparentPaint['box']): boolean => a.x0 <= b.x1 && b.x0 <= a.x1 && a.y0 <= b.y1 && b.y0 <= a.y1;
const PATH_BUILD = new Set(['m', 'l', 'c', 'v', 'y', 'h', 're']);
const FILL = new Set(['f', 'F', 'f*', 'B', 'B*', 'b', 'b*']);
const STROKE = new Set(['S', 's', 'B', 'B*', 'b', 'b*']);
const SHOW = new Set(['Tj', 'TJ', "'", '"']);

// ---------------------------------------------------------------------------------------------------------------------
// What counts as transparent

/** True when the graphics state dictionary sets opacity, a blend mode or a soft mask. */
function stateIsTransparent(ctx: PDFContext, g: PDFDict | undefined): boolean {
  if (!g) return false;
  for (const key of ['ca', 'CA']) {
    const v = numberOf(ctx, g.get(N(key)));
    if (v !== undefined && v < 1) return true;
  }
  const mask = resolve(ctx, g.get(N('SMask')));
  if (mask !== undefined && !(mask instanceof PDFName && mask.decodeText() === 'None')) return true;
  const bm = resolve(ctx, g.get(N('BM')));
  const mode = bm instanceof PDFName ? bm.decodeText() : bm instanceof PDFArray ? nameOf(ctx, items(bm)[0])?.decodeText() : undefined;
  return mode !== undefined && mode !== 'Normal' && mode !== 'Compatible';
}

const TRANSPARENT_KEYS = ['ca', 'CA', 'BM', 'SMask', 'AIS', 'TK'];

/** True when anything reachable from these resources paints transparently. */
function resourcesUseTransparency(ctx: PDFContext, resources: PDFDict | undefined, memo: Map<string, boolean>, depth = 0): boolean {
  if (!resources || depth > 8) return false;
  const gs = dictOf(ctx, resources.get(N('ExtGState')));
  if (gs) for (const [, v] of gs.entries()) if (stateIsTransparent(ctx, dictOf(ctx, v))) return true;
  const check = (entry: PDFObject | undefined, key: string): boolean => {
    const cached = entry && 'objectNumber' in entry ? memo.get(refKey(entry as never)) : undefined;
    if (cached !== undefined) return cached;
    if (entry && 'objectNumber' in entry) memo.set(refKey(entry as never), false); // cycles count as no
    const object = resolve(ctx, entry);
    const dict = dictOf(ctx, object);
    let result = false;
    if (dict) {
      if (key === 'XObject') {
        const subtype = nameOf(ctx, dict.get(N('Subtype')))?.decodeText();
        if (subtype === 'Image') result = dict.has(N('SMask')) || dict.get(N('SMaskInData')) !== undefined && (numberOf(ctx, dict.get(N('SMaskInData'))) ?? 0) > 0;
        else if (subtype === 'Form') result = resourcesUseTransparency(ctx, dictOf(ctx, dict.get(N('Resources'))), memo, depth + 1);
      } else if (key === 'Pattern') {
        result = stateIsTransparent(ctx, dictOf(ctx, dict.get(N('ExtGState')))) || (dict.has(N('ExtGState')) && stateIsTransparent(ctx, dictOf(ctx, dict.get(N('ExtGState'))))) || resourcesUseTransparency(ctx, dictOf(ctx, dict.get(N('Resources'))), memo, depth + 1);
        const eg = dictOf(ctx, dict.get(N('ExtGState')));
        if (eg && stateIsTransparent(ctx, eg)) result = true;
      } else if (key === 'Font') {
        result = resourcesUseTransparency(ctx, dictOf(ctx, dict.get(N('Resources'))), memo, depth + 1);
      }
    }
    if (entry && 'objectNumber' in entry) memo.set(refKey(entry as never), result);
    return result;
  };
  for (const key of ['XObject', 'Pattern', 'Font']) {
    const sub = dictOf(ctx, resources.get(N(key)));
    if (sub) for (const [, v] of sub.entries()) if (check(v, key)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------------------------------------------------
// Reading a page

interface GState {
  ctm: Matrix;
  lineWidth: number;
  fillAlpha: boolean;
  strokeAlpha: boolean;
  /** A soft mask is in force; a blend mode other than Normal is in force. */
  smask: boolean;
  blend: boolean;
  tr: number;
}

function scanPage(doc: PDFDocument, pageIndex: number, memo: Map<string, boolean>): PageTransparency {
  const ctx = doc.context;
  const leaf = doc.getPages()[pageIndex]?.node as PDFDict;
  const result: PageTransparency = { page: pageIndex, paints: [], regions: [], refusal: null, stateOps: [], opaque: [] };
  let streams: ContentStream[];
  try {
    streams = pageContentStreams(ctx, leaf);
  } catch {
    result.refusal = 'the page content could not be read';
    return result;
  }
  const resources = dictOf(ctx, leaf.get(N('Resources')));
  const gstates = dictOf(ctx, resources?.get(N('ExtGState')));
  const xobjects = dictOf(ctx, resources?.get(N('XObject')));
  const patterns = dictOf(ctx, resources?.get(N('Pattern')));
  const runs = new Map<string, ReturnType<typeof readPageText>['runs'][number]>();
  try {
    for (const r of readPageText(ctx, leaf, streams).runs) runs.set(`${r.streamIndex}:${r.opIndex}`, r);
  } catch {
    // text positions unavailable: text paints will use the page box below
  }
  const page = visibleBox(ctx, leaf).crop;
  const pageBox = { x0: page.x0, y0: page.y0, x1: page.x1, y1: page.y1 };
  let g: GState = { ctm: [1, 0, 0, 1, 0, 0], lineWidth: 1, fillAlpha: false, strokeAlpha: false, smask: false, blend: false, tr: 0 };
  const stack: GState[] = [];
  let points: Array<[number, number]> = [];
  let patternFill = false;
  let patternTransparent = false;
  const pending: Array<{ paint: Omit<TransparentPaint, 'endStream' | 'endOpIndex' | 'endE' | 'ctmAtEnd'>; text: boolean; ctm: Matrix; end?: { streamIndex: number; opIndex: number; e: number; ctm: Matrix } }> = [];
  let bad: string | null = null;

  const reasonsOf = (fill: boolean, stroke: boolean): string[] => {
    const out: string[] = [];
    if ((fill && g.fillAlpha) || (stroke && g.strokeAlpha)) out.push('opacity below 100 %');
    if (g.smask) out.push('soft mask');
    if (g.blend) out.push('blend mode');
    if (patternFill && fill && patternTransparent) out.push('transparent pattern');
    return out;
  };

  streams.forEach((stream, streamIndex) => {
    let ops: Op[];
    try {
      ops = parseContent(stream.bytes);
    } catch {
      bad = 'the page content could not be read';
      return;
    }
    ops.forEach((op, opIndex) => {
      const a = op.args;
      if (PATH_BUILD.has(op.op)) {
        const nums = a.map(num);
        if (op.op === 're' && nums.length === 4) {
          const [x, y, w, h] = nums as [number, number, number, number];
          points.push(apply(g.ctm, x, y), apply(g.ctm, x + w, y), apply(g.ctm, x + w, y + h), apply(g.ctm, x, y + h));
        } else if (op.op !== 'h') for (let i = 0; i + 1 < nums.length; i += 2) points.push(apply(g.ctm, nums[i] as number, nums[i + 1] as number));
        return;
      }
      const record = (kind: PaintKind, box: TransparentPaint['box'], reasons: string[], textMode = 0): void => {
        if (reasons.length === 0) {
          if (result.opaque.length < 50_000) result.opaque.push({ kind, streamIndex, e: op.e, box });
          return;
        }
        if (result.paints.length + pending.length >= MAX_PAINTS) {
          bad = 'the page has too many transparent objects';
          return;
        }
        pending.push({ text: kind === 'text', ctm: g.ctm, paint: { kind, streamIndex, opIndex, s: op.s, e: op.e, box, reasons, textMode } });
      };
      switch (op.op) {
        case 'q':
          stack.push({ ...g });
          break;
        case 'Q': {
          const top = stack.pop();
          if (!top) bad = 'the drawing instructions restore a state that was never saved';
          else g = top;
          break;
        }
        case 'cm':
          if (a.length === 6) g = { ...g, ctm: multiply(a.map(num) as Matrix, g.ctm) };
          break;
        case 'w':
          g = { ...g, lineWidth: num(a[0]) };
          break;
        case 'gs': {
          const name = a[0]?.t === 'name' ? a[0].v : '';
          const dict = dictOf(ctx, gstates?.get(N(name)));
          if (dict) {
            const ca = numberOf(ctx, dict.get(N('ca')));
            const CA = numberOf(ctx, dict.get(N('CA')));
            const mask = resolve(ctx, dict.get(N('SMask')));
            const bm = resolve(ctx, dict.get(N('BM')));
            const next = { ...g };
            if (ca !== undefined) next.fillAlpha = ca < 1;
            if (CA !== undefined) next.strokeAlpha = CA < 1;
            if (mask !== undefined) next.smask = !(mask instanceof PDFName && mask.decodeText() === 'None');
            if (bm !== undefined) {
              const mode = bm instanceof PDFName ? bm.decodeText() : bm instanceof PDFArray ? nameOf(ctx, items(bm)[0])?.decodeText() : undefined;
              next.blend = mode !== undefined && mode !== 'Normal' && mode !== 'Compatible';
            }
            g = next;
            if (TRANSPARENT_KEYS.some((k) => dict.has(N(k)))) result.stateOps.push({ streamIndex, s: op.s, e: op.e, name });
          }
          break;
        }
        case 'cs':
        case 'CS':
          break;
        case 'scn':
        case 'sc': {
          const last = a[a.length - 1];
          patternFill = last?.t === 'name';
          patternTransparent = false;
          if (last?.t === 'name') {
            const p = patterns?.get(N(last.v));
            const dict = dictOf(ctx, p);
            if (dict) {
              const eg = dictOf(ctx, dict.get(N('ExtGState')));
              patternTransparent = stateIsTransparent(ctx, eg) || resourcesUseTransparency(ctx, dictOf(ctx, dict.get(N('Resources'))), memo);
            }
          }
          break;
        }
        case 'g':
        case 'rg':
        case 'k':
          patternFill = false;
          break;
        case 'ET': {
          // the picture of any translucent text of this block goes after the block
          for (const p of pending) if (p.text && !p.end) p.end = { streamIndex, opIndex, e: op.e, ctm: g.ctm };
          break;
        }
        case 'Tr':
          g = { ...g, tr: num(a[0]) };
          break;
        case 'n':
          points = [];
          break;
        case 'sh': {
          const reasons = reasonsOf(true, false);
          record('shading', pageBox, reasons);
          break;
        }
        case 'BI': {
          record('inline-image', boxOf([apply(g.ctm, 0, 0), apply(g.ctm, 1, 0), apply(g.ctm, 1, 1), apply(g.ctm, 0, 1)]), reasonsOf(true, false));
          break;
        }
        case 'Do': {
          const name = a[0]?.t === 'name' ? a[0].v : '';
          const target = xobjects?.get(N(name));
          const dict = dictOf(ctx, target);
          const subtype = nameOf(ctx, dict?.get(N('Subtype')))?.decodeText();
          const reasons = reasonsOf(true, false);
          if (subtype === 'Image') {
            if (dict && (dict.has(N('SMask')) || (numberOf(ctx, dict.get(N('SMaskInData'))) ?? 0) > 0)) reasons.push('picture with a soft mask');
            record('image', boxOf([apply(g.ctm, 0, 0), apply(g.ctm, 1, 0), apply(g.ctm, 1, 1), apply(g.ctm, 0, 1)]), reasons);
          } else if (subtype === 'Form' && dict) {
            if (resourcesUseTransparency(ctx, dictOf(ctx, dict.get(N('Resources'))), memo)) reasons.push('drawing group that uses transparency');
            const bbox = arrayOf(ctx, dict.get(N('BBox')));
            const m = arrayOf(ctx, dict.get(N('Matrix')));
            let box = pageBox;
            if (bbox && items(bbox).length === 4) {
              const b = items(bbox).map((v) => numberOf(ctx, v) ?? 0);
              const fm = (m && items(m).length === 6 ? items(m).map((v) => numberOf(ctx, v) ?? 0) : [1, 0, 0, 1, 0, 0]) as Matrix;
              const full = multiply(fm, g.ctm);
              box = boxOf([apply(full, b[0] as number, b[1] as number), apply(full, b[2] as number, b[1] as number), apply(full, b[2] as number, b[3] as number), apply(full, b[0] as number, b[3] as number)]);
            }
            record('form', box, reasons);
          }
          break;
        }
        default:
          break;
      }
      if (PATH_BUILD.has(op.op)) return;
      if (FILL.has(op.op) || STROKE.has(op.op) || op.op === 'S') {
        const fill = FILL.has(op.op);
        const stroke = STROKE.has(op.op);
        if (points.length > 0) {
          const lw = Math.sqrt(Math.abs(g.ctm[0] * g.ctm[3] - g.ctm[1] * g.ctm[2])) * (g.lineWidth || 1);
          record('path', grow(boxOf(points), stroke ? lw * 10 + 1 : 1), reasonsOf(fill, stroke));
        } else record('path', pageBox, reasonsOf(fill, stroke));
        points = [];
        return;
      }
      if (SHOW.has(op.op)) {
        const mode = g.tr & 3;
        const fill = mode === 0 || mode === 2;
        const stroke = mode === 1 || mode === 2;
        if (mode === 3) return;
        const run = runs.get(`${streamIndex}:${opIndex}`);
        const size = run?.fontSize ?? 12;
        const box = run ? grow(run.box, size * 0.4 + (stroke ? g.lineWidth * 5 : 0)) : pageBox;
        record('text', box, reasonsOf(fill, stroke), g.tr);
      }
    });
  });
  if (bad) {
    result.refusal = bad;
    return result;
  }
  if (stack.length > 0) {
    result.refusal = 'the drawing instructions save states that are never restored';
    return result;
  }
  // close paints: those of a text object end after the object; the others end at their own operation
  for (const p of pending) {
    if (p.paint.kind === 'text') {
      if (!p.end) {
        result.refusal = 'a translucent text object is not closed';
        return result;
      }
      result.paints.push({ ...p.paint, endStream: p.end.streamIndex, endOpIndex: p.end.opIndex, endE: p.end.e, ctmAtEnd: p.end.ctm });
    } else result.paints.push({ ...p.paint, endStream: p.paint.streamIndex, endOpIndex: p.paint.opIndex, endE: p.paint.e, ctmAtEnd: p.ctm });
  }
  return result;
}

// ---------------------------------------------------------------------------------------------------------------------
// Planning: which regions replace which paints

function planPage(doc: PDFDocument, pageIndex: number, dpi: number, memo: Map<string, boolean>): PageTransparency {
  const scan = scanPage(doc, pageIndex, memo);
  if (scan.refusal || scan.paints.length === 0) return scan;
  const ctx = doc.context;
  const leaf = doc.getPages()[pageIndex]?.node as PDFDict;
  if (numberOf(ctx, leaf.get(N('UserUnit'))) !== undefined && numberOf(ctx, leaf.get(N('UserUnit'))) !== 1) {
    scan.refusal = 'the page uses a user unit other than 1';
    return scan;
  }
  const crop = visibleBox(ctx, leaf).crop;
  const page = { x0: crop.x0, y0: crop.y0, x1: crop.x1, y1: crop.y1 };
  // clusters: paints whose generous boxes touch end up in one region
  const parent = scan.paints.map((_, i) => i);
  const find = (i: number): number => ((parent[i] as number) === i ? i : ((parent[i] = find(parent[i] as number)), parent[i] as number));
  for (let i = 0; i < scan.paints.length; i++) for (let j = i + 1; j < scan.paints.length; j++) if (overlaps(grow((scan.paints[i] as TransparentPaint).box, 1), (scan.paints[j] as TransparentPaint).box)) parent[find(j)] = find(i);
  let groups = new Map<number, TransparentPaint[]>();
  scan.paints.forEach((paint, i) => groups.set(find(i), [...(groups.get(find(i)) ?? []), paint]));
  if (groups.size > MAX_REGIONS_PER_PAGE) groups = new Map([[0, scan.paints]]);
  let n = 0;
  for (const paints of groups.values()) {
    let x0 = Math.min(...paints.map((p) => p.box.x0));
    let y0 = Math.min(...paints.map((p) => p.box.y0));
    let x1 = Math.max(...paints.map((p) => p.box.x1));
    let y1 = Math.max(...paints.map((p) => p.box.y1));
    x0 = Math.max(x0 - 0.5, page.x0);
    y0 = Math.max(y0 - 0.5, page.y0);
    x1 = Math.min(x1 + 0.5, page.x1);
    y1 = Math.min(y1 + 0.5, page.y1);
    if (!(x1 - x0 > 0.5 && y1 - y0 > 0.5)) {
      // entirely off the visible page: the picture would show nothing, and the paint can simply be made invisible
      x0 = page.x0;
      y0 = page.y0;
      x1 = Math.min(page.x0 + 1, page.x1);
      y1 = Math.min(page.y0 + 1, page.y1);
    }
    let useDpi = Math.max(MIN_DPI, Math.floor(dpi));
    while (useDpi > MIN_DPI && ((x1 - x0) * useDpi / 72) * ((y1 - y0) * useDpi / 72) > MAX_PIXELS) useDpi = Math.max(MIN_DPI, Math.floor(useDpi * 0.9));
    const k = useDpi / 72;
    // snap to the pixel grid of the page as a viewer draws it: from the top left corner of the visible page
    const gx = (v: number, up: boolean): number => page.x0 + (up ? Math.ceil((v - page.x0) * k - 1e-6) : Math.floor((v - page.x0) * k + 1e-6)) / k;
    const gy = (v: number, up: boolean): number => page.y1 - (up ? Math.floor((page.y1 - v) * k + 1e-6) : Math.ceil((page.y1 - v) * k - 1e-6)) / k;
    x0 = gx(x0, false);
    x1 = gx(x1, true);
    y1 = gy(y1, true);
    y0 = gy(y0, false);
    const last = paints.reduce((a, b) => (b.endStream > a.endStream || (b.endStream === a.endStream && b.endOpIndex > a.endOpIndex) ? b : a));
    if (!invert(last.ctmAtEnd)) {
      scan.refusal = 'the drawing state where the picture would go cannot be reversed';
      scan.regions = [];
      return scan;
    }
    scan.regions.push({
      id: `p${pageIndex}r${n++}`,
      page: pageIndex,
      box: { x0, y0, x1, y1 },
      width: Math.max(1, Math.round((x1 - x0) * k)),
      height: Math.max(1, Math.round((y1 - y0) * k)),
      dpi: useDpi,
      paints: paints.length,
      reasons: [...new Set(paints.flatMap((p) => p.reasons))],
      insertStream: last.endStream,
      insertAt: last.endE,
      ctmAtInsert: last.ctmAtEnd,
      cutStream: last.endStream,
      cutAt: last.endE,
    });
  }
  return scan;
}

function annotationTransparency(doc: PDFDocument, memo: Map<string, boolean>): Array<{ page: number; count: number }> {
  const ctx = doc.context;
  const out: Array<{ page: number; count: number }> = [];
  doc.getPages().forEach((page, index) => {
    const annots = arrayOf(ctx, page.node.get(N('Annots')));
    let count = 0;
    for (const entry of items(annots)) {
      const annot = dictOf(ctx, entry);
      if (!annot) continue;
      const ca = numberOf(ctx, annot.get(N('CA')));
      const bm = nameOf(ctx, annot.get(N('BM')))?.decodeText();
      let transparent = (ca !== undefined && ca < 1) || (bm !== undefined && bm !== 'Normal' && bm !== 'Compatible');
      const ap = dictOf(ctx, annot.get(N('AP')));
      const normal = ap ? resolve(ctx, ap.get(N('N'))) : undefined;
      const streams = normal instanceof PDFRawStream ? [normal] : normal instanceof PDFDict ? [...normal.entries()].map(([, v]) => resolve(ctx, v)).filter((v): v is PDFRawStream => v instanceof PDFRawStream) : [];
      for (const s of streams) if (resourcesUseTransparency(ctx, dictOf(ctx, s.dict.get(N('Resources'))), memo)) transparent = true;
      if (transparent) count++;
    }
    if (count > 0) out.push({ page: index, count });
  });
  return out;
}

/** What transparency the pages use and what flattening would do about it. Reads only. */
export function inspectTransparency(doc: PDFDocument, options: { pages: number[] | null; dpi: number }): TransparencyReport {
  const memo = new Map<string, boolean>();
  const count = doc.getPageCount();
  const wanted = options.pages ?? Array.from({ length: count }, (_, i) => i);
  const pages = wanted.map((p) => planPage(doc, p, options.dpi, memo));
  const annotations = annotationTransparency(doc, memo);
  const messages: string[] = [];
  const objects = pages.reduce((n, p) => n + p.paints.length, 0);
  messages.push(objects === 0 ? 'No transparent painting was found in the page content.' : `${objects} transparent object${objects === 1 ? '' : 's'} on ${pages.filter((p) => p.paints.length > 0).length} page${pages.filter((p) => p.paints.length > 0).length === 1 ? '' : 's'}.`);
  for (const p of pages) if (p.refusal) messages.push(`Page ${p.page + 1} is left as it is: ${p.refusal}.`);
  if (annotations.length > 0) messages.push(`Transparent annotations are not flattened (${annotations.map((a) => `page ${a.page + 1}: ${a.count}`).join('; ')}).`);
  return { pages, annotations, messages };
}

/** The one-page documents to render, one per region. */
export async function flattenJobs(doc: PDFDocument, report: TransparencyReport): Promise<FlattenJob[]> {
  const jobs: FlattenJob[] = [];
  for (const page of report.pages) {
    if (page.refusal) continue;
    const leaf = doc.getPages()[page.page]?.node as PDFDict;
    const streams = pageContentStreams(doc.context, leaf);
    for (const region of page.regions) {
      const out = await PDFDocument.create({ updateMetadata: false });
      doc.getPages()[page.page]?.node.normalize();
      const [copy] = await out.copyPages(doc, [page.page]);
      if (!copy) continue;
      out.addPage(copy);
      const ctx = out.context;
      const prefix = streams.slice(0, region.cutStream).map((s) => s.bytes);
      const cut = (streams[region.cutStream] as ContentStream).bytes.subarray(0, region.cutAt);
      const parts = [...prefix, cut];
      const total = parts.reduce((n, p) => n + p.length + 1, 0);
      const joined = new Uint8Array(total);
      let at = 0;
      for (const part of parts) (joined.set(part, at), (at += part.length), (joined[at++] = 10));
      const node = copy.node;
      node.set(N('Contents'), ctx.register(ctx.flateStream(joined)));
      const rect = ctx.obj([region.box.x0, region.box.y0, region.box.x1, region.box.y1]);
      node.set(N('MediaBox'), rect);
      node.set(N('CropBox'), rect);
      for (const key of ['TrimBox', 'BleedBox', 'ArtBox', 'Annots', 'UserUnit', 'Rotate']) node.delete(N(key));
      jobs.push({ id: region.id, page: page.page, dpi: region.dpi, width: region.width, height: region.height, bytes: await out.save({ useObjectStreams: false }) });
    }
  }
  return jobs;
}

// ---------------------------------------------------------------------------------------------------------------------
// Applying

export interface FlattenResult {
  messages: string[];
  changedPages: number[];
  complete: boolean;
}

function sanitizedState(ctx: PDFContext, dict: PDFDict): PDFDict | null {
  const copy = PDFDict.withContext(ctx);
  let kept = 0;
  for (const [key, value] of dict.entries()) {
    const name = key.decodeText();
    if (TRANSPARENT_KEYS.includes(name) || name === 'Type') continue;
    copy.set(key, value);
    kept++;
  }
  return kept === 0 ? null : copy;
}

/** Drops what nothing in the content refers to any more and would still make the page look transparent to a checker. */
function tidyResources(ctx: PDFContext, resources: PDFDict, streams: ReadonlyArray<{ bytes: Uint8Array }>, memo: Map<string, boolean>): boolean {
  let changed = false;
  const gs = dictOf(ctx, resources.get(N('ExtGState')));
  if (gs) {
    const own = privateSubDict(ctx, resources, 'ExtGState');
    for (const [key, value] of own.entries()) {
      if (stateIsTransparent(ctx, dictOf(ctx, value)) && !resourceNameStillUsed(streams, key.decodeText())) (own.delete(key), (changed = true));
    }
  }
  const xo = dictOf(ctx, resources.get(N('XObject')));
  if (xo) {
    const own = privateSubDict(ctx, resources, 'XObject');
    for (const [key, value] of own.entries()) {
      const dict = dictOf(ctx, value);
      if (!dict || xobjectStillUsed(streams, key.decodeText())) continue;
      const subtype = nameOf(ctx, dict.get(N('Subtype')))?.decodeText();
      const transparent = subtype === 'Image' ? dict.has(N('SMask')) : subtype === 'Form' ? resourcesUseTransparency(ctx, dictOf(ctx, dict.get(N('Resources'))), memo) : false;
      if (transparent) (own.delete(key), (changed = true));
    }
  }
  const patterns = dictOf(ctx, resources.get(N('Pattern')));
  if (patterns) {
    const own = privateSubDict(ctx, resources, 'Pattern');
    for (const [key] of own.entries()) if (!resourceNameStillUsed(streams, key.decodeText())) (own.delete(key), (changed = true));
  }
  return changed;
}

/**
 * What stays in the file underneath the pictures. Flattening does not remove anything that was painted before a picture: opaque text,
 * pictures and shapes that overlap a flattened region stay in the page content, covered by the opaque picture laid over them
 * (so they print once, as before, and look the same), but they remain in the file and text among them can still be found and copied.
 * The count is generous: it counts everything whose bounds touch a region, whether or not the picture really hides it.
 */
function concealed(plan: PageTransparency, streamCount: number): string[] {
  void streamCount;
  const kinds = { text: 0, picture: 0, shape: 0 };
  for (const o of plan.opaque) {
    const inside = plan.regions.some((r) => (o.streamIndex < r.cutStream || (o.streamIndex === r.cutStream && o.e <= r.cutAt)) && o.box.x0 < r.box.x1 && o.box.x1 > r.box.x0 && o.box.y0 < r.box.y1 && o.box.y1 > r.box.y0);
    if (!inside) continue;
    if (o.kind === 'text') kinds.text++;
    else if (o.kind === 'path' || o.kind === 'shading') kinds.shape++;
    else kinds.picture++;
  }
  const n = kinds.text + kinds.picture + kinds.shape;
  if (n === 0) return [];
  const parts = [kinds.text ? `${kinds.text} piece${kinds.text === 1 ? '' : 's'} of text` : '', kinds.picture ? `${kinds.picture} picture${kinds.picture === 1 ? '' : 's'} or form${kinds.picture === 1 ? '' : 's'}` : '', kinds.shape ? `${kinds.shape} shape${kinds.shape === 1 ? '' : 's'}` : ''].filter(Boolean);
  return [`Page ${plan.page + 1}: up to ${parts.join(', ')} that overlap${n === 1 ? 's' : ''} a flattened area ${n === 1 ? 'is' : 'are'} still in the file underneath the new picture. ${kinds.text ? 'Text among them can still be found by search and copied. ' : ''}Flattening covers content; it does not remove or sanitize it, and it is not redaction.`];
}

export function flattenTransparency(doc: PDFDocument, options: { pages: number[] | null; dpi: number; rasters: readonly FlattenRaster[] }): FlattenResult {
  const ctx = doc.context;
  const report = inspectTransparency(doc, { pages: options.pages, dpi: options.dpi });
  const messages: string[] = [];
  const changedPages: number[] = [];
  const rasters = new Map(options.rasters.map((r) => [r.id, r]));
  const targets = report.pages.filter((p) => p.paints.length > 0 && !p.refusal);
  if (targets.length === 0) {
    const why = report.pages.find((p) => p.refusal);
    throw refuse(why ? `page ${why.page + 1} cannot be flattened: ${why.refusal}` : 'the selected pages use no transparency');
  }
  for (const page of report.pages) if (page.refusal) messages.push(`Page ${page.page + 1} was not changed: ${page.refusal}.`);
  for (const plan of targets) {
    const leaf = doc.getPages()[plan.page]?.node as PDFDict;
    const streams = pageContentStreams(ctx, leaf);
    const edits = new Map<number, Array<{ s: number; e: number; text: string }>>();
    const add = (stream: number, edit: { s: number; e: number; text: string }): void => {
      if (!edits.has(stream)) edits.set(stream, []);
      (edits.get(stream) as Array<{ s: number; e: number; text: string }>).push(edit);
    };
    for (const region of plan.regions) if (!rasters.has(region.id)) throw refuse(`the picture for region ${region.id} (page ${plan.page + 1}) was not supplied`);
    // the pictures
    const resources = privatePageResources(ctx, leaf);
    const xobjects = privateSubDict(ctx, resources, 'XObject');
    // The pictures are laid down with a clean graphics state: no overprint (an overprinting picture would let the covered content
    // print through on a press or in an overprint preview), no soft mask, no blend mode, full opacity.
    const cleanStates = privateSubDict(ctx, resources, 'ExtGState');
    const cleanName = freshName(cleanStates, 'GsFlatClean');
    cleanStates.set(cleanName, ctx.register(ctx.obj({ Type: 'ExtGState', OP: false, op: false, OPM: 0, SMask: 'None', BM: 'Normal', CA: 1, ca: 1, AIS: false })));
    for (const region of plan.regions) {
      const r = rasters.get(region.id) as FlattenRaster;
      if (!(r.width > 0 && r.height > 0) || r.rgb.length !== r.width * r.height * 3) throw refuse(`the picture for region ${region.id} is malformed`);
      if (Math.abs(r.width - region.width) > 2 || Math.abs(r.height - region.height) > 2) throw refuse(`the picture for region ${region.id} is ${r.width}×${r.height} pixels, not ${region.width}×${region.height}`);
      const image = ctx.register(ctx.flateStream(r.rgb, { Type: 'XObject', Subtype: 'Image', Width: r.width, Height: r.height, ColorSpace: 'DeviceRGB', BitsPerComponent: 8 }));
      const name = freshName(xobjects, 'FlatTr');
      xobjects.set(name, image);
      const inv = invert(region.ctmAtInsert) as Matrix;
      const m = multiply([region.box.x1 - region.box.x0, 0, 0, region.box.y1 - region.box.y0, region.box.x0, region.box.y0], inv);
      add(region.insertStream, { s: region.insertAt, e: region.insertAt, text: `\nq /${cleanName.decodeText()} gs ${m.map((v) => Number(v.toFixed(6))).join(' ')} cm /${name.decodeText()} Do Q\n` });
    }
    // the paints become invisible: text keeps its place and stays findable, the rest is taken out
    const removedXObjects = new Set<string>();
    const ops = streams.map((s) => parseContent(s.bytes));
    for (const paint of plan.paints) {
      const op = (ops[paint.streamIndex] as Op[])[paint.opIndex] as Op;
      if (paint.kind === 'text') {
        const mode = paint.textMode;
        add(paint.streamIndex, { s: paint.s, e: paint.s, text: `${mode >= 4 ? 7 : 3} Tr ` });
        add(paint.streamIndex, { s: paint.e, e: paint.e, text: ` ${mode} Tr` });
      } else if (paint.kind === 'path') add(paint.streamIndex, { s: paint.s, e: paint.e, text: 'n' });
      else {
        add(paint.streamIndex, { s: paint.s, e: paint.e, text: '' });
        if (op.op === 'Do' && op.args[0]?.t === 'name') removedXObjects.add(op.args[0].v);
      }
    }
    // the graphics states lose their transparency
    const gstates = privateSubDict(ctx, resources, 'ExtGState');
    const stateNames = new Set<string>();
    const replacement = new Map<string, string | null>();
    for (const use of plan.stateOps) {
      stateNames.add(use.name);
      if (!replacement.has(use.name)) {
        const dict = dictOf(ctx, gstates.get(N(use.name)));
        const clean = dict ? sanitizedState(ctx, dict) : null;
        if (clean) {
          const fresh = freshName(gstates, 'GsFlat');
          gstates.set(fresh, ctx.register(clean));
          replacement.set(use.name, fresh.decodeText());
        } else replacement.set(use.name, null);
      }
      const to = replacement.get(use.name);
      add(use.streamIndex, { s: use.s, e: use.e, text: to ? `/${to} gs` : '' });
    }
    // write
    const changed = new Map<number, Uint8Array>();
    for (const [index, list] of edits) {
      const stream = streams[index] as ContentStream;
      if (!stream.ref) throw refuse(`page ${plan.page + 1} keeps its content in a form that cannot be rewritten safely`);
      changed.set(index, replaceRanges(stream.bytes, list));
    }
    const rewritten = streams.map((s, i) => ({ bytes: changed.get(i) ?? s.bytes }));
    writeContentStreams(ctx, leaf, streams, changed);
    // tidy the resources that nothing uses any more
    for (const name of removedXObjects) if (!xobjectStillUsed(rewritten, name)) xobjects.delete(N(name));
    tidyResources(ctx, resources, rewritten, new Map());
    changedPages.push(plan.page);
    const px = plan.regions.reduce((n, r) => n + r.width * r.height, 0);
    const reasons = [...new Set(plan.paints.flatMap((p) => p.reasons))].join(', ');
    messages.push(`Page ${plan.page + 1}: ${plan.paints.length} transparent object${plan.paints.length === 1 ? '' : 's'} (${reasons}) now ${plan.regions.length === 1 ? 'a picture' : `${plan.regions.length} pictures`} of ${plan.regions.map((r) => `${r.width}×${r.height} px at ${r.dpi} dpi`).join(', ')} (${(px / 1e6).toFixed(2)} megapixels).`);
    messages.push(...concealed(plan, streams.length));
    const lowered = plan.regions.filter((r) => r.dpi < Math.floor(options.dpi));
    if (lowered.length > 0) messages.push(`Page ${plan.page + 1}: ${lowered.length} region${lowered.length === 1 ? ' was' : 's were'} kept to ${lowered[0]?.dpi} dpi to stay a usable size.`);
  }
  // pages of the selection that paint nothing transparent still carry the graphics states: take those out too
  for (const plan of report.pages) {
    if (plan.paints.length > 0 || plan.refusal) continue;
    const leaf = doc.getPages()[plan.page]?.node as PDFDict;
    const streams = pageContentStreams(ctx, leaf);
    const resources = privatePageResources(ctx, leaf);
    if (tidyResources(ctx, resources, streams, new Map())) changedPages.push(plan.page);
  }
  pruneUnreachable(doc);
  // what is left
  const after = inspectTransparency(doc, { pages: null, dpi: options.dpi });
  const rest = after.pages.filter((p) => p.paints.length > 0 || p.refusal);
  const annots = after.annotations;
  // a page group that only declared transparency has nothing to declare any more
  for (const plan of report.pages) {
    const rescan = after.pages[plan.page];
    if (!rescan || rescan.paints.length > 0 || rescan.refusal) continue;
    const leaf = doc.getPages()[plan.page]?.node as PDFDict;
    const group = dictOf(ctx, leaf.get(N('Group')));
    if (group && nameOf(ctx, group.get(N('S')))?.decodeText() === 'Transparency') leaf.delete(N('Group'));
  }
  const complete = rest.length === 0 && annots.length === 0;
  messages.push(
    complete
      ? 'No transparent painting remains in the page content or annotations (checked by scanning the result again). Flattened regions are now device-RGB pictures; text and shapes outside them are unchanged. This is not a PDF/A or PDF/X conformance claim.'
      : `NOT COMPLETE: transparency remains${rest.length > 0 ? ` on page${rest.length === 1 ? '' : 's'} ${rest.map((p) => p.page + 1).join(', ')}` : ''}${annots.length > 0 ? `${rest.length > 0 ? ' and' : ''} in annotations (${annots.map((a) => `page ${a.page + 1}: ${a.count}`).join('; ')})` : ''}.`,
  );
  messages.push('Inside each picture, text and shapes that were painted so far are now pixels (the vector copies stay underneath, covered); drawings that were taken out lose their searchable text; the text of translucent text stays as invisible text.');
  return { messages, changedPages, complete };
}
