/** Fixtures for the optimizer: pictures of raw samples placed at known sizes. */

import { PDFDocument, PDFName, StandardFonts } from 'pdf-lib';

const N = PDFName.of;

/** Deterministic photo-like samples: smooth colour with a little noise, so they compress like real pictures. */
export function samples(w: number, h: number, comps: number): Uint8Array {
  const out = new Uint8Array(w * h * comps);
  let seed = 12345;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      for (let c = 0; c < comps; c++) {
        seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
        out[(y * w + x) * comps + c] = Math.min(255, Math.floor(40 + (x * 150) / w + (y * 50) / h + c * 20 + ((seed >>> 16) & 15)));
      }
  return out;
}

export async function withPictures(opts: { copies?: number; size?: number; smask?: boolean; inAnnotation?: boolean; jpeg?: boolean } = {}): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const ctx = doc.context;
  const size = opts.size ?? 1200;
  const copies = opts.copies ?? 1;
  const page = doc.addPage([612, 792]);
  const xo: Record<string, unknown> = {};
  let content = 'BT /F1 14 Tf 60 740 Td (Optimization test page) Tj ET\n';
  for (let i = 0; i < copies; i++) {
    const dict: Record<string, unknown> = { Type: 'XObject', Subtype: 'Image', Width: size, Height: size, ColorSpace: 'DeviceRGB', BitsPerComponent: 8 };
    if (opts.smask) {
      const m = ctx.register(ctx.flateStream(samples(size, size, 1), { Type: 'XObject', Subtype: 'Image', Width: size, Height: size, ColorSpace: 'DeviceGray', BitsPerComponent: 8 } as never));
      dict.SMask = m;
    }
    const ref = ctx.register(ctx.flateStream(samples(size, size, 3), dict as never));
    xo[`Im${i}`] = ref;
    // 2 x 2 inch at 1200 px: 600 dpi
    content += `q 144 0 0 144 ${60 + i * 150} 500 cm /Im${i} Do Q\n`;
  }
  page.node.set(N('Resources'), ctx.obj({ Font: { F1: font.ref }, XObject: xo } as never));
  page.node.set(N('Contents'), ctx.register(ctx.flateStream(content)));
  return doc.save({ useObjectStreams: false });
}

