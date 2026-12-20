/**
 * The pictures and drawn shapes on a page, found in its content streams: images (as objects and inline), form objects,
 * and painted paths. Each one is described by the bytes it occupies and the matrix that places it, which is all an edit
 * needs: moving or resizing wraps the painting operation in a transform, deleting removes its bytes.
 */

import { PDFDict, PDFName, type PDFContext } from 'pdf-lib';
import { N, dictOf, items, numberOf, arrayOf, resolve } from '../edit/pdf-objects';
import { multiply, type ContentStream, type Matrix } from './text-runs';
import { parseContent, type Op, type Token } from './tokenizer';

export type ObjectKind = 'image' | 'inline-image' | 'form' | 'path';

export interface PageObject {
  id: string;
  kind: ObjectKind;
  streamIndex: number;
  /** First and last operation of the object in its stream (a path spans several). */
  firstOp: number;
  lastOp: number;
  /** Byte range from the object's first operand to the end of its last operator. */
  s: number;
  e: number;
  /** Resource name for an object drawn with Do. */
  resource: string | null;
  /** The matrix in force when the object is drawn: for an image, the unit square maps through it to the page. */
  ctm: Matrix;
  /** Bounding box in the page's own coordinates. */
  box: { x0: number; y0: number; x1: number; y1: number };
  /** For an image: pixel size. */
  pixels: { width: number; height: number } | null;
  editable: boolean;
  reason: string | null;
  /** For a picture shown through a crop (`q x y w h re W n /Im Do Q` in the picture's own unit square): the margins left out, as fractions of the full picture. `box` is then the visible part only. */
  crop?: { left: number; bottom: number; right: number; top: number };
  /** Bounding box of the full (uncropped) picture in the page's own coordinates. */
  fullBox?: { x0: number; y0: number; x1: number; y1: number };
}

const MAX_OBJECTS = 4000;
const PATH_BUILD = new Set(['m', 'l', 'c', 'v', 'y', 'h', 're']);
const PAINT = new Set(['S', 's', 'f', 'F', 'f*', 'B', 'B*', 'b', 'b*']);
const num = (t: Token | undefined): number => (t && t.t === 'num' ? t.v : 0);
const apply = (m: Matrix, x: number, y: number): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

export function boxOf(points: Array<[number, number]>): PageObject['box'] {
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
}

export function invert(m: Matrix): Matrix | null {
  const det = m[0] * m[3] - m[1] * m[2];
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null;
  return [m[3] / det, -m[1] / det, -m[2] / det, m[0] / det, (m[2] * m[5] - m[3] * m[4]) / det, (m[1] * m[4] - m[0] * m[5]) / det];
}

export interface PageObjects {
  objects: PageObject[];
  /** True when the page has more objects than are listed. */
  truncated: boolean;
}

/** The crop around the picture drawn by `ops[i]`: exactly `q x y w h re W n /Name Do Q` with the rectangle inside the picture's unit square. */
function cropAround(ops: Op[], i: number): { rect: { x: number; y: number; w: number; h: number } } | null {
  if (i < 4) return null;
  const [q, re, w, n, , close] = [ops[i - 4], ops[i - 3], ops[i - 2], ops[i - 1], ops[i], ops[i + 1]];
  if (!q || !re || !w || !n || !close) return null;
  if (q.op !== 'q' || q.args.length !== 0 || re.op !== 're' || re.args.length !== 4 || w.op !== 'W' || n.op !== 'n' || close.op !== 'Q') return null;
  const [x, y, rw, rh] = re.args.map(num) as [number, number, number, number];
  const eps = 1e-6;
  if (!(rw > 0 && rh > 0) || x < -eps || y < -eps || x + rw > 1 + eps || y + rh > 1 + eps) return null;
  return { rect: { x: Math.max(0, x), y: Math.max(0, y), w: rw, h: rh } };
}

export function readPageObjects(ctx: PDFContext, page: PDFDict, streams: ContentStream[]): PageObjects {
  const result: PageObjects = { objects: [], truncated: false };
  const resources = dictOf(ctx, page.get(N('Resources')));
  const xobjects = dictOf(ctx, resources?.get(N('XObject')));
  let ctm: Matrix = [1, 0, 0, 1, 0, 0];
  const stack: Array<{ ctm: Matrix; lineWidth: number }> = [];
  let lineWidth = 1;
  let inText = false;
  let pending: { streamIndex: number; firstOp: number; s: number; points: Array<[number, number]>; ctm: Matrix } | null = null;
  let clipNext = false;

  const push = (o: Omit<PageObject, 'id'>): void => {
    if (result.objects.length >= MAX_OBJECTS) {
      result.truncated = true;
      return;
    }
    result.objects.push({ ...o, id: `${o.streamIndex}:${o.firstOp}:${o.lastOp}` });
  };

  streams.forEach((stream, streamIndex) => {
    const ops: Op[] = parseContent(stream.bytes);
    ops.forEach((op, opIndex) => {
      const a = op.args;
      if (inText && op.op !== 'ET') {
        if (op.op === 'q') stack.push({ ctm, lineWidth });
        return;
      }
      if (PATH_BUILD.has(op.op)) {
        if (!pending || pending.streamIndex !== streamIndex) {
          if (pending && pending.streamIndex !== streamIndex) pending = null;
          pending = { streamIndex, firstOp: opIndex, s: op.s, points: [], ctm };
        }
        const nums = a.map(num);
        if (op.op === 're' && nums.length === 4) {
          const [x, y, w, h] = nums as [number, number, number, number];
          pending.points.push(apply(ctm, x, y), apply(ctm, x + w, y), apply(ctm, x + w, y + h), apply(ctm, x, y + h));
        } else if (op.op !== 'h') for (let i = 0; i + 1 < nums.length; i += 2) pending.points.push(apply(ctm, nums[i] as number, nums[i + 1] as number));
        return;
      }
      switch (op.op) {
        case 'q':
          stack.push({ ctm, lineWidth });
          break;
        case 'Q': {
          const top = stack.pop();
          if (top) ({ ctm, lineWidth } = top);
          break;
        }
        case 'cm':
          if (a.length === 6) ctm = multiply(a.map(num) as Matrix, ctm);
          break;
        case 'w':
          lineWidth = num(a[0]);
          break;
        case 'BT':
          inText = true;
          break;
        case 'ET':
          inText = false;
          break;
        case 'W':
        case 'W*':
          clipNext = true;
          break;
        case 'n':
          pending = null;
          clipNext = false;
          break;
        case 'BI':
          push({ kind: 'inline-image', streamIndex, firstOp: opIndex, lastOp: opIndex, s: op.s, e: op.e, resource: null, ctm, box: boxOf([apply(ctm, 0, 0), apply(ctm, 1, 0), apply(ctm, 1, 1), apply(ctm, 0, 1)]), pixels: null, editable: true, reason: null });
          break;
        case 'Do': {
          const name = a[0]?.t === 'name' ? a[0].v : '';
          const target = xobjects?.get(N(name));
          const dict = dictOf(ctx, target);
          const subtype = (resolve(ctx, dict?.get(N('Subtype'))) as PDFName | undefined)?.decodeText();
          if (subtype === 'Image') {
            const width = numberOf(ctx, dict?.get(N('Width'))) ?? 0;
            const height = numberOf(ctx, dict?.get(N('Height'))) ?? 0;
            const full = boxOf([apply(ctm, 0, 0), apply(ctm, 1, 0), apply(ctm, 1, 1), apply(ctm, 0, 1)]);
            const crop = cropAround(ops, opIndex);
            if (crop) {
              const { x, y, w, h } = crop.rect;
              push({
                kind: 'image', streamIndex, firstOp: opIndex - 4, lastOp: opIndex + 1, s: (ops[opIndex - 4] as Op).s, e: (ops[opIndex + 1] as Op).e, resource: name, ctm,
                box: boxOf([apply(ctm, x, y), apply(ctm, x + w, y), apply(ctm, x + w, y + h), apply(ctm, x, y + h)]), fullBox: full,
                crop: { left: x, bottom: y, right: 1 - (x + w), top: 1 - (y + h) }, pixels: { width, height }, editable: true, reason: null,
              });
            } else push({ kind: 'image', streamIndex, firstOp: opIndex, lastOp: opIndex, s: op.s, e: op.e, resource: name, ctm, box: full, fullBox: full, pixels: { width, height }, editable: true, reason: null });
          } else if (subtype === 'Form') {
            const bbox = arrayOf(ctx, dict?.get(N('BBox')));
            const b = bbox ? items(bbox).map((x) => numberOf(ctx, x) ?? 0) : [0, 0, 1, 1];
            const fm = arrayOf(ctx, dict?.get(N('Matrix')));
            const m: Matrix = fm && fm.size() === 6 ? (items(fm).map((x) => numberOf(ctx, x) ?? 0) as Matrix) : [1, 0, 0, 1, 0, 0];
            const total = multiply(m, ctm);
            const [x0, y0, x1, y1] = b as [number, number, number, number];
            push({ kind: 'form', streamIndex, firstOp: opIndex, lastOp: opIndex, s: op.s, e: op.e, resource: name, ctm, box: boxOf([apply(total, x0, y0), apply(total, x1, y0), apply(total, x1, y1), apply(total, x0, y1)]), pixels: null, editable: true, reason: null });
          }
          break;
        }
        default:
          if (PAINT.has(op.op)) {
            if (pending && pending.streamIndex === streamIndex && !clipNext && pending.points.length > 0) {
              const stroke = op.op === 'S' || op.op === 's' || op.op === 'B' || op.op === 'B*' || op.op === 'b' || op.op === 'b*';
              const grow = stroke ? (lineWidth / 2) * Math.hypot(ctm[0], ctm[1]) : 0;
              const bx = boxOf(pending.points);
              push({
                kind: 'path',
                streamIndex,
                firstOp: pending.firstOp,
                lastOp: opIndex,
                s: pending.s,
                e: op.e,
                resource: null,
                ctm: pending.ctm,
                box: { x0: bx.x0 - grow, y0: bx.y0 - grow, x1: bx.x1 + grow, y1: bx.y1 + grow },
                pixels: null,
                editable: true,
                reason: null,
              });
            }
            pending = null;
            clipNext = false;
          }
      }
    });
  });
  return result;
}

