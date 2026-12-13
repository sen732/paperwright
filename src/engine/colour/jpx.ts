/**
 * JPEG 2000 decoding through OpenJPEG (BSD-2-Clause), the decoder Mozilla's pdf.js ships inside `pdfjs-dist` and Paperwright already
 * bundles for display. Nothing is downloaded; the module is loaded on first use.
 */

interface OpenJpegModule {
  _malloc(n: number): number;
  _free(p: number): void;
  writeArrayToMemory(a: Uint8Array, p: number): void;
  _jp2_decode(p: number, size: number, components: number, indexed: boolean, smaskInData: boolean, reduce: number): number;
  imageData?: Uint8ClampedArray | null;
  errorMessages?: string;
}

let loading: Promise<OpenJpegModule | null> | null = null;

async function load(): Promise<OpenJpegModule | null> {
  loading ??= (async () => {
    try {
      // @ts-expect-error the file ships without type declarations
      const mod = (await import('pdfjs-dist/wasm/openjpeg_nowasm_fallback.js')) as { default: (o: object) => Promise<OpenJpegModule> };
      return await mod.default({});
    } catch {
      return null;
    }
  })();
  return loading;
}

/** Interleaved 8-bit samples of a JPEG 2000 image with the given number of colour components, or null when it cannot be decoded. */
export async function decodeJpx(bytes: Uint8Array, components: number): Promise<Uint8Array | null> {
  const m = await load();
  if (!m) return null;
  let ptr = 0;
  try {
    ptr = m._malloc(bytes.length);
    m.writeArrayToMemory(bytes, ptr);
    m.imageData = null as Uint8ClampedArray | null;
    const ret = m._jp2_decode(ptr, bytes.length, components, false, false, 0);
    const out = m.imageData as Uint8ClampedArray | null | undefined;
    m.imageData = null;
    if (ret !== 0 || !out) return null;
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength).slice();
  } catch {
    return null;
  } finally {
    if (ptr) m._free(ptr);
  }
}
