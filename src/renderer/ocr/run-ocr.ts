/**
 * Recognizing a document's pages in the application: each page is drawn (without annotations, so only what is really on the page
 * is read, and nothing that was redacted can come back), the picture is cleaned on a copy, the local engine reads it, and the words
 * are placed on the page. The page itself is never changed by this; the result is a list of words per page for the `ocr-apply` edit.
 */

import type { OcrPagePayload } from '../../engine/edit/ocr-layer';
import { fromRgba, type GrayImage } from '../../engine/ocr/image';
import { DEFAULT_PAGE_OCR, ocrPageImage, type PageOcrOptions } from '../../engine/ocr/pipeline';
import type { PdfEngine } from '../../engine/pdf/engine';
import type { OcrResponse } from '../../shared/ipc';

export interface OcrRunOptions extends PageOcrOptions {
  /** 0-based pages to read; all when omitted. */
  pages?: number[];
  /** Pages that already have real text are left alone unless this is set. */
  includeTextPages: boolean;
  /** Largest picture to make, in pixels (the resolution is lowered for very large pages). */
  maxPixels: number;
}

export const DEFAULT_RUN: OcrRunOptions = { ...DEFAULT_PAGE_OCR, includeTextPages: false, maxPixels: 36_000_000 };

export interface PageReport {
  page: number;
  status: 'recognized' | 'skipped-has-text' | 'blank' | 'unreliable' | 'failed' | 'no-words';
  words: number;
  meanConfidence: number;
  detail: string;
}

export interface OcrApi {
  recognize(png: Uint8Array, o: { languages: string[]; psm: number; dpi: number }, id: string): Promise<OcrResponse>;
  orientation(png: Uint8Array, id: string): Promise<{ rotate: number; confidence: number } | null>;
  cancel(id: string): Promise<void>;
}

export interface OcrRunResult {
  payload: OcrPagePayload[];
  reports: PageReport[];
}

async function canvasPng(g: GrayImage): Promise<Uint8Array> {
  const canvas = document.createElement('canvas');
  canvas.width = g.width;
  canvas.height = g.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('A picture could not be made.');
  const img = ctx.createImageData(g.width, g.height);
  for (let i = 0, j = 0; i < g.data.length; i++, j += 4) {
    const v = g.data[i] as number;
    img.data[j] = v;
    img.data[j + 1] = v;
    img.data[j + 2] = v;
    img.data[j + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  const blob: Blob | null = await new Promise((r) => canvas.toBlob(r, 'image/png'));
  canvas.width = 0;
  if (!blob) throw new Error('A picture could not be made.');
  return new Uint8Array(await blob.arrayBuffer());
}

let counter = 0;

export async function ocrDocument(
  engine: PdfEngine,
  bytes: Uint8Array,
  options: OcrRunOptions,
  api: OcrApi,
  hooks: { signal?: AbortSignal; onProgress?(done: number, total: number, page: number): void } = {},
): Promise<OcrRunResult> {
  const session = await engine.open(bytes);
  const runId = `run${Date.now().toString(36)}${++counter}`;
  const onAbort = (): void => void api.cancel(runId);
  hooks.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const count = (await session.getInfo()).pageCount;
    const wanted = (options.pages ?? Array.from({ length: count }, (_, i) => i)).filter((p) => Number.isInteger(p) && p >= 0 && p < count);
    const payload: OcrPagePayload[] = [];
    const reports: PageReport[] = [];
    for (let k = 0; k < wanted.length; k++) {
      if (hooks.signal?.aborted) throw new Error('Recognition was cancelled.');
      const pageIndex = wanted[k] as number;
      hooks.onProgress?.(k, wanted.length, pageIndex);
      try {
        if (!options.includeTextPages) {
          const text = await session.getText(pageIndex + 1).catch(() => '');
          if (/\S{2,}/.test(typeof text === 'string' ? text : '')) {
            reports.push({ page: pageIndex, status: 'skipped-has-text', words: 0, meanConfidence: 0, detail: 'The page already has text.' });
            continue;
          }
        }
        const page = await session.getPage(pageIndex + 1);
        const natural = page.getViewport({ scale: 1 });
        let dpi = options.dpi;
        const pixels = (natural.width * dpi) / 72 * ((natural.height * dpi) / 72);
        if (pixels > options.maxPixels) dpi = Math.max(72, Math.floor(dpi * Math.sqrt(options.maxPixels / pixels)));
        const viewport = page.getViewport({ scale: dpi / 72 });
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.floor(viewport.width));
        canvas.height = Math.max(1, Math.floor(viewport.height));
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) throw new Error('A picture could not be made.');
        // annotations are not drawn: only the page's own content is read
        await page.render({ canvas, viewport, background: 'rgb(255, 255, 255)', annotationMode: 0 }).promise;
        const gray = fromRgba(ctx.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height);
        canvas.width = 0;
        const result = await ocrPageImage(
          gray,
          { width: viewport.width / (dpi / 72), height: viewport.height / (dpi / 72) },
          { ...options, dpi },
          {
            encodePng: canvasPng,
            recognize: async (png, o) => {
              const r = await api.recognize(png, o, runId);
              if (!r.ok) throw new Error(r.message);
              return r.tsv;
            },
            orientation: (png) => api.orientation(png, runId),
          },
          hooks.signal,
        );
        const a = result.assessment;
        if (a.quality === 'blank') reports.push({ page: pageIndex, status: 'blank', words: 0, meanConfidence: 0, detail: 'The page looks empty.' });
        else if (a.quality === 'unreliable') reports.push({ page: pageIndex, status: 'unreliable', words: 0, meanConfidence: a.meanConfidence, detail: a.reason || 'The result was not reliable, so no text was added.' });
        else if (result.words.length === 0) reports.push({ page: pageIndex, status: 'no-words', words: 0, meanConfidence: 0, detail: 'No words were found.' });
        else {
          payload.push({ page: pageIndex, words: result.words });
          reports.push({ page: pageIndex, status: 'recognized', words: result.words.length, meanConfidence: a.meanConfidence, detail: `${result.quarterTurns ? `turned ${result.quarterTurns * 90}°, ` : ''}${Math.abs(result.skewDegrees) >= 0.3 ? `straightened ${result.skewDegrees.toFixed(1)}°, ` : ''}${dpi} dpi`.replace(/, $/, '') });
        }
      } catch (e) {
        if (hooks.signal?.aborted) throw new Error('Recognition was cancelled.');
        reports.push({ page: pageIndex, status: 'failed', words: 0, meanConfidence: 0, detail: e instanceof Error ? e.message : 'Recognition failed.' });
      }
    }
    hooks.onProgress?.(wanted.length, wanted.length, -1);
    return { payload, reports };
  } finally {
    hooks.signal?.removeEventListener('abort', onAbort);
    await session.destroy();
  }
}
