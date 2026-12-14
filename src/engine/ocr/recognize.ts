/**
 * From what the recognizer reports to words placed on the page. Tesseract's TSV output gives each word with a box in the pixels of
 * the picture it was given; the picture may have been turned or straightened first, so the box is carried back through the
 * recorded map to the original page picture, and from there to points of the page as displayed.
 */

import { apply, type Affine } from './image';

export interface RawWord {
  text: string;
  left: number;
  top: number;
  width: number;
  height: number;
  /** 0–100. */
  conf: number;
  line: string;
}

/** The words (level 5 rows) of a Tesseract TSV. Rows without text or without a confidence are not words. */
export function parseTsv(tsv: string): RawWord[] {
  const out: RawWord[] = [];
  const rows = tsv.split(/\r?\n/);
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i] as string;
    if (r === '') continue;
    const c = r.split('\t');
    if (c.length < 12 || c[0] !== '5') continue;
    const text = (c[11] ?? '').replace(/­/g, '').trim();
    const [left, top, width, height, conf] = [6, 7, 8, 9, 10].map((k) => Number(c[k]));
    if (text === '' || ![left, top, width, height, conf].every(Number.isFinite) || (conf as number) < 0 || (width as number) <= 0 || (height as number) <= 0) continue;
    out.push({ text, left: left as number, top: top as number, width: width as number, height: height as number, conf: conf as number, line: `${c[2]}.${c[3]}.${c[4]}` });
  }
  return out;
}

export interface OcrWord {
  text: string;
  /** Top-left corner of the word's box on the page as displayed, in points from the top-left of the page. */
  x: number;
  y: number;
  width: number;
  height: number;
  /** Direction of the baseline in radians, clockwise on the displayed page (0 = level). */
  angle: number;
  conf: number;
  /** Words with the same value belong to one line of text. */
  line: number;
}

export interface PlaceOptions {
  toOriginal: Affine;
  /** Points per pixel of the original picture. */
  sx: number;
  sy: number;
  minConf: number;
}

export function placeWords(raw: RawWord[], o: PlaceOptions): { words: OcrWord[]; dropped: number } {
  const lineIds = new Map<string, number>();
  const words: OcrWord[] = [];
  let dropped = 0;
  for (const w of raw) {
    if (w.conf < o.minConf) {
      dropped++;
      continue;
    }
    const tl = apply(o.toOriginal, w.left, w.top);
    const tr = apply(o.toOriginal, w.left + w.width, w.top);
    const bl = apply(o.toOriginal, w.left, w.top + w.height);
    const ux = (tr.x - tl.x) * o.sx;
    const uy = (tr.y - tl.y) * o.sy;
    const vx = (bl.x - tl.x) * o.sx;
    const vy = (bl.y - tl.y) * o.sy;
    let id = lineIds.get(w.line);
    if (id === undefined) {
      id = lineIds.size;
      lineIds.set(w.line, id);
    }
    words.push({ text: w.text, x: tl.x * o.sx, y: tl.y * o.sy, width: Math.hypot(ux, uy), height: Math.hypot(vx, vy), angle: Math.atan2(uy, ux), conf: w.conf, line: id });
  }
  return { words, dropped };
}

export type PageQuality = 'text' | 'blank' | 'unreliable';

export interface PageAssessment {
  quality: PageQuality;
  meanConfidence: number;
  words: number;
  reason: string;
}

/**
 * Whether what was recognized is text worth adding to the page. A photograph or a noisy page produces a few scattered short
 * "words" with low confidence: those are not added.
 */
export function assessPage(words: OcrWord[], rawCount: number, blank: boolean, minMeanConfidence: number): PageAssessment {
  if (blank) return { quality: 'blank', meanConfidence: 0, words: 0, reason: 'The page is blank.' };
  if (words.length === 0) return { quality: 'blank', meanConfidence: 0, words: 0, reason: rawCount > 0 ? 'No word was recognized with enough confidence.' : 'No text was found on the page.' };
  const mean = words.reduce((s, w) => s + w.conf, 0) / words.length;
  const real = words.filter((w) => /[\p{L}\p{N}]/u.test(w.text) && (w.text.length > 1 || /[\p{L}\p{N}]/u.test(w.text))).length;
  const shortShare = words.filter((w) => w.text.length <= 2).length / words.length;
  if (mean < minMeanConfidence) return { quality: 'unreliable', meanConfidence: mean, words: words.length, reason: `The recognized text is not reliable (average confidence ${Math.round(mean)}%, below ${minMeanConfidence}%); the page may be a photograph or too faint.` };
  if (words.length < 3 && real < 2) return { quality: 'unreliable', meanConfidence: mean, words: words.length, reason: 'Only a few scattered marks were recognized; the page may be a photograph.' };
  if (shortShare > 0.8 && words.length > 6) return { quality: 'unreliable', meanConfidence: mean, words: words.length, reason: 'Almost everything recognized is one or two characters long; the page may be a photograph or a drawing.' };
  return { quality: 'text', meanConfidence: mean, words: words.length, reason: '' };
}
