/**
 * JPEG 2000 decoding through OpenJPEG (BSD-2-Clause), the decoder Mozilla's pdf.js ships inside `pdfjs-dist` and Paperwright already
 * bundles for display. Nothing is downloaded; the module is loaded on first use.
 */

/** What the compiled decoder offers. The one-letter names are those of the build in the pinned `pdfjs-dist` (see its worker file). */
interface OpenJpegExports {
  /** Memory. */
  i: { buffer: ArrayBuffer; grow(pages: number): number };
  /** Start-up. */
  j(): void;
  k(size: number): number;
  l(pointer: number): void;
  /** Decode: pointer, size, components, indexed, smaskInData, reduce, padComponents. 0 is success. */
  m(pointer: number, size: number, components: number, indexed: boolean, smaskInData: boolean, reduce: number, pad: boolean): number;
}

interface OpenJpegModule {
  decode(bytes: Uint8Array, components: number): Uint8Array | null;
}

const PAGE = 65536;
const MAX_MEMORY = 2147483648;

/** The small amount of host code the decoder needs around it: memory growth, taking the picture out, and nowhere to print to. */
function host(instantiate: (imports: object) => OpenJpegExports): OpenJpegModule {
  let picture: Uint8ClampedArray | null = null;
  const imports = {
    a: () => undefined, // an error message (a failed decode also says so by its return value)
    b: (_fd: number, list: number, count: number, written: number): number => {
      const view = new DataView(wasm.i.buffer);
      let total = 0;
      for (let n = 0; n < count; n++) total += view.getUint32(list + n * 8 + 4, true);
      view.setUint32(written, total, true);
      return 0;
    },
    c: (wanted: number): boolean => {
      const need = wanted >>> 0;
      const have = wasm.i.buffer.byteLength;
      if (need > MAX_MEMORY) return false;
      const target = Math.min(MAX_MEMORY, Math.max(need, Math.min(Math.floor(have * 1.2), need + 100663296)));
      try {
        wasm.i.grow(Math.ceil((target - have) / PAGE));
        return true;
      } catch {
        return false;
      }
    },
    d: () => 70, // no files to seek in
    e: () => undefined, // a warning
    f: (pointer: number, size: number) => {
      picture = new Uint8ClampedArray(wasm.i.buffer.slice(pointer, pointer + size));
    },
    g: (pointer: number, index: number, components: number, pixels: number) => {
      const from = new Int32Array(wasm.i.buffer, pointer, pixels);
      if (picture) for (let i = 0, j = index; i < pixels; i++, j += components) picture[j] = from[i] as number;
    },
    h: (size: number) => {
      picture = new Uint8ClampedArray(size);
    },
  };
  const wasm = instantiate({ a: imports });
  wasm.j();
  return {
    decode(bytes, components) {
      picture = null;
      const pointer = wasm.k(bytes.length);
      try {
        new Uint8Array(wasm.i.buffer).set(bytes, pointer);
        const failed = wasm.m(pointer, bytes.length, components, false, false, 0, true) !== 0;
        const out = picture as Uint8ClampedArray | null;
        return failed || !out ? null : new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
      } finally {
        picture = null;
        wasm.l(pointer);
      }
    },
  };
}

let loading: Promise<OpenJpegModule | null> | null = null;

async function load(): Promise<OpenJpegModule | null> {
  loading ??= (async () => {
    try {
      // @ts-expect-error the file ships without type declarations
      const mod = (await import('pdfjs-dist/wasm/openjpeg_nowasm_fallback.js')) as { default: (imports: object) => OpenJpegExports };
      return host(mod.default);
    } catch {
      return null;
    }
  })();
  return loading;
}

/** Interleaved 8-bit samples of a JPEG 2000 image with the given number of colour components, or null when it cannot be decoded. */
export async function decodeJpx(bytes: Uint8Array, components: number): Promise<Uint8Array | null> {
  const m = await load();
  try {
    return m?.decode(bytes, components) ?? null;
  } catch {
    // a decoder that failed half-way may hold damaged state: the next picture starts with a new one
    loading = null;
    return null;
  }
}
