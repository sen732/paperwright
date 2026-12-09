/**
 * One page that carries everything a real "Merged" document can put around small capitals:
 *  - a paragraph set glyph by glyph in 20 pt / 15 pt capitals whose space glyph is mapped to a tab (see small-caps-fixture.ts),
 *  - ordinary Helvetica body text underneath,
 *  - a diagonal translucent watermark (45 degrees, fill alpha 0.25) that crosses the body text,
 *  - an unrelated raster image and a stroked vector rectangle.
 * The watermark and the graphics are separate content streams so that a test can tell exactly what an edit may and may not touch.
 */

import { PDFDict, PDFName } from 'pdf-lib';
import { buildPdf, helvetica, type0Subset, type BuiltFont } from './text-edit-fixtures';
import { codeOf, glyphWidth, layout, SPACE_CODE } from './small-caps-fixture';

export const PARAGRAPH = 'It is the 41st Millennium. For more than a hundred centuries the Emperor has sat immobile on the Golden Throne of Earth.';
export const BODY_LINES = Array.from({ length: 12 }, (_, i) => `Body line ${i + 1}: the committee reviewed clause ${i + 1} of the agreement and nobody objected to it.`);

/** The watermark stream: translucent red, rotated 45 degrees, anchored at (130, 230). */
export const WATERMARK_STREAM = 'q\n/GS1 gs\n1 0 0 rg\nBT\n/F3 96 Tf\n0.7071 0.7071 -0.7071 0.7071 130 230 Tm\n(DRAFT) Tj\nET\nQ';
/** The unrelated graphics: a raster image scaled to 120 x 80 pt at (400, 120) and a blue stroked rectangle. */
export const GRAPHICS_STREAM = 'q\n120 0 0 80 400 120 cm\n/Im1 Do\nQ\nq\n0 0 1 RG\n3 w\n60 100 100 60 re\nS\nQ';

const IMAGE_W = 8;
const IMAGE_H = 8;
/** A recognisable 8 x 8 RGB gradient. */
export const imageBytes = (): Uint8Array => {
  const out = new Uint8Array(IMAGE_W * IMAGE_H * 3);
  for (let y = 0; y < IMAGE_H; y++)
    for (let x = 0; x < IMAGE_W; x++) out.set([x * 36, y * 36, 255 - x * 20 - y * 20], (y * IMAGE_W + x) * 3);
  return out;
};

const bold = (): BuiltFont => ({
  name: 'F3',
  build: (doc) => doc.context.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica-Bold', Encoding: 'WinAnsiEncoding' }) as PDFDict,
});

export async function smallCapsPageWithWatermark(): Promise<Uint8Array> {
  const { ops } = layout({ text: PARAGRAPH, top: 730, width: 420, leading: 26 });
  const body = BODY_LINES.map((t, i) => `BT /F2 12 Tf 72 ${520 - i * 16} Td (${t}) Tj ET`).join('\n');
  const content = `BT\n${ops.join('\n')}\nET\n${body}`;
  const map: Record<number, string> = {};
  const widths: Record<number, number> = {};
  for (const ch of new Set([...PARAGRAPH.toUpperCase(), ...'SO IT IS. ' .toUpperCase()])) {
    if (ch === ' ') {
      map[SPACE_CODE] = '\t';
      widths[SPACE_CODE] = 250;
    } else {
      map[codeOf(ch)] = ch;
      widths[codeOf(ch)] = glyphWidth(ch);
    }
  }
  const small = type0Subset(map, { base: 'AAAAAA+LiberationSerif', widths });
  const bytes = await buildPdf([
    {
      content: [content, WATERMARK_STREAM, GRAPHICS_STREAM],
      fonts: [small, helvetica('F2'), bold()],
      xobjects: {
        Im1: (doc) =>
          doc.context.register(
            doc.context.flateStream(imageBytes(), { Type: 'XObject', Subtype: 'Image', Width: IMAGE_W, Height: IMAGE_H, ColorSpace: 'DeviceRGB', BitsPerComponent: 8 } as never),
          ),
      },
    },
  ]);
  return addTranslucency(bytes);
}

/** buildPdf has no ExtGState support: add /GS1 (fill and stroke alpha 0.25) to the page resources. */
async function addTranslucency(bytes: Uint8Array): Promise<Uint8Array> {
  const { PDFDocument } = await import('pdf-lib');
  const doc = await PDFDocument.load(bytes);
  const leaf = doc.getPages()[0]!.node;
  const resources = leaf.get(PDFName.of('Resources')) as PDFDict;
  const gs = doc.context.obj({ GS1: doc.context.register(doc.context.obj({ Type: 'ExtGState', ca: 0.25, CA: 0.25 })) });
  resources.set(PDFName.of('ExtGState'), gs);
  return doc.save({ useObjectStreams: false });
}

