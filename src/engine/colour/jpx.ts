/**
 * JPEG 2000 decoding through OpenJPEG (BSD-2-Clause), the decoder Mozilla's pdf.js ships inside `pdfjs-dist` and Paperwright already
 * bundles for display. It goes through pdf.js's own public image decoder (`JpxImage`), which loads OpenJPEG from the folder of pdf.js
 * `wasm` files; nothing is downloaded. The JavaScript build of OpenJPEG is used (as before), so no WebAssembly fetch is needed.
 *
 * (pdfjs-dist 6.5 changed `openjpeg_nowasm_fallback.js` from a complete module into the bare decoder that pdf.js's loader wraps:
 * importing it directly, as this file used to, no longer initialises, so every JPEG 2000 picture was reported as "could not be
 * decoded here". Found on Windows, where the lockfile installs 6.5.)
 */
// @ts-expect-error the file ships without type declarations
import { JpxImage } from 'pdfjs-dist/image_decoders/pdf.image_decoders.mjs';

interface JpxDecoder {
  decode(bytes: Uint8Array, o: { numComponents: number }): Promise<Uint8ClampedArray | Uint8Array | null>;
}
const decoder = JpxImage as unknown as {
  setOptions(o: { useWasm: boolean; useWorkerFetch: boolean; wasmUrl: string }): void;
  instance: JpxDecoder;
};

let folder: string | null | undefined;

/** The folder (a URL ending in "/") that holds pdf.js's `wasm` files. Set by the application when the default does not apply. */
export function setJpxDecoderFolder(url: string): void {
  folder = url.endsWith('/') ? url : `${url}/`;
  decoder.setOptions({ useWasm: false, useWorkerFetch: true, wasmUrl: folder });
}

function defaultFolder(): string | null {
  // Node (tests, scripts): the installed package
  try {
    const resolveUrl = (import.meta as { resolve?: (s: string) => string }).resolve;
    const file = resolveUrl?.('pdfjs-dist/wasm/openjpeg_nowasm_fallback.js');
    if (file && file.startsWith('file:')) return file.slice(0, file.lastIndexOf('/') + 1);
  } catch {
    // not resolvable here (a bundled worker)
  }
  // the application's editing worker sits next to the copied pdf.js files (renderer/pdfjs/wasm/)
  if (typeof location !== 'undefined' && typeof location.href === 'string') return new URL('pdfjs/wasm/', location.href).href;
  return null;
}

/** Interleaved 8-bit samples of a JPEG 2000 image with the given number of colour components, or null when it cannot be decoded. */
export async function decodeJpx(bytes: Uint8Array, components: number): Promise<Uint8Array | null> {
  if (folder === undefined) {
    const f = defaultFolder();
    if (f === null) folder = null;
    else setJpxDecoderFolder(f);
  }
  if (folder === null) return null;
  try {
    const out = await decoder.instance.decode(bytes, { numComponents: components });
    if (!out) return null;
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength).slice();
  } catch {
    return null;
  }
}
