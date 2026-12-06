/**
 * PDF fixtures with many lines of real text in known positions, for text-selection tests. Every line is one known
 * string, so a selection can be checked against exactly what the page shows. Genuine PDF files built with pdf-lib.
 */

import { PDFDocument, StandardFonts, degrees, type PDFFont } from 'pdf-lib';

export type Align = 'left' | 'center' | 'right' | 'justify';
export type RunStyle = 'line' | 'word' | 'kerned';

export interface TextPageOptions {
  /** Number of text lines. */
  lines?: number;
  fontSize?: number;
  /** Distance between baselines. */
  leading?: number;
  align?: Align;
  /** How the text is split into content-stream operations. */
  runs?: RunStyle;
  font?: 'Helvetica' | 'Times' | 'Courier';
  size?: { width: number; height: number };
  rotate?: 0 | 90 | 180 | 270;
  /** Prefix so documents can tell their lines apart. */
  tag?: string;
  /** Left and right margin. */
  margin?: number;
}

const WORDS = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet', 'kilo', 'lima', 'mike', 'november', 'oscar', 'papa'];

/** The exact text of line `index` (0-based): a few words, always different from its neighbours. */
export function lineText(tag: string, index: number, words = 7): string {
  const out: string[] = [`${tag}${String(index + 1).padStart(2, '0')}`];
  for (let i = 1; i < words; i++) out.push(WORDS[(index * 5 + i * 3) % WORDS.length] as string);
  return out.join(' ');
}

export async function makeTextBlockPdf(pages: TextPageOptions[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const fonts = new Map<string, PDFFont>();
  const fontFor = async (name: NonNullable<TextPageOptions['font']>): Promise<PDFFont> => {
    let f = fonts.get(name);
    if (!f) {
      f = await doc.embedFont(name === 'Times' ? StandardFonts.TimesRoman : name === 'Courier' ? StandardFonts.Courier : StandardFonts.Helvetica);
      fonts.set(name, f);
    }
    return f;
  };
  for (const options of pages) {
    const size = options.size ?? { width: 612, height: 792 };
    const page = doc.addPage([size.width, size.height]);
    if (options.rotate) page.setRotation(degrees(options.rotate));
    const font = await fontFor(options.font ?? 'Helvetica');
    const fontSize = options.fontSize ?? 12;
    const leading = options.leading ?? fontSize * 1.4;
    const margin = options.margin ?? 72;
    const width = size.width - margin * 2;
    const tag = options.tag ?? 'L';
    const count = options.lines ?? 30;
    const align = options.align ?? 'left';
    for (let i = 0; i < count; i++) {
      const y = size.height - margin - i * leading;
      if (y < margin / 2) break;
      const text = lineText(tag, i);
      const naturalWidth = font.widthOfTextAtSize(text, fontSize);
      let x = margin;
      if (align === 'center') x = margin + (width - naturalWidth) / 2;
      else if (align === 'right') x = margin + width - naturalWidth;
      const words = text.split(' ');
      if (align === 'justify') {
        // Spread the words over the full width, the way justified text is typically produced (one run per word).
        const total = words.reduce((s, w) => s + font.widthOfTextAtSize(w, fontSize), 0);
        const gap = (width - total) / Math.max(1, words.length - 1);
        let wx = margin;
        for (const w of words) {
          page.drawText(w, { x: wx, y, size: fontSize, font });
          wx += font.widthOfTextAtSize(w, fontSize) + gap;
        }
        continue;
      }
      if ((options.runs ?? 'line') === 'word') {
        let wx = x;
        for (const w of words) {
          page.drawText(w, { x: wx, y, size: fontSize, font });
          wx += font.widthOfTextAtSize(w + ' ', fontSize);
        }
      } else {
        page.drawText(text, { x, y, size: fontSize, font });
      }
    }
  }
  return doc.save();
}
