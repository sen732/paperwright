/**
 * What the converters work from: each page's paragraphs (text with the typeface, size, weight, colour, alignment and place the
 * PDF gave it), its lines and individual text runs (for tables), and where its pictures are. It is read with the same page reader
 * the text editor uses, so what can be edited can be converted, and text that cannot be read is counted and reported.
 */

import { PaperwrightError } from '../../shared/errors';
import { loadForEdit } from '../edit/analyze';
import { listPageObjects } from '../edit/object-edit';
import { listPageText } from '../edit/text-edit';

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface Para {
  text: string;
  rect: Rect;
  fontFamily: string;
  fontSize: number;
  bold: boolean;
  italic: boolean;
  color: string | null;
  align: 'left' | 'center' | 'right' | 'justify';
  /** Left edge of the first line and of the following lines, points from the page's left edge. */
  firstLeft: number;
  bodyLeft: number;
  leading: number;
  /** 1–3 for text that is clearly a heading (larger than the body text and bold or much larger). */
  heading: 1 | 2 | 3 | null;
  segments: Segment[] | null;
}
export interface LineModel {
  text: string;
  rect: Rect;
  fontSize: number;
}
export interface RunModel {
  text: string;
  rect: Rect;
  fontSize: number;
  bold: boolean;
  italic: boolean;
}
/** A stretch of a paragraph in one style (only present when the paragraph mixes styles and the pieces add up to its text). */
export interface Segment {
  text: string;
  bold: boolean;
  italic: boolean;
}
export interface PicturePlace {
  id: string;
  rect: Rect;
  pixels: { width: number; height: number } | null;
}
export interface PageModel {
  index: number;
  width: number;
  height: number;
  paras: Para[];
  lines: LineModel[];
  runs: RunModel[];
  pictures: PicturePlace[];
  /** Characters on the page that were read as text, and how many of them are in the paragraphs. */
  textChars: number;
  convertedChars: number;
  notes: string[];
}
export interface DocumentModel {
  pages: PageModel[];
  title: string;
  warnings: string[];
}

const strip = (s: string): string => s.replace(/\s+/g, '');
const isBold = (name: string): boolean => /bold|black|heavy|semibold|demi/i.test(name);
const isItalic = (name: string): boolean => /italic|oblique/i.test(name);

function segmentsOf(lines: Array<{ runs: string[]; texts: string[] }>, info: Map<string, { fontName: string }>, whole: string): Segment[] | null {
  const out: Segment[] = [];
  lines.forEach((line, li) => {
    line.runs.forEach((id, k) => {
      const name = info.get(id)?.fontName ?? '';
      const text = (line.texts[k] ?? '') + (k === line.runs.length - 1 && li < lines.length - 1 ? ' ' : '');
      const last = out[out.length - 1];
      const bold = isBold(name);
      const italic = isItalic(name);
      if (last && last.bold === bold && last.italic === italic) last.text += text;
      else out.push({ text, bold, italic });
    });
  });
  if (out.length < 2) return null;
  // only trusted when the pieces spell the paragraph (the paragraph text may have joined hyphenated words)
  return strip(out.map((x) => x.text).join('')) === strip(whole) ? out : null;
}

export async function readModel(bytes: Uint8Array, pages?: number[]): Promise<DocumentModel> {
  const loaded = await loadForEdit(bytes);
  const doc = loaded.doc;
  const count = doc.getPageCount();
  const wanted = pages ?? Array.from({ length: count }, (_, i) => i);
  const warnings: string[] = [];
  const out: PageModel[] = [];
  for (const i of wanted) {
    if (!Number.isInteger(i) || i < 0 || i >= count) throw new PaperwrightError('edit-invalid-selection', 'A chosen page does not exist.');
    const rotation = ((doc.getPages()[i]?.getRotation().angle ?? 0) % 360 + 360) % 360;
    const t = listPageText(doc, i, rotation);
    const o = listPageObjects(doc, i, rotation);
    const notes: string[] = [];
    if (t.problem) notes.push(`the text could not be read (${t.problem})`);
    if (t.hasFormObjects) notes.push('text inside grouped drawing objects (form objects) is not converted');
    if (o.problem) notes.push(`the pictures could not be located (${o.problem})`);
    const bodySize = (() => {
      const sizes = new Map<number, number>();
      for (const b of t.blocks) sizes.set(Math.round(b.fontSize * 2) / 2, (sizes.get(Math.round(b.fontSize * 2) / 2) ?? 0) + strip(b.text).length);
      let best = 0;
      let bestN = -1;
      for (const [s, n] of sizes) if (n > bestN) ((best = s), (bestN = n));
      return best;
    })();
    const sizesAbove = [...new Set(t.blocks.filter((b) => b.fontSize > bodySize * 1.15).map((b) => Math.round(b.fontSize * 2) / 2))].sort((a, b) => b - a);
    const runInfo = new Map(t.runs.map((r) => [r.id, r]));
    const paras: Para[] = t.blocks
      .filter((b) => b.text.trim().length > 0)
      .map((b) => {
        const level = sizesAbove.indexOf(Math.round(b.fontSize * 2) / 2);
        const isHeading = level >= 0 && level < 3 && b.lines.length <= 3 && (b.bold || b.fontSize > bodySize * 1.3);
        return {
          text: b.text,
          rect: b.rect,
          fontFamily: b.fontFamily,
          fontSize: b.fontSize,
          bold: b.bold,
          italic: b.italic,
          color: b.color,
          align: b.align,
          firstLeft: b.rect.x + (b.firstLeft - b.bodyLeft > 0 ? b.firstLeft - b.bodyLeft : 0),
          bodyLeft: b.rect.x,
          leading: b.leading,
          heading: isHeading ? ((level + 1) as 1 | 2 | 3) : null,
          segments: b.mixedStyles ? segmentsOf(b.lines, runInfo, b.text) : null,
        };
      });
    const textChars = t.runs.reduce((n, r) => n + strip(r.text).length, 0);
    const convertedChars = paras.reduce((n, p) => n + strip(p.text).length, 0);
    if (convertedChars < textChars) notes.push(`${textChars - convertedChars} of ${textChars} characters of text could not be placed in paragraphs (text that cannot be edited, for example text turned on the page or tagged with replacement text)`);
    out.push({
      index: i,
      width: t.pageWidth,
      height: t.pageHeight,
      paras,
      lines: t.lines.map((l) => ({ text: l.text, rect: l.rect, fontSize: l.fontSize })),
      runs: t.runs.map((r) => ({ text: r.text, rect: r.rect, fontSize: r.fontSize, bold: isBold(r.fontName), italic: isItalic(r.fontName) })),
      pictures: o.objects.filter((x) => x.kind === 'image' || x.kind === 'inline-image').map((x) => ({ id: x.id, rect: x.rect, pixels: x.pixels })),
      textChars,
      convertedChars,
      notes,
    });
  }
  const info = doc.getTitle();
  return { pages: out, title: info ?? '', warnings };
}
