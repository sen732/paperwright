/**
 * The parts of conversion that need a browser: drawing pages (to pictures, and to cut pictures out for Word and PowerPoint files)
 * and decoding picture formats other than PNG and JPEG. Everything else is in the engine (`src/engine/convert`).
 */

import { exportPdf, type ExportFormat, type ExportResult } from '../../engine/convert';
import { imagesToPdf, jpegOrientation, textIsDrawable, textToPdf, type ImageInput, type PageSize } from '../../engine/convert/import';
import { readModel, type DocumentModel } from '../../engine/convert/model';
import type { PictureSet } from '../../engine/convert/office-common';
import type { PdfEngine } from '../../engine/pdf/engine';
import { decodeTiff, isTiff } from '../../engine/image/tiff';
import type { ConvertResponse } from '../../shared/ipc';

async function canvasBlob(canvas: HTMLCanvasElement, type: 'image/png' | 'image/jpeg', quality?: number): Promise<Uint8Array> {
  const blob: Blob | null = await new Promise((r) => canvas.toBlob(r, type, quality));
  if (!blob) throw new Error('A picture could not be made.');
  return new Uint8Array(await blob.arrayBuffer());
}

const MAX_PIXELS = 60_000_000;

/** One page as a picture (annotations drawn, white paper), at the given resolution; as bare pixels (`rgba`), PNG, or JPEG of a quality from 1 to 100. */
export async function renderPageImage(engine: PdfEngine, bytes: Uint8Array, pageIndex: number, dpi: number, type: 'png' | 'jpeg' | 'rgba', quality = 92): Promise<{ data: Uint8Array | Uint8ClampedArray; width: number; height: number; dpi: number }> {
  const session = await engine.open(bytes);
  try {
    const page = await session.getPage(pageIndex + 1);
    const natural = page.getViewport({ scale: 1 });
    let use = dpi;
    const pixels = ((natural.width * use) / 72) * ((natural.height * use) / 72);
    if (pixels > MAX_PIXELS) use = Math.max(36, Math.floor(use * Math.sqrt(MAX_PIXELS / pixels)));
    const viewport = page.getViewport({ scale: use / 72 });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.floor(viewport.width));
    canvas.height = Math.max(1, Math.floor(viewport.height));
    await page.render({ canvas, viewport, background: 'rgb(255, 255, 255)', annotationMode: 1 }).promise;
    const data = type === 'rgba' ? (canvas.getContext('2d') as CanvasRenderingContext2D).getImageData(0, 0, canvas.width, canvas.height).data : await canvasBlob(canvas, type === 'png' ? 'image/png' : 'image/jpeg', quality / 100);
    const out = { data, width: canvas.width, height: canvas.height, dpi: use };
    canvas.width = 0;
    return out;
  } finally {
    await session.destroy();
  }
}

const overlaps = (a: { x: number; y: number; width: number; height: number }, b: { x: number; y: number; width: number; height: number }): number => {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
};

/**
 * Cuts the pictures of each page out of a drawing of the page. A picture that has text drawn over it is left out (the cut would
 * repeat that text as part of the picture) and reported.
 */
export async function cutPictures(engine: PdfEngine, bytes: Uint8Array, model: DocumentModel): Promise<{ set: PictureSet; skipped: string[] }> {
  const set: PictureSet = new Map();
  const skipped: string[] = [];
  const need = model.pages.filter((p) => p.pictures.length > 0);
  if (need.length === 0) return { set, skipped };
  const session = await engine.open(bytes);
  try {
    for (const pm of need) {
      const page = await session.getPage(pm.index + 1);
      const dpi = 150;
      const viewport = page.getViewport({ scale: dpi / 72 });
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.floor(viewport.width));
      canvas.height = Math.max(1, Math.floor(viewport.height));
      await page.render({ canvas, viewport, background: 'rgb(255, 255, 255)', annotationMode: 0 }).promise;
      const k = dpi / 72;
      const one = new Map<string, import('../../engine/convert/office-common').PictureData>();
      for (const pic of pm.pictures) {
        const covered = pm.runs.some((r) => overlaps(pic.rect, r.rect) > 0.05 * r.rect.width * r.rect.height);
        if (covered) {
          skipped.push(`Page ${pm.index + 1}: a picture with text drawn over it was left out.`);
          continue;
        }
        const sx = Math.max(0, Math.round(pic.rect.x * k));
        const sy = Math.max(0, Math.round(pic.rect.y * k));
        const sw = Math.min(canvas.width - sx, Math.round(pic.rect.width * k));
        const sh = Math.min(canvas.height - sy, Math.round(pic.rect.height * k));
        if (sw < 2 || sh < 2) continue;
        const part = document.createElement('canvas');
        part.width = sw;
        part.height = sh;
        part.getContext('2d')?.drawImage(canvas, sx, sy, sw, sh, 0, 0, sw, sh);
        one.set(pic.id, { id: pic.id, kind: 'png', data: await canvasBlob(part, 'image/png'), width: sw, height: sh });
        part.width = 0;
      }
      canvas.width = 0;
      if (one.size > 0) set.set(pm.index, one);
    }
  } finally {
    await session.destroy();
  }
  return { set, skipped };
}

export async function convertPdfTo(engine: PdfEngine, bytes: Uint8Array, format: ExportFormat, pages?: number[]): Promise<ExportResult> {
  const model = await readModel(bytes, pages);
  if (format === 'docx' || format === 'pptx' || format === 'html') {
    const { set, skipped } = await cutPictures(engine, bytes, model);
    const r = await exportPdf(bytes, format, { model, pictures: set });
    return { ...r, warnings: [...r.warnings, ...skipped] };
  }
  return exportPdf(bytes, format, { model });
}

const isPng = (d: Uint8Array): boolean => d.length > 8 && d[0] === 0x89 && d[1] === 0x50 && d[2] === 0x4e && d[3] === 0x47;
const isJpeg = (d: Uint8Array): boolean => d.length > 4 && d[0] === 0xff && d[1] === 0xd8 && d[2] === 0xff;

/** A picture as PNG or JPEG bytes the engine can embed: those formats go in unchanged, anything else the browser can decode is re-encoded as PNG. */
export async function normalizePicture(name: string, data: Uint8Array): Promise<ImageInput> {
  if (isPng(data)) return { name, kind: 'png', data };
  if (isJpeg(data) && [1, 3, 6, 8].includes(jpegOrientation(data))) return { name, kind: 'jpeg', data };
  try {
    const bitmap = await createImageBitmap(new Blob([data as BlobPart]), { imageOrientation: 'from-image' });
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('no canvas');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0);
    bitmap.close();
    const png = await canvasBlob(canvas, 'image/png');
    canvas.width = 0;
    return { name, kind: 'png', data: png };
  } catch {
    throw new Error(`${name} is not a picture this application can read (PNG, JPEG, TIFF, GIF, BMP and WebP are supported).`);
  }
}

export interface ImportFile {
  name: string;
  data: Uint8Array;
}
export interface ImportOptions {
  pageSize: PageSize;
  combine: boolean;
  fontSize: number;
  monospace: boolean;
}
export interface ImportOutput {
  name: string;
  bytes: Uint8Array;
  warnings: string[];
  /** The route used: picture, text, office converter. */
  route: 'picture' | 'text' | 'office';
}

const stem = (n: string): string => n.replace(/\.[^.]+$/, '') || 'document';
const extOf = (n: string): string => (/\.([A-Za-z0-9]+)$/.exec(n)?.[1] ?? '').toLowerCase();
const PICTURE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'tif', 'tiff']);

export async function importFiles(
  files: ImportFile[],
  options: ImportOptions,
  office: { available: boolean; convert(bytes: Uint8Array, ext: string): Promise<ConvertResponse> },
  hooks: { onProgress?(done: number, total: number, name: string): void; signal?: AbortSignal } = {},
): Promise<{ outputs: ImportOutput[]; failures: Array<{ name: string; message: string }> }> {
  const outputs: ImportOutput[] = [];
  const failures: Array<{ name: string; message: string }> = [];
  /** The pictures of each file: one, or a TIFF's pages. */
  const pictures: Array<{ name: string; images: ImageInput[]; warnings: string[] }> = [];
  let done = 0;
  for (const f of files) {
    if (hooks.signal?.aborted) {
      failures.push({ name: f.name, message: 'Stopped before this file.' });
      continue;
    }
    hooks.onProgress?.(done++, files.length, f.name);
    const ext = extOf(f.name);
    try {
      if (PICTURE_EXT.has(ext)) {
        if (isTiff(f.data)) {
          const { pages, problems } = await decodeTiff(f.data);
          if (pages.length === 0) throw new Error(problems[0] ?? 'The file has no pages.');
          pictures.push({ name: f.name, images: pages.map((picture) => ({ name: f.name, kind: 'raw', picture })), warnings: problems });
        } else pictures.push({ name: f.name, images: [await normalizePicture(f.name, f.data)], warnings: [] });
      } else if (ext === 'txt') {
        const text = new TextDecoder('utf-8').decode(f.data).replace(/^﻿/, '');
        if (!(await textIsDrawable(text)) && office.available) {
          const r = await office.convert(f.data, 'txt');
          if (!r.ok) throw new Error(r.message);
          outputs.push({ name: `${stem(f.name)}.pdf`, bytes: r.pdf, warnings: [], route: 'office' });
        } else {
          const r = await textToPdf(text, { pageSize: options.pageSize === 'fit' ? 'a4' : options.pageSize, fontSize: options.fontSize, monospace: options.monospace, margin: 54, title: stem(f.name) });
          outputs.push({ name: `${stem(f.name)}.pdf`, bytes: r.bytes, warnings: r.warnings, route: 'text' });
        }
      } else {
        if (!office.available) throw new Error('This needs the office converter (LibreOffice), which was not found on this computer.');
        const r = await office.convert(f.data, ext);
        if (!r.ok) throw new Error(r.message);
        outputs.push({ name: `${stem(f.name)}.pdf`, bytes: r.pdf, warnings: [], route: 'office' });
      }
    } catch (e) {
      failures.push({ name: f.name, message: e instanceof Error ? e.message : 'The file could not be converted.' });
    }
  }
  if (pictures.length > 0) {
    if (options.combine) {
      const r = await imagesToPdf(
        pictures.flatMap((p) => p.images),
        { pageSize: options.pageSize, margin: 36, title: stem(pictures[0]?.name ?? 'pictures') },
      );
      outputs.push({ name: `${stem(pictures[0]?.name ?? 'pictures')}${pictures.length > 1 ? '-and-more' : ''}.pdf`, bytes: r.bytes, warnings: [...pictures.flatMap((p) => p.warnings.map((w) => `${p.name}: ${w}`)), ...r.warnings], route: 'picture' });
    } else {
      for (const p of pictures) {
        const r = await imagesToPdf(p.images, { pageSize: options.pageSize, margin: 36, title: stem(p.name) });
        outputs.push({ name: `${stem(p.name)}.pdf`, bytes: r.bytes, warnings: [...p.warnings, ...r.warnings], route: 'picture' });
      }
    }
  }
  hooks.onProgress?.(files.length, files.length, '');
  return { outputs, failures };
}
