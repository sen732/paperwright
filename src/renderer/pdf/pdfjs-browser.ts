/**
 * Browser wiring for the PDF engine: the standard pdf.js build with its worker
 * and data files served from the app's own origin (nothing comes from a CDN).
 */

import * as pdfjs from 'pdfjs-dist';
import { PdfEngine } from '../../engine/pdf/engine';

export const PDFJS_ASSET_DIR = 'pdfjs/';

let engine: PdfEngine | null = null;

export function getBrowserPdfEngine(baseUrl: string = document.baseURI): PdfEngine {
  if (engine) return engine;
  const asset = (name: string): string => new URL(`${PDFJS_ASSET_DIR}${name}`, baseUrl).href;
  pdfjs.GlobalWorkerOptions.workerSrc = asset('pdf.worker.min.mjs');
  engine = new PdfEngine({
    pdfjs,
    assets: {
      cMapUrl: asset('cmaps/'),
      standardFontDataUrl: asset('standard_fonts/'),
      wasmUrl: asset('wasm/'),
      iccUrl: asset('iccs/'),
    },
  });
  return engine;
}

export { pdfjs };
