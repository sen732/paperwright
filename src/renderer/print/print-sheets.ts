/**
 * Draws the sheets of a print job with pdf.js, and hands them to the browser's printing. The sheets go into a container that only
 * shows on paper, while everything else of the interface only shows on the screen (see "Printing" in styles.css).
 */

import type { PdfDocumentSession } from '../../engine/pdf/engine';
import type { PrintSheet } from '../../engine/print/layout';
import { totalRotation, type Rotation } from '../../shared/geometry';

export const PRINT_DPI = 300;
/** What a document that only allows low-quality printing is printed at (the PDF specification's "degraded" printing). */
export const LOW_QUALITY_DPI = 150;
const MAX_SHEET_PIXELS = 60_000_000;

export interface DrawOptions {
  comments: boolean;
  grey: boolean;
}

/** One sheet on a new canvas. */
export async function drawSheet(session: PdfDocumentSession, sheet: PrintSheet, dpi: number, options: DrawOptions): Promise<HTMLCanvasElement> {
  let k = dpi / 72;
  const pixels = sheet.width * k * sheet.height * k;
  if (pixels > MAX_SHEET_PIXELS) k *= Math.sqrt(MAX_SHEET_PIXELS / pixels);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(sheet.width * k));
  canvas.height = Math.max(1, Math.round(sheet.height * k));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('The page could not be drawn.');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  for (const item of sheet.items) {
    const left = Math.max(item.x, item.clip.x);
    const top = Math.max(item.y, item.clip.y);
    const right = Math.min(item.x + item.width, item.clip.x + item.clip.width);
    const bottom = Math.min(item.y + item.height, item.clip.y + item.clip.height);
    if (right <= left || bottom <= top) continue;
    const page = await session.getPage(item.page + 1);
    const part = document.createElement('canvas');
    part.width = Math.max(1, Math.round((right - left) * k));
    part.height = Math.max(1, Math.round((bottom - top) * k));
    const viewport = page.getViewport({
      scale: item.scale * k,
      rotation: totalRotation(page.rotate, item.turn as Rotation),
      offsetX: (item.x - left) * k,
      offsetY: (item.y - top) * k,
    });
    // annotation modes of pdf.js: 0 draws none, 1 draws them; the print intent honours each comment's and layer's print setting
    await page.render({ canvas: part, viewport, background: 'rgb(255, 255, 255)', intent: 'print', annotationMode: options.comments ? 1 : 0 }).promise;
    ctx.drawImage(part, Math.round(left * k), Math.round(top * k));
    part.width = 0;
    page.cleanup();
  }
  if (options.grey) {
    const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const d = image.data;
    for (let i = 0; i < d.length; i += 4) {
      const y = 0.2126 * (d[i] as number) + 0.7152 * (d[i + 1] as number) + 0.0722 * (d[i + 2] as number);
      d[i] = y;
      d[i + 1] = y;
      d[i + 2] = y;
    }
    ctx.putImageData(image, 0, 0);
  }
  return canvas;
}

/** Sheets waiting to be printed. `dispose` takes them away again. */
export interface PreparedPrint {
  dispose(): void;
}

export async function prepareSheets(session: PdfDocumentSession, sheets: readonly PrintSheet[], dpi: number, options: DrawOptions, control: { signal: AbortSignal; onProgress(done: number): void }): Promise<PreparedPrint> {
  const first = sheets[0];
  if (!first) throw new Error('There are no pages to print.');
  const host = document.createElement('div');
  host.className = 'pw-print';
  host.setAttribute('aria-hidden', 'true');
  const urls: string[] = [];
  // a constructed style sheet: the content security policy allows no style elements
  const paper = new CSSStyleSheet();
  paper.replaceSync(`@page { size: ${first.width}pt ${first.height}pt; margin: 0; } @media print { .pw-print-sheet { width: ${first.width}pt; height: ${first.height}pt; } }`);
  const dispose = (): void => {
    host.remove();
    for (const url of urls) URL.revokeObjectURL(url);
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== paper);
  };
  try {
    for (const [i, sheet] of sheets.entries()) {
      control.signal.throwIfAborted();
      const canvas = await drawSheet(session, sheet, dpi, options);
      const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/jpeg', 0.95));
      canvas.width = 0;
      if (!blob) throw new Error('A page could not be prepared for printing.');
      const url = URL.createObjectURL(blob);
      urls.push(url);
      const box = document.createElement('div');
      box.className = 'pw-print-sheet';
      const img = document.createElement('img');
      img.alt = '';
      img.src = url;
      box.append(img);
      host.append(box);
      control.onProgress(i + 1);
    }
    control.signal.throwIfAborted();
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, paper];
    document.body.append(host);
    await Promise.all(Array.from(host.querySelectorAll('img'), (img) => img.decode()));
    control.signal.throwIfAborted();
    return { dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}
