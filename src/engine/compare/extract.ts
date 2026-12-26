/**
 * Reads what a comparison needs from a document: for each page its words (with where they are and how they are set), its
 * pictures (with a hash of their stored data) and its drawn shapes. It uses the same page readers as the text and object editors,
 * so what can be edited can be compared, and the text of a scanned page is its recognized-text layer.
 */

import { PDFRawStream, PDFStream, type PDFDocument, type PDFPageLeaf } from 'pdf-lib';
import { loadForEdit } from '../edit/analyze';
import { listPageObjects } from '../edit/object-edit';
import { N, dictOf, resolve } from '../edit/pdf-objects';
import { listPageText, type TextBlockInfo, type TextRunInfo } from '../edit/text-edit';
import { readExtras } from './extras';
import type { Box, DocumentExtract, PageExtract, PictureInfo, Word } from './types';

const MAX_WORDS_PER_PAGE = 20000;

const fontKey = (name: string): string => name.replace(/^[A-Z]{6}\+/, '');
const isBold = (name: string): boolean => /bold|black|heavy|semibold|demi/i.test(name);
const isItalic = (name: string): boolean => /italic|oblique/i.test(name);

/** A fast 64-bit-ish hash (two FNV-1a lanes) of stored data. */
export function hashBytes(bytes: Uint8Array): string {
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ bytes.length;
  for (let i = 0; i < bytes.length; i++) {
    const v = bytes[i] as number;
    a = Math.imul(a ^ v, 0x01000193) >>> 0;
    b = Math.imul(b ^ v ^ (i & 0xff), 0x85ebca6b) >>> 0;
  }
  return `${a.toString(16).padStart(8, '0')}${b.toString(16).padStart(8, '0')}:${bytes.length}`;
}

function resourceHash(doc: PDFDocument, leaf: PDFPageLeaf, name: string | null): string | null {
  if (!name) return null;
  try {
    const resources = leaf.Resources();
    const xobjects = dictOf(doc.context, resources?.get(N('XObject')));
    const target = resolve(doc.context, xobjects?.get(N(name)));
    if (target instanceof PDFRawStream) return hashBytes(target.contents);
    if (target instanceof PDFStream) return hashBytes(target.getContents());
  } catch {
    // an unreadable picture simply has no hash
  }
  return null;
}

const sameLine = (a: Box, b: Box): boolean => {
  const ca = a.y + a.height / 2;
  const cb = b.y + b.height / 2;
  return Math.abs(ca - cb) < 0.6 * Math.min(a.height, b.height);
};

/** Orders words top to bottom, then left to right within a line. */
function geometric<T extends { rect: Box }>(items: T[]): T[] {
  const sorted = [...items].sort((p, q) => p.rect.y + p.rect.height / 2 - (q.rect.y + q.rect.height / 2));
  const lines: T[][] = [];
  for (const item of sorted) {
    const last = lines[lines.length - 1];
    if (last && sameLine((last[0] as T).rect, item.rect)) last.push(item);
    else lines.push([item]);
  }
  return lines.flatMap((l) => l.sort((p, q) => p.rect.x - q.rect.x));
}

const centre = (b: Box): [number, number] => [b.x + b.width / 2, b.y + b.height / 2];
const inside = (b: Box, [x, y]: [number, number], slack: number): boolean => x >= b.x - slack && x <= b.x + b.width + slack && y >= b.y - slack && y <= b.y + b.height + slack;

interface Piece {
  run: TextRunInfo;
  blockIndex: number;
}

function wordsOfRun(run: TextRunInfo, ocr: boolean): Array<Omit<Word, 'order'>> {
  const text = run.text;
  const q = run.quad;
  const out: Array<Omit<Word, 'order'>> = [];
  if (q.length < 4 || text.length === 0) return out;
  const q0 = q[0] as [number, number];
  const q1 = q[1] as [number, number];
  const q3 = q[3] as [number, number];
  const along: [number, number] = [q1[0] - q0[0], q1[1] - q0[1]];
  const up: [number, number] = [q3[0] - q0[0], q3[1] - q0[1]];
  const length = Math.hypot(along[0], along[1]);
  const height = Math.hypot(up[0], up[1]);
  const name = fontKey(run.fontName);
  const re = /\S+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const ends = run.charEnds;
    const t0 = ends ? (m.index === 0 ? 0 : (ends[m.index - 1] as number)) : m.index / text.length;
    const t1 = ends ? (ends[m.index + m[0].length - 1] as number) : (m.index + m[0].length) / text.length;
    const pts: Array<[number, number]> = [
      [q0[0] + along[0] * t0, q0[1] + along[1] * t0],
      [q0[0] + along[0] * t1, q0[1] + along[1] * t1],
      [q0[0] + along[0] * t1 + up[0], q0[1] + along[1] * t1 + up[1]],
      [q0[0] + along[0] * t0 + up[0], q0[1] + along[1] * t0 + up[1]],
    ];
    const xs = pts.map((p) => p[0]);
    const ys = pts.map((p) => p[1]);
    out.push({
      text: m[0],
      rect: { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) },
      font: name,
      size: Math.round(height * 100) / 100,
      bold: isBold(name),
      italic: isItalic(name),
      source: ocr ? 'ocr' : 'text',
      runOffset: length * t0,
    });
  }
  return out;
}

export async function extractDocument(bytes: Uint8Array, onProgress?: (done: number, total: number) => Promise<void> | void): Promise<DocumentExtract> {
  const { doc } = await loadForEdit(bytes);
  const pages: PageExtract[] = [];
  const total = doc.getPageCount();
  for (let i = 0; i < total; i++) {
    pages.push(extractPage(doc, i));
    if (onProgress && (i % 5 === 4 || i === total - 1)) await onProgress(i + 1, total);
  }
  return { pages, title: doc.getTitle() ?? '', extras: await readExtras(doc) };
}

export function extractPage(doc: PDFDocument, index: number): PageExtract {
  const leaf = doc.getPages()[index]?.node as PDFPageLeaf;
  const rotation = (((doc.getPages()[index]?.getRotation().angle ?? 0) % 360) + 360) % 360;
  const notes: string[] = [];
  const t = listPageText(doc, index, rotation);
  const o = listPageObjects(doc, index, rotation);
  if (t.problem) notes.push(`the text could not be read (${t.problem})`);
  if (t.hasFormObjects) notes.push('text inside grouped drawing objects (form objects) is not compared');
  if (o.problem) notes.push(`the pictures and shapes could not be read (${o.problem})`);
  if (o.truncated) notes.push('the page has more pictures and shapes than are compared');

  const blocks: TextBlockInfo[] = t.blocks;
  const pieces: Piece[] = t.runs
    .filter((r) => r.text.trim().length > 0)
    .map((run) => {
      const c = centre(run.rect);
      let best = -1;
      let bestArea = Infinity;
      blocks.forEach((b, bi) => {
        if (!inside(b.rect, c, 1)) return;
        const area = b.rect.width * b.rect.height;
        if (area < bestArea) ((best = bi), (bestArea = area));
      });
      return { run, blockIndex: best };
    });

  const words: Word[] = [];
  const byBlock = new Map<number, Piece[]>();
  for (const p of pieces) {
    const list = byBlock.get(p.blockIndex) ?? [];
    list.push(p);
    byBlock.set(p.blockIndex, list);
  }
  const blockOrder = [...byBlock.keys()].filter((k) => k >= 0).sort((a, b) => a - b);
  const sequence = [...blockOrder, ...(byBlock.has(-1) ? [-1] : [])];
  let order = 0;
  for (const key of sequence) {
    const group = byBlock.get(key) as Piece[];
    const made: Array<Omit<Word, 'order'>> = [];
    for (const piece of group) {
      const invisible = /invisible text/.test(piece.run.reason ?? '');
      made.push(...wordsOfRun(piece.run, invisible));
    }
    for (const w of geometric(made)) {
      if (words.length >= MAX_WORDS_PER_PAGE) {
        if (!notes.includes('the page has more words than are compared')) notes.push('the page has more words than are compared');
        break;
      }
      words.push({ ...w, order: order++ });
    }
  }

  const ocrChars = words.filter((w) => w.source === 'ocr').reduce((n, w) => n + w.text.length, 0);
  const allChars = words.reduce((n, w) => n + w.text.length, 0);
  const textKind: PageExtract['textKind'] = allChars === 0 ? 'none' : ocrChars * 2 > allChars ? 'ocr' : 'text';

  const pictures: PictureInfo[] = o.objects
    .filter((x) => x.kind === 'image' || x.kind === 'inline-image' || x.kind === 'form')
    .map((x) => ({ kind: x.kind as PictureInfo['kind'], rect: x.rect, pixels: x.pixels, hash: x.kind === 'inline-image' ? null : resourceHash(doc, leaf, x.resource) }));
  const shapes = o.objects.filter((x) => x.kind === 'path').map((x) => ({ rect: x.rect }));
  return { index, width: t.pageWidth, height: t.pageHeight, rotation, words, pictures, shapes, textKind, notes };
}
