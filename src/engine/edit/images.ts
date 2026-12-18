/**
 * New pictures on a page, and page backgrounds.
 *
 * A picture is embedded once (PNG with its transparency, or JPEG as it is) and drawn by a small content stream of its own,
 * placed over or under the page's content. The page's own content is never rewritten: it is isolated between `q` and `Q`.
 * Position and size are given as the page is displayed (points from its top-left corner), whatever the page's rotation.
 */

import { PDFArray, PDFDict, PDFDocument, type PDFObject } from 'pdf-lib';
import { PaperwrightError } from '../../shared/errors';
import { N, items } from './pdf-objects';
import { visibleBox } from './page-boxes';
import { toUser } from './annotations';
import { pageResources, subDict, uniqueName } from './stamp';
import type { AddImageSpec, BackgroundSpec, PictureInput } from './types';

const MAX_BYTES = 40 * 1024 * 1024;
const MAX_PIXELS = 120_000_000;
const num = (n: number): string => (Math.round(n * 10000) / 10000).toString();
const fail = (detail: string): PaperwrightError => new PaperwrightError('edit-invalid-selection', `The picture cannot be added: ${detail}.`);

/** Reads the width and height of a PNG or JPEG file without decoding it; throws when it is neither. */
export function pictureSize(input: PictureInput): { width: number; height: number } {
  const b = input.bytes;
  if (!(b instanceof Uint8Array) || b.length === 0) throw fail('the file is empty');
  if (b.length > MAX_BYTES) throw fail('the file is larger than 40 MB');
  if (input.format === 'png') {
    const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if (b.length < 33 || sig.some((v, i) => b[i] !== v)) throw fail('the file is not a PNG picture');
    const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const width = view.getUint32(16);
    const height = view.getUint32(20);
    if (width < 1 || height < 1) throw fail('the picture has no size');
    if (width * height > MAX_PIXELS) throw fail('the picture is larger than 120 million pixels');
    return { width, height };
  }
  if (input.format === 'jpeg') {
    if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) throw fail('the file is not a JPEG picture');
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) {
        i++;
        continue;
      }
      const marker = b[i + 1]!;
      if (marker === 0xff) {
        i++;
        continue;
      }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        i += 2;
        continue;
      }
      const length = (b[i + 2]! << 8) | b[i + 3]!;
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        const height = (b[i + 5]! << 8) | b[i + 6]!;
        const width = (b[i + 7]! << 8) | b[i + 8]!;
        if (width < 1 || height < 1) throw fail('the picture has no size');
        if (width * height > MAX_PIXELS) throw fail('the picture is larger than 120 million pixels');
        return { width, height };
      }
      i += 2 + length;
    }
    throw fail('the JPEG file is damaged');
  }
  throw fail('only PNG and JPEG pictures can be added');
}

const ownBytes = (b: Uint8Array): Uint8Array => (b.byteOffset === 0 && b.byteLength === b.buffer.byteLength ? b : b.slice());

/** Embeds a picture, returning its object and size. */
export async function embedPicture(doc: PDFDocument, input: PictureInput): Promise<{ ref: import('pdf-lib').PDFRef; width: number; height: number }> {
  pictureSize(input);
  try {
    const image = input.format === 'png' ? await doc.embedPng(ownBytes(input.bytes)) : await doc.embedJpg(ownBytes(input.bytes));
    return { ref: image.ref, width: image.width, height: image.height };
  } catch (error) {
    if (error instanceof PaperwrightError) throw error;
    throw fail(`it could not be read (${error instanceof Error ? error.message : 'unknown problem'})`);
  }
}

function addStream(doc: PDFDocument, leaf: PDFDict, body: string, layer: 'over' | 'under'): void {
  const ctx = doc.context;
  const picture = ctx.register(ctx.stream(new TextEncoder().encode(body)));
  const open = ctx.register(ctx.stream(new TextEncoder().encode('q\n')));
  const close = ctx.register(ctx.stream(new TextEncoder().encode('\nQ\n')));
  const contents = leaf.get(N('Contents'));
  const resolved = contents === undefined ? undefined : ctx.lookup(contents);
  const existing: PDFObject[] = [];
  if (resolved instanceof PDFArray) existing.push(...items(resolved));
  else if (contents !== undefined) existing.push(contents);
  leaf.set(N('Contents'), ctx.obj(layer === 'under' ? [picture, ...existing] : [open, ...existing, close, picture]));
}

function useOpacity(doc: PDFDocument, resources: PDFDict, opacity: number): string {
  if (opacity >= 1) return '';
  const ctx = doc.context;
  const states = subDict(ctx, resources, 'ExtGState');
  const name = uniqueName(states, 'PWG');
  states.set(name, ctx.obj({ Type: 'ExtGState', ca: opacity, CA: opacity }));
  return `/${name.decodeText()} gs\n`;
}

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);

/** Puts a picture on one page. */
export async function addImage(doc: PDFDocument, pageIndex: number, spec: AddImageSpec): Promise<void> {
  const ctx = doc.context;
  const pages = doc.getPages();
  const page = pages[pageIndex];
  if (!page) throw fail('that page does not exist');
  if (![spec.x, spec.y, spec.width, spec.height].every(finite) || spec.width < 1 || spec.height < 1) throw fail('the size must be at least 1 point');
  if (Math.abs(spec.x) > 1e6 || Math.abs(spec.y) > 1e6 || spec.width > 1e6 || spec.height > 1e6) throw fail('the position or size is out of range');
  const rotation = spec.rotation ?? 0;
  const opacity = spec.opacity ?? 1;
  if (!finite(rotation) || Math.abs(rotation) > 36000) throw fail('the rotation is not a number');
  if (!finite(opacity) || opacity <= 0 || opacity > 1) throw fail('the opacity must be above 0 and at most 1');
  const pageRotation = ((page.getRotation().angle % 360) + 360) % 360;
  if (pageRotation % 90 !== 0) throw new PaperwrightError('edit-refused-unsupported', 'This page has a rotation that is not a multiple of 90 degrees, so nothing can be added to it.');
  const leaf = page.node;
  const { crop } = visibleBox(ctx, leaf);
  const landscape = pageRotation === 90 || pageRotation === 270;
  const dispW = landscape ? crop.y1 - crop.y0 : crop.x1 - crop.x0;
  const dispH = landscape ? crop.x1 - crop.x0 : crop.y1 - crop.y0;

  const image = await embedPicture(doc, spec.image);
  const cx = spec.x + spec.width / 2;
  const cy = dispH - (spec.y + spec.height / 2);
  const centre = toUser(crop, pageRotation, cx, cy);
  const angle = ((pageRotation - rotation) * Math.PI) / 180;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const e = centre.x - (spec.width / 2) * cos + (spec.height / 2) * sin;
  const f = centre.y - (spec.width / 2) * sin - (spec.height / 2) * cos;
  void dispW;

  const resources = pageResources(ctx, leaf);
  const xobjects = subDict(ctx, resources, 'XObject');
  const name = uniqueName(xobjects, 'PWI');
  xobjects.set(name, image.ref);
  const gs = useOpacity(doc, resources, opacity);
  const body = `q\n${gs}${num(spec.width * cos)} ${num(spec.width * sin)} ${num(-spec.height * sin)} ${num(spec.height * cos)} ${num(e)} ${num(f)} cm\n/${name.decodeText()} Do\nQ\n`;
  addStream(doc, leaf, body, spec.layer === 'under' ? 'under' : 'over');
}

/** Gives pages a background: a flat colour, a picture, or both (the picture over the colour). It is drawn under the page's content. */
export async function addBackground(doc: PDFDocument, pageIndexes: readonly number[], spec: BackgroundSpec): Promise<number> {
  const ctx = doc.context;
  if (!spec.color && !spec.image) throw fail('choose a colour or a picture for the background');
  if (spec.color) {
    const { r, g, b } = spec.color;
    if (![r, g, b].every((v) => finite(v) && v >= 0 && v <= 1)) throw fail('the colour is not valid');
  }
  const opacity = spec.opacity ?? 1;
  if (!finite(opacity) || opacity <= 0 || opacity > 1) throw fail('the opacity must be above 0 and at most 1');
  const fit = spec.fit ?? 'cover';
  if (!['cover', 'contain', 'stretch'].includes(fit)) throw fail('the picture fit is not one of cover, contain or stretch');
  const image = spec.image ? await embedPicture(doc, spec.image) : null;
  const pages = doc.getPages();
  let covered = 0;
  for (const index of pageIndexes) {
    const page = pages[index];
    if (!page) throw fail('a page does not exist');
    const pageRotation = ((page.getRotation().angle % 360) + 360) % 360;
    if (pageRotation % 90 !== 0) throw new PaperwrightError('edit-refused-unsupported', 'This page has a rotation that is not a multiple of 90 degrees, so nothing can be added to it.');
    const leaf = page.node;
    const { crop } = visibleBox(ctx, leaf);
    const resources = pageResources(ctx, leaf);
    const gs = useOpacity(doc, resources, opacity);
    // The background is drawn in the page's own (unrotated) space, so it covers the visible area whatever the rotation.
    const w = crop.x1 - crop.x0;
    const h = crop.y1 - crop.y0;
    let body = `q\n${gs}`;
    if (spec.color) body += `${num(spec.color.r)} ${num(spec.color.g)} ${num(spec.color.b)} rg\n${num(crop.x0)} ${num(crop.y0)} ${num(w)} ${num(h)} re f\n`;
    if (image) {
      const xobjects = subDict(ctx, resources, 'XObject');
      const name = uniqueName(xobjects, 'PWB');
      xobjects.set(name, image.ref);
      // Picture size in the page's space: for a rotated page the picture is turned so it reads upright when displayed.
      const turned = pageRotation === 90 || pageRotation === 270;
      const boxW = turned ? h : w;
      const boxH = turned ? w : h;
      const scale = fit === 'stretch' ? null : fit === 'cover' ? Math.max(boxW / image.width, boxH / image.height) : Math.min(boxW / image.width, boxH / image.height);
      const dw = scale === null ? boxW : image.width * scale;
      const dh = scale === null ? boxH : image.height * scale;
      const centre = { x: crop.x0 + w / 2, y: crop.y0 + h / 2 };
      const angle = (pageRotation * Math.PI) / 180;
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      const e = centre.x - (dw / 2) * cos + (dh / 2) * sin;
      const f = centre.y - (dw / 2) * sin - (dh / 2) * cos;
      // Cover can overflow the page: clip to the visible area.
      body += `${num(crop.x0)} ${num(crop.y0)} ${num(w)} ${num(h)} re W n\n${num(dw * cos)} ${num(dw * sin)} ${num(-dh * sin)} ${num(dh * cos)} ${num(e)} ${num(f)} cm\n/${name.decodeText()} Do\n`;
    }
    body += 'Q\n';
    addStream(doc, leaf, body, 'under');
    covered++;
  }
  return covered;
}
