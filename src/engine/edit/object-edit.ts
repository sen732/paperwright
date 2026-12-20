/**
 * Editing pictures and drawn shapes that are already on a page. Moving or resizing wraps the object's painting operation
 * in `q <matrix> cm … Q`, with the matrix worked out from the transform in force at that point, so the change is exact in
 * the page as shown and every original operation stays byte for byte as it was. Deleting removes the operation and the
 * resource that only it used, so the picture's data does not stay in the file. Replacing an image points the same place
 * at a new image, fitted inside the old frame.
 */

import { type PDFDict, type PDFDocument } from 'pdf-lib';
import { PaperwrightError } from '../../shared/errors';
import { invert, readPageObjects, type PageObject } from '../content/objects';
import { multiply, pageContentStreams, type ContentStream, type Matrix } from '../content/text-runs';
import { ContentSyntaxError, replaceRanges } from '../content/tokenizer';
import { freshName, privatePageResources, privateSubDict, writeContentStreams, xobjectStillUsed } from './content-write';
import { N } from './pdf-objects';
import { visibleBox } from './page-boxes';
import type { EditWarning } from './types';

/** pdf-lib's JPEG reader looks at the whole backing buffer, so bytes that are a view into a larger (pooled) buffer are copied first. */
const ownBytes = (b: Uint8Array): Uint8Array => (b.byteOffset === 0 && b.byteLength === b.buffer.byteLength ? b : b.slice());

const refuse = (detail: string): PaperwrightError => new PaperwrightError('edit-invalid-selection', `This object cannot be changed: ${detail}.`);

export interface ObjectInfo {
  id: string;
  kind: PageObject['kind'];
  /** Name of the picture or form in the page's resources. */
  resource: string | null;
  pixels: { width: number; height: number } | null;
  /** Where it is on the page as shown: points from the top-left of the visible page. */
  rect: { x: number; y: number; width: number; height: number };
  /** For a picture: the size of the whole picture as shown (points) and what is currently cropped away on each side as shown (points). */
  picture?: { fullWidth: number; fullHeight: number; crop: { left: number; top: number; right: number; bottom: number }; cropSupported: boolean };
}

export interface ObjectListing {
  pageWidth: number;
  pageHeight: number;
  objects: ObjectInfo[];
  truncated: boolean;
  problem: string | null;
}

/** Maps the page's own coordinates to the page as shown (points, origin at the top left, y down). */
function displayMatrix(box: { x0: number; y0: number; x1: number; y1: number }, rotation: number): Matrix {
  switch (rotation) {
    case 90:
      return [0, 1, 1, 0, -box.y0, -box.x0];
    case 180:
      return [-1, 0, 0, 1, box.x1, -box.y0];
    case 270:
      return [0, -1, -1, 0, box.y1, box.x1];
    default:
      return [1, 0, 0, -1, -box.x0, box.y1];
  }
}

const apply = (m: Matrix, x: number, y: number): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

function shownRect(d: Matrix, box: PageObject['box']): ObjectInfo['rect'] {
  const pts = [apply(d, box.x0, box.y0), apply(d, box.x1, box.y0), apply(d, box.x1, box.y1), apply(d, box.x0, box.y1)];
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  return { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
}

export function listPageObjects(doc: PDFDocument, pageIndex: number, rotation: number): ObjectListing {
  const leaf = doc.getPages()[pageIndex]?.node;
  if (!leaf) throw refuse('that page does not exist');
  const { crop } = visibleBox(doc.context, leaf);
  const landscape = rotation === 90 || rotation === 270;
  const pageWidth = landscape ? crop.y1 - crop.y0 : crop.x1 - crop.x0;
  const pageHeight = landscape ? crop.x1 - crop.x0 : crop.y1 - crop.y0;
  const d = displayMatrix(crop, rotation);
  try {
    const found = readPageObjects(doc.context, leaf, pageContentStreams(doc.context, leaf));
    return {
      pageWidth,
      pageHeight,
      truncated: found.truncated,
      problem: null,
      objects: found.objects.map((o) => {
        const info: ObjectInfo = { id: o.id, kind: o.kind, resource: o.resource, pixels: o.pixels, rect: shownRect(d, o.box) };
        if (o.kind === 'image' && o.fullBox) {
          const full = shownRect(d, o.fullBox);
          const sides = pictureSides(o.ctm, d);
          const c = o.crop ?? { left: 0, bottom: 0, right: 0, top: 0 };
          const shownCrop = { left: 0, top: 0, right: 0, bottom: 0 };
          if (sides) {
            const local = { left: c.left, right: c.right, bottom: c.bottom, top: c.top };
            for (const edge of ['left', 'right', 'bottom', 'top'] as const) {
              const side = sides[edge];
              shownCrop[side] = local[edge] * (side === 'left' || side === 'right' ? full.width : full.height);
            }
          }
          info.picture = { fullWidth: full.width, fullHeight: full.height, crop: shownCrop, cropSupported: sides !== null };
        }
        return info;
      }),
    };
  } catch (error) {
    if (error instanceof ContentSyntaxError) return { pageWidth, pageHeight, objects: [], truncated: false, problem: `the page's drawing instructions could not be read safely: ${error.message}` };
    throw error;
  }
}

/**
 * Which side of the page as shown each edge of a picture's own frame faces. `left`/`right` are the edges x=0 / x=1 of the
 * unit square and `bottom`/`top` are y=0 / y=1; the answer is null when the picture is turned by something that is not a
 * multiple of 90 degrees (cropping is then refused rather than guessed).
 */
function pictureSides(ctm: Matrix, d: Matrix): Record<'left' | 'right' | 'bottom' | 'top', 'left' | 'right' | 'top' | 'bottom'> | null {
  const m = multiply(ctm, d);
  const face = (vx: number, vy: number): 'left' | 'right' | 'top' | 'bottom' | null => {
    const ax = Math.abs(vx);
    const ay = Math.abs(vy);
    if (Math.max(ax, ay) < 1e-9 || Math.min(ax, ay) / Math.max(ax, ay) > 0.01) return null;
    return ax > ay ? (vx > 0 ? 'right' : 'left') : vy > 0 ? 'bottom' : 'top';
  };
  const right = face(m[0], m[1]);
  const left = face(-m[0], -m[1]);
  const top = face(m[2], m[3]);
  const bottom = face(-m[2], -m[3]);
  return right && left && top && bottom ? { right, left, top, bottom } : null;
}

export type ObjectAction =
  | { type: 'place'; rect: { x: number; y: number; width: number; height: number } }
  /** Turns the object about the centre of what is shown (clockwise, degrees, -360 to 360). */
  | { type: 'rotate'; degrees: number }
  /** Shows only part of a picture: points to leave out on each side of the whole picture as shown. All zero removes the crop. The hidden part stays in the file. */
  | { type: 'crop'; margins: { left: number; top: number; right: number; bottom: number } }
  | { type: 'delete' }
  | { type: 'replace-image'; bytes: Uint8Array };

export interface ObjectEditRequest {
  object: string;
  kind: PageObject['kind'];
  action: ObjectAction;
}

const fmt = (n: number): string => (Math.round(n * 1e6) / 1e6).toString();
const matrixText = (m: Matrix): string => m.map(fmt).join(' ');

function sniffImage(bytes: Uint8Array): 'png' | 'jpg' | null {
  if (bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png';
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
  return null;
}

export async function editObject(doc: PDFDocument, leaf: PDFDict, rotation: number, request: ObjectEditRequest): Promise<{ warnings: EditWarning[] }> {
  const ctx = doc.context;
  const streams = pageContentStreams(ctx, leaf);
  let objects: PageObject[];
  try {
    objects = readPageObjects(ctx, leaf, streams).objects;
  } catch (error) {
    if (error instanceof ContentSyntaxError) throw refuse(`the page's drawing instructions could not be read safely (${error.message})`);
    throw error;
  }
  const object = objects.find((o) => o.id === request.object);
  if (!object) throw refuse('it is no longer on the page');
  if (object.kind !== request.kind) throw refuse('what is at that place on the page has changed');
  if (!object.editable) throw refuse(object.reason ?? 'it is not editable');
  const stream = streams[object.streamIndex] as ContentStream;
  const warnings: EditWarning[] = [];
  const action = request.action;
  const { crop } = visibleBox(ctx, leaf);
  const d = displayMatrix(crop, rotation);
  const dInverse = invert(d) as Matrix;
  const ctmInverse = invert(object.ctm);
  const changedStreams = new Map<number, Uint8Array>();

  if (action.type === 'crop') {
    if (object.kind !== 'image' || object.resource === null || !object.fullBox) throw refuse('only pictures stored as images can be cropped (not inline images, shapes or forms)');
    const sides = pictureSides(object.ctm, d);
    if (!sides) throw refuse('this picture is turned by an angle that is not a multiple of 90 degrees; rotate it to a multiple of 90 first');
    const full = shownRect(d, object.fullBox);
    const m = action.margins;
    for (const n of [m.left, m.top, m.right, m.bottom]) if (!Number.isFinite(n) || n < 0) throw refuse('a crop margin is not a number of 0 or more');
    const fractionOf = (side: 'left' | 'top' | 'right' | 'bottom'): number => m[side] / (side === 'left' || side === 'right' ? full.width : full.height);
    const local = { left: 0, right: 0, bottom: 0, top: 0 };
    for (const edge of ['left', 'right', 'bottom', 'top'] as const) local[edge] = fractionOf(sides[edge]);
    if (local.left + local.right > 0.99 || local.top + local.bottom > 0.99) throw refuse('the crop would leave less than 1% of the picture');
    const none = local.left + local.right + local.top + local.bottom < 1e-9;
    const name = `/${object.resource}`;
    const text = none ? `${name} Do` : `q ${fmt(local.left)} ${fmt(local.bottom)} ${fmt(1 - local.left - local.right)} ${fmt(1 - local.bottom - local.top)} re W n ${name} Do Q`;
    changedStreams.set(object.streamIndex, replaceRanges(stream.bytes, [{ s: object.s, e: object.e, text }]));
    writeContentStreams(ctx, leaf, streams, changedStreams);
    if (!none) warnings.push({ code: 'crop-keeps-data', message: 'The picture is only hidden outside the crop: the whole picture is still stored in the file.' });
    return { warnings };
  }

  if (action.type === 'place' || action.type === 'rotate') {
    if (!ctmInverse) throw refuse('its position on the page cannot be worked out');
    const old = shownRect(d, object.box);
    let shown: Matrix;
    if (action.type === 'rotate') {
      if (!Number.isFinite(action.degrees) || Math.abs(action.degrees) > 360) throw refuse('the angle must be between -360 and 360 degrees');
      // Clockwise as shown (the display's y axis points down), about the centre of what is shown.
      const t = (action.degrees * Math.PI) / 180;
      const snap = (v: number): number => (Math.abs(v) < 1e-12 ? 0 : Math.abs(Math.abs(v) - 1) < 1e-12 ? Math.sign(v) : v);
      const cos = snap(Math.cos(t));
      const sin = snap(Math.sin(t));
      const cx = old.x + old.width / 2;
      const cy = old.y + old.height / 2;
      shown = [cos, sin, -sin, cos, cx - cos * cx + sin * cy, cy - sin * cx - cos * cy];
    } else {
      const r = action.rect;
      for (const n of [r.x, r.y, r.width, r.height]) if (!Number.isFinite(n)) throw refuse('the new position is not a number');
      if (r.width < 1 || r.height < 1 || r.width > 14400 || r.height > 14400) throw refuse('the new size must be between 1 and 14400 points');
      if (old.width < 1e-6 || old.height < 1e-6) throw refuse('it has no size to scale from');
      const sx = r.width / old.width;
      const sy = r.height / old.height;
      shown = [sx, 0, 0, sy, r.x - old.x * sx, r.y - old.y * sy];
    }
    const inPage = multiply(multiply(d, shown), dInverse);
    const local = multiply(multiply(object.ctm, inPage), ctmInverse);
    const head = `q ${matrixText(local)} cm\n`;
    const bytes = replaceRanges(stream.bytes, [
      { s: object.s, e: object.s, text: head },
      { s: object.e, e: object.e, text: '\nQ' },
    ]);
    changedStreams.set(object.streamIndex, bytes);
    writeContentStreams(ctx, leaf, streams, changedStreams);
    return { warnings };
  }

  if (action.type === 'delete') {
    const bytes = replaceRanges(stream.bytes, [{ s: object.s, e: object.e, text: '' }]);
    changedStreams.set(object.streamIndex, bytes);
    const after = streams.map((s, i) => (i === object.streamIndex ? { ref: s.ref, bytes } : s));
    writeContentStreams(ctx, leaf, streams, changedStreams);
    if (object.resource !== null && !xobjectStillUsed(after, object.resource)) {
      const resources = privatePageResources(ctx, leaf);
      privateSubDict(ctx, resources, 'XObject').delete(N(object.resource));
    }
    return { warnings };
  }

  // Replace the picture.
  if (object.kind !== 'image' || object.resource === null) throw refuse('only pictures stored as images can be replaced (not inline images, shapes or forms)');
  const type = sniffImage(action.bytes);
  if (!type) throw refuse('the new picture must be a PNG or JPEG file');
  if (action.bytes.length > 200 * 1024 * 1024) throw refuse('the new picture is larger than 200 MB');
  let embedded;
  try {
    embedded = type === 'png' ? await doc.embedPng(ownBytes(action.bytes)) : await doc.embedJpg(ownBytes(action.bytes));
  } catch {
    throw refuse('the new picture could not be read; it may be damaged or use a format variant that is not supported');
  }
  const frameW = Math.hypot(object.ctm[0], object.ctm[1]);
  const frameH = Math.hypot(object.ctm[2], object.ctm[3]);
  const frameAspect = frameW / frameH;
  const aspect = embedded.width / embedded.height;
  const sx = aspect > frameAspect ? 1 : aspect / frameAspect;
  const sy = aspect > frameAspect ? frameAspect / aspect : 1;
  const fit: Matrix = [sx, 0, 0, sy, (1 - sx) / 2, (1 - sy) / 2];
  const resources = privatePageResources(ctx, leaf);
  const xobjects = privateSubDict(ctx, resources, 'XObject');
  const name = freshName(xobjects, 'PWIm');
  xobjects.set(name, embedded.ref);
  const text = `q ${matrixText(fit)} cm /${name.decodeText()} Do Q`;
  const bytes = replaceRanges(stream.bytes, [{ s: object.s, e: object.e, text }]);
  changedStreams.set(object.streamIndex, bytes);
  const after = streams.map((s, i) => (i === object.streamIndex ? { ref: s.ref, bytes } : s));
  writeContentStreams(ctx, leaf, streams, changedStreams);
  if (!xobjectStillUsed(after, object.resource)) xobjects.delete(N(object.resource));
  if (Math.abs(sx - 1) > 1e-6 || Math.abs(sy - 1) > 1e-6) {
    warnings.push({ code: 'image-fitted', message: 'The new picture has a different shape from the old one, so it was fitted inside the old frame without stretching.' });
  }
  return { warnings };
}

