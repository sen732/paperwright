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

/**
 * Turns a directory into the string pdf.js wants for `cMapUrl`, `standardFontDataUrl`, `wasmUrl`
 * and `iccUrl`.
 *
 * The contract, read from pdf.js's source (legacy build, `getFactoryUrlProp` and the Node binary
 * data factory): the value must be a string ending in a FORWARD slash ("/"), otherwise
 * `getDocument` throws `Invalid factory url ... must include trailing slash`. pdf.js then appends
 * the file name to the string and calls `fs.readFile(thatString)`, so it must stay a filesystem
 * path: a `file:` URL string would not be readable there. On Windows, `path.sep` is a backslash,
 * which broke every open; Windows accepts forward slashes in paths, so they are used here.
 *
 * `separator` is a parameter so the Windows behaviour can be tested on any platform. Backslashes
 * are only rewritten when the separator IS a backslash, because on POSIX a backslash is a legal
 * file-name character and must not be touched.
 */
export function toPdfJsDirectory(directory: string, separator: string = path.sep): string {
  const normalized = separator === '\\' ? directory.replace(/\\/g, '/') : directory;
  return `${normalized.replace(/\/+$/, '')}/`;
}

function assetDirectory(root: string, name: string): string {
  return toPdfJsDirectory(path.join(root, name));
}

/** The four pdf.js asset directories, in the form pdf.js requires (see `toPdfJsDirectory`). */
export function nodeAssetUrls(): { cMapUrl: string; standardFontDataUrl: string; wasmUrl: string; iccUrl: string } {
  const root = pdfjsPackageDir();
  return {
    cMapUrl: assetDirectory(root, 'cmaps'),
    standardFontDataUrl: assetDirectory(root, 'standard_fonts'),
    wasmUrl: assetDirectory(root, 'wasm'),
    iccUrl: assetDirectory(root, 'iccs'),
  };
}

export function createNodePdfEngine(assets = nodeAssetUrls()): PdfEngine {
  return new PdfEngine({ pdfjs, assets });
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
