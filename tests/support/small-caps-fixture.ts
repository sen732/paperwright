/**
 * A page set the way a word processor writes small capitals (Windows report: Merged2.pdf, page 2): every glyph is its own text
 * operation, full capitals at 20 pt and the other letters as capitals at 15 pt, the space glyph is mapped to a tab in the font's
 * ToUnicode map, and the paragraph is centred. The font is an embedded subset (the program is a placeholder; it is never rendered).
 */

import { buildPdf, type0Subset } from './text-edit-fixtures';

export const BIG = 20;
export const SMALL = 15;
export const SPACE_CODE = 3;

/** Times New Roman / Liberation Serif capital widths (thousandths of an em). */
const CAPITALS: Record<string, number> = { A: 722, B: 667, C: 667, D: 722, E: 611, F: 556, G: 722, H: 722, I: 333, J: 389, K: 722, L: 611, M: 889, N: 722, O: 722, P: 556, Q: 722, R: 667, S: 556, T: 611, U: 722, V: 722, W: 944, X: 722, Y: 722, Z: 611 };
export function glyphWidth(ch: string): number {
  if (ch === ' ') return 250;
  if (/[0-9]/.test(ch)) return 500;
  if (/[.,;:'!]/.test(ch)) return 250;
  return CAPITALS[ch] ?? 600;
}

/** Characters every page of the fixture can show (a subset font only holds the glyphs the document used). */
export const codeOf = (ch: string): number => (ch === ' ' ? SPACE_CODE : ch.toUpperCase().charCodeAt(0));

export interface SmallCapsOptions {
  text: string;
  /** Left edge for left-aligned paragraphs, or the centre line for centred ones. */
  align?: 'center' | 'left';
  /** What the space glyph's ToUnicode entry says: the tab of the report, or a plain space. */
  spaceAs?: '\t' | ' ';
  top?: number;
  width?: number;
  /** Extra content after the paragraph (a table caption below it, say). */
  extra?: string;
  /** Letters beyond those in `text` that the font should hold. */
  alsoUses?: string;
  leading?: number;
  /** Tag every small letter with its lower-case form as replacement text, as some browsers do. */
  tagged?: boolean;
}

export interface Laid {
  lines: string[];
  ops: string[];
}

/** Width of a character as the page sets it: capitals at 20 pt, letters at 15 pt as capitals, everything else at 15 pt. */
const sizeOf = (ch: string): number => (/\p{Lu}/u.test(ch) ? BIG : SMALL);
const widthOf = (s: string): number => Array.from(s).reduce((n, ch) => n + (glyphWidth(ch.toUpperCase()) / 1000) * sizeOf(ch), 0);

export function layout(options: SmallCapsOptions): Laid {
  const { text, align = 'center', top = 700, width = 420, leading = 26 } = options;
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(' ')) {
    const next = line === '' ? word : `${line} ${word}`;
    if (line !== '' && widthOf(next) > width) {
      lines.push(line);
      line = word;
    } else line = next;
  }
  lines.push(line);
  const ops: string[] = [];
  const hex = (ch: string): string => codeOf(ch).toString(16).padStart(4, '0');
  lines.forEach((l, i) => {
    let x = align === 'center' ? 306 - widthOf(l) / 2 : 90;
    const y = top - i * leading;
    for (const ch of Array.from(l)) {
      const size = sizeOf(ch);
      const op = `/F1 ${size} Tf 1 0 0 1 ${x.toFixed(3)} ${y} Tm <${hex(ch)}> Tj`;
      ops.push(options.tagged && size === SMALL && /\p{L}/u.test(ch) ? `/Span <</ActualText (${ch})>> BDC ${op} EMC` : op);
      x += (glyphWidth(ch.toUpperCase()) / 1000) * size;
    }
  });
  return { lines, ops };
}

export async function smallCapsPdf(options: SmallCapsOptions): Promise<Uint8Array> {
  const { ops } = layout(options);
  const chars = new Set([...(options.text + (options.alsoUses ?? '')).toUpperCase()]);
  const map: Record<number, string> = {};
  const widths: Record<number, number> = {};
  for (const ch of chars) {
    if (ch === ' ') {
      map[SPACE_CODE] = options.spaceAs ?? '\t';
      widths[SPACE_CODE] = 250;
    } else {
      map[ch.charCodeAt(0)] = ch;
      widths[ch.charCodeAt(0)] = glyphWidth(ch);
    }
  }
  const content = `BT\n${ops.join('\n')}\nET${options.extra ? `\n${options.extra}` : ''}`;
  return buildPdf([{ content, fonts: [type0Subset(map, { base: 'AAAAAA+LiberationSerif', widths })] }]);
}

export const SENTENCE = 'It is the 41st Millennium. For more than a hundred centuries the Emperor has sat immobile on the Golden Throne of Earth. He is the master of mankind by the will of the gods, and master of a million worlds by the might of his inexhaustible armies.';
