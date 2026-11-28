/**
 * Node-only wiring for the PDF engine: the legacy pdf.js build (which renders
 * through @napi-rs/canvas, a prebuilt-binary package, avoiding the node-canvas
 * native-compilation problems of the previous implementation), with pdf.js's
 * bundled fonts, CMaps, ICC profiles and WASM decoders read from disk.
 *
 * Used by background workers and by the test suite. Not bundled into the renderer.
 */

import { createRequire } from 'node:module';
import path from 'node:path';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { PdfEngine, type PdfDocumentSession } from '../pdf/engine';

const require = createRequire(import.meta.url);

/** Directory of the installed pdfjs-dist package. */
export function pdfjsPackageDir(): string {
  return path.dirname(require.resolve('pdfjs-dist/package.json'));
}

function dirWithSeparator(...parts: string[]): string {
  return path.join(...parts) + path.sep;
}

export function createNodePdfEngine(): PdfEngine {
  const root = pdfjsPackageDir();
  return new PdfEngine({
    pdfjs,
    assets: {
      cMapUrl: dirWithSeparator(root, 'cmaps'),
      standardFontDataUrl: dirWithSeparator(root, 'standard_fonts'),
      wasmUrl: dirWithSeparator(root, 'wasm'),
      iccUrl: dirWithSeparator(root, 'iccs'),
    },
  });
}

/** Creates a canvas compatible with pdf.js rendering in Node. */
export function createNodeCanvas(session: PdfDocumentSession, width = 1, height = 1): HTMLCanvasElement {
  const factory = session.proxy.canvasFactory as {
    create(width: number, height: number): { canvas: unknown };
  };
  return factory.create(width, height).canvas as HTMLCanvasElement;
}

/** RGBA of one pixel of a Node canvas. */
export function readPixel(
  canvas: HTMLCanvasElement,
  x: number,
  y: number,
): { r: number; g: number; b: number; a: number } {
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('canvas has no 2d context');
  const data = ctx.getImageData(x, y, 1, 1).data;
  return { r: data[0] ?? 0, g: data[1] ?? 0, b: data[2] ?? 0, a: data[3] ?? 0 };
}
