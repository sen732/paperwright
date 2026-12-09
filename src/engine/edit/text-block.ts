/**
 * Editing a whole paragraph. The new text is wrapped to the paragraph's own width with the font's real character widths and
 * written back into the lines the paragraph already has: each line's characters are replaced by the same checked, read-back
 * edit used for a single run, lines that are no longer needed are emptied, and lines that are needed beyond the last one are
 * added just below it. Nothing else on the page is moved; if the new lines would run into other content, or the paragraph
 * cannot be re-wrapped without moving other text, the edit is refused and the file is left alone.
 */

import { type PDFDict, type PDFDocument } from 'pdf-lib';
import { PaperwrightError } from '../../shared/errors';
import { invert, readPageObjects } from '../content/objects';
import { multiply, type Matrix, type TextRun } from '../content/text-runs';
import { hexString } from '../content/tokenizer';
import { visibleBox } from './page-boxes';
import { TextEditSession, bytesOf, groupLines, type ByteEdit } from './text-edit';
import { blockAlignment, blockIssue, isSmallCap, lineRight, lineText, paragraphText, smallCapsOf, wrapParagraph } from './text-layout';
import type { EditWarning } from './types';

const refuse = (detail: string): PaperwrightError => new PaperwrightError('edit-invalid-selection', `This text cannot be edited: ${detail}.`);
const MAX_TEXT = 20000;
const MAX_NEW_LINES = 200;

export interface BlockEditRequest {
  page: number;
  /** The lines of the paragraph as listed: the ids of their runs and the text each run had. */
  lines: Array<{ runs: string[]; texts: string[] }>;
  /** The new text of the whole paragraph (lines are joined with spaces). */
  text: string;
}

const fmt = (n: number): string => (Math.round(n * 1e6) / 1e6).toString();

export function editBlockText(doc: PDFDocument, leaf: PDFDict, request: BlockEditRequest): { warnings: EditWarning[] } {
  const ctx = doc.context;
  if (typeof request.text !== 'string' || request.text.length > MAX_TEXT) throw refuse('the new text is too long');
  if (/[\u0000-\u001f\u007f]/.test(request.text)) throw refuse('the new text has a line break or control character');
  if (!Array.isArray(request.lines) || request.lines.length === 0) throw refuse('the paragraph is not described correctly');
  const session = new TextEditSession(doc, leaf);
  const streams = session.streams;
  const page = session.page;
  const byId = new Map(page.runs.map((r) => [r.id, r] as const));
  const block: TextRun[][] = request.lines.map((line) => {
    if (line.runs.length === 0 || line.runs.length !== line.texts.length) throw refuse('the paragraph is not described correctly');
    return line.runs.map((id, i) => {
      const run = byId.get(id);
      if (!run) throw refuse('that text is no longer on the page');
      if (run.text !== line.texts[i]) throw refuse('the text on the page is not what you were editing; it has changed');
      if (!run.editable) throw refuse(run.reason ?? 'it is not editable');
      return run;
    });
  });
  const issue = blockIssue(block, page.runs);
  if (issue) throw refuse(issue);

  const runs = block.flat();
  // Small capitals: capitals at full size, the other letters as smaller capitals. The text is handled as typed (small letters in
  // lower case) and every character is written at the size it has on the page.
  const caps = smallCapsOf(runs);
  const reference = (caps ? runs.find((r) => !isSmallCap(r, caps)) : runs[0]) as TextRun;
  const smallRun = caps ? (runs.find((r) => isSmallCap(r, caps)) as TextRun) : reference;
  const font = reference.font;
  const scale = Math.abs(reference.matrix[0]);
  const unit = reference.fontSize * scale;
  const { tc, tw, tz } = reference.spacing;
  const used = session.used(font);
  // Digits, punctuation and spaces take the size most of them have on the page now.
  let neutralSmall = true;
  if (caps) {
    let small = 0;
    let big = 0;
    for (const r of runs) for (const ch of r.text) if (!/\p{L}/u.test(ch)) (isSmallCap(r, caps) ? small++ : big++);
    neutralSmall = small >= big;
  }
  const kindOf = (ch: string): 'big' | 'small' => (!caps ? 'big' : /\p{Ll}/u.test(ch) ? 'small' : /\p{Lu}/u.test(ch) ? 'big' : neutralSmall ? 'small' : 'big');
  const glyphOf = (ch: string): string => (caps && /\p{Ll}/u.test(ch) ? ch.toUpperCase() : ch);
  const sizeOf = (ch: string): number => (kindOf(ch) === 'small' ? smallRun.fontSize : reference.fontSize);
  const widthCache = new Map<string, number>();
  const codeOf = (ch: string): number => {
    const encoded = font.encode(glyphOf(ch), used);
    if ('missing' in encoded) throw refuse(`the font “${font.baseFont || reference.fontResource}” does not have the character “${glyphOf(ch)}”${font.subset ? ' (this PDF keeps only the letters it uses from the font)' : ''}`);
    if (encoded.codes.length !== 1) throw refuse(`the character “${ch}” is not written as one character in this font`);
    return encoded.codes[0] as number;
  };
  const measure = {
    char(ch: string): number {
      const known = widthCache.get(ch);
      if (known !== undefined) return known;
      const code = codeOf(ch);
      const w = (((font.width(code) / 1000) * sizeOf(ch) + tc + (font.bytesPerCode === 1 && code === 32 ? tw : 0)) * (tz / 100)) * scale;
      widthCache.set(ch, w);
      return w;
    },
  };

  const oldLines = block.map((line) => lineText(line, caps));
  const oldText = paragraphText(oldLines);
  const newText = request.text.replace(/\s+$/, '');
  if (newText === oldText) throw refuse('the text is unchanged');
  if (newText.trim().length === 0) throw refuse('the paragraph would be left empty; delete it with the object tools or leave some text');

  // Geometry in the page's own units. Lines run along +x; later lines are lower (smaller y).
  const first = block[0] as TextRun[];
  const last = block[block.length - 1] as TextRun[];
  const firstLeft = (first[0] as TextRun).matrix[4];
  const bodyLeft = block.length > 1 ? (block[1] as TextRun[])[0]!.matrix[4] : firstLeft;
  const lastLeft = (last[0] as TextRun).matrix[4];
  const lastBaseline = (last[0] as TextRun).matrix[5];
  const leading = block.length > 1 ? (first[0] as TextRun).matrix[5] - (block[1] as TextRun[])[0]!.matrix[5] : 1.2 * unit;
  const blockRight = Math.max(...block.map((l) => lineRight(l)));
  const { crop } = visibleBox(ctx, leaf);
  const ascent = (font.ascent ?? 0.78) * unit;
  const descent = (font.descent ?? -0.22) * unit;
  const inBlock = new Set(runs.map((r) => r.id));
  // Decorative text (a diagonal or translucent watermark) is drawn behind or over the body on purpose: it is not in the way.
  const others = page.runs.filter((r) => !inBlock.has(r.id) && r.text.trim().length > 0 && !r.decorative);
  let objects: Array<{ x0: number; y0: number; x1: number; y1: number }> = [];
  try {
    const pageArea = (crop.x1 - crop.x0) * (crop.y1 - crop.y0);
    objects = readPageObjects(ctx, leaf, streams)
      .objects.filter((o) => (o.kind === 'image' || o.kind === 'inline-image') && (o.box.x1 - o.box.x0) * (o.box.y1 - o.box.y0) < 0.3 * pageArea)
      .map((o) => o.box);
  } catch {
    // Objects are only used to keep new lines off pictures; without them the text obstacles still apply.
  }
  const obstacles = [...others.map((r) => r.box), ...objects];
  const overlaps = (a: { x0: number; y0: number; x1: number; y1: number }, b: { x0: number; y0: number; x1: number; y1: number }): boolean => a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;

  // How the paragraph lines up decides where each line starts: on the left edge, or so that it stays centred / against the right edge.
  const align = blockAlignment(block, crop);
  if (caps && align === 'justify') throw refuse('it is set in small capitals and justified, and spreading small capitals over the line is not supported yet, so it can only be edited one line at a time');
  const placeAll = align !== 'left' || caps !== null;
  const leftMost = Math.min(...block.map((l) => (l[0] as TextRun).matrix[4]));
  const centre = (leftMost + blockRight) / 2;
  // Width available. A paragraph of several lines keeps its width; a single line may grow to the next obstacle or the margin.
  let right = blockRight;
  let edge = bodyLeft;
  if (align === 'center') {
    const half = block.length === 1 ? Math.max((blockRight - leftMost) / 2, Math.min(centre - crop.x0 - 36, crop.x1 - 36 - centre)) : (blockRight - leftMost) / 2;
    right = centre + half;
    edge = centre - half;
  } else if (align === 'right') {
    edge = leftMost;
  } else if (block.length === 1) {
    const band = { x0: blockRight, x1: crop.x1, y0: lastBaseline + descent, y1: lastBaseline + ascent };
    const hits = obstacles.filter((o) => overlaps(o, band)).map((o) => o.x0 - 0.5 * unit);
    right = Math.max(blockRight, Math.min(crop.x1 - 36, ...(hits.length > 0 ? hits : [Infinity])));
  }
  const centred = align === 'center' || align === 'right';
  const newLines = wrapParagraph(newText, centred ? right - edge : right - firstLeft, right - (centred ? edge : bodyLeft), measure);
  if (newLines.length > MAX_NEW_LINES) throw refuse('the new text needs too many lines');
  const widthOf = (s: string): number => Array.from(s).reduce((sum, ch) => sum + measure.char(ch), 0);

  // Extra lines go straight below the last line, in the same left edge; they must not touch anything else.
  const extra = Math.max(0, newLines.length - block.length);
  const clear = (k: number): boolean => {
    const base = lastBaseline - k * leading;
    const box = { x0: centred ? edge : bodyLeft, x1: right, y0: base + descent, y1: base + ascent };
    return !obstacles.some((o) => overlaps(o, box)) && box.y0 >= crop.y0;
  };
  for (let k = 1; k <= extra; k++) {
    if (!clear(k)) throw refuse(`the new text needs ${extra} more line${extra === 1 ? '' : 's'} but the space below the paragraph is used by other content or the page edge, and nothing else is moved`);
  }
  const lastRun = runs[runs.length - 1] as TextRun;
  const inverse = invert(lastRun.ctm);
  const refMatrix = (first[0] as TextRun).matrix;
  const baselineOf = (i: number): number => (i < block.length ? ((block[i] as TextRun[])[0] as TextRun).matrix[5] : lastBaseline - (i - block.length + 1) * leading);

  // Lines written as new text operations: every line that changes in a centred, right-aligned or justified paragraph (its start
  // depends on its length), and the lines beyond the last one in any paragraph.
  /** Text operations in the written lines: one per line, or one per stretch of one size in small capitals. */
  let operations = 0;
  const placedLine = (text: string, i: number): string => {
    if (!inverse) throw refuse('the position of the text on the page cannot be worked out');
    const w = widthOf(text);
    const x = align === 'center' ? centre - w / 2 : align === 'right' ? right - w : i === 0 ? firstLeft : bodyLeft;
    const tm = multiply([refMatrix[0], refMatrix[1], refMatrix[2], refMatrix[3], x, baselineOf(i)], inverse);
    const encode = (t: string): string => {
      const encoded = font.encode(t, used);
      if ('missing' in encoded) throw refuse(`the font does not have the character “${encoded.missing[0]}”`);
      return hexString(bytesOf(encoded.codes, font.bytesPerCode));
    };
    if (caps) {
      // Written piece by piece, each stretch of characters at its own size, in the page's own font.
      const name = '/' + reference.fontResource.replace(/[^A-Za-z0-9_.+-]/g, (c) => `#${c.charCodeAt(0).toString(16).padStart(2, '0')}`);
      const pieces: Array<{ kind: 'big' | 'small'; codes: number[] }> = [];
      for (const ch of Array.from(text)) {
        const kind = kindOf(ch);
        const code = codeOf(ch);
        const last = pieces[pieces.length - 1];
        if (last && last.kind === kind) last.codes.push(code);
        else pieces.push({ kind, codes: [code] });
      }
      const body = pieces.map((p) => `${name} ${fmt(p.kind === 'small' ? smallRun.fontSize : reference.fontSize)} Tf ${hexString(bytesOf(p.codes, font.bytesPerCode))} Tj`).join(' ');
      operations += pieces.length;
      return `\n${tm.map(fmt).join(' ')} Tm ${body}`;
    }
    // A justified line (every one but the last) is spread over the full width by widening its spaces.
    const gaps = text.split(' ');
    if (align === 'justify' && !caps && i < newLines.length - 1 && gaps.length > 1) {
      const target = right - (i === 0 ? firstLeft : bodyLeft);
      const more = target - w;
      if (more > 0.01) {
        const adjust = -((more / (gaps.length - 1)) / (scale * reference.fontSize * (tz / 100))) * 1000;
        const parts = gaps.map((g, k) => (k < gaps.length - 1 ? `${encode(`${g} `)} ${fmt(adjust)}` : encode(g)));
        operations++;
        return `\n${tm.map(fmt).join(' ')} Tm [${parts.join(' ')}] TJ`;
      }
    }
    operations++;
    return `\n${tm.map(fmt).join(' ')} Tm ${encode(text)} Tj`;
  };

  // 1. Existing lines. In a left-aligned paragraph the new text goes into each line's first run and the other runs of the
  // line are emptied; otherwise the line's runs are emptied and the new line is written below. A line that comes out exactly
  // as it was is not touched at all (its kerning and spacing stay as written).
  const planned: Array<{ run: TextRun; text: string }> = [];
  const edits: ByteEdit[] = [];
  let insert = '';
  // Written lines go after the old ones, so from the first changed line on, every line of such a paragraph is rewritten: the
  // order of the page's text stays top to bottom.
  const same = (i: number): boolean => i < newLines.length && (newLines[i] as string) === (oldLines[i] as string).replace(/\s+$/, '');
  let firstChanged = 0;
  while (firstChanged < block.length && same(firstChanged)) firstChanged++;
  block.forEach((line, i) => {
    const target = i < newLines.length ? (newLines[i] as string) : '';
    if (same(i) && (!placeAll || i < firstChanged)) return;
    const place = placeAll && target !== '';
    if (place) {
      insert += placedLine(target, i);
    }
    line.forEach((run, j) => {
      const text = j === 0 && !place ? target : '';
      if (run.text === text) return;
      const p = session.plan(run, text);
      planned.push(p.planned);
      edits.push(p.edit);
    });
  });

  // 2. Lines beyond the last one: new text operations just below it.
  for (let k = block.length; k < newLines.length; k++) {
    insert += placedLine(newLines[k] as string, k);
  }
  if (insert !== '') {
    const op = session.ops(lastRun.streamIndex)[lastRun.opIndex];
    if (!op) throw refuse('the page changed while it was being edited');
    // Then the text state is put back as it was.
    insert += `\n${lastRun.tlmAfter.map(fmt).join(' ')} Tm`;
    if (caps) insert += ` /${lastRun.fontResource.replace(/[^A-Za-z0-9_.+-]/g, (c) => `#${c.charCodeAt(0).toString(16).padStart(2, '0')}`)} ${fmt(lastRun.fontSize)} Tf`;
    edits.push({ streamIndex: lastRun.streamIndex, s: op.e, e: op.e, text: insert });
  }

  // 3. Make all the changes together, read the page back: the paragraph's text, in order, must now be exactly the new lines.
  const after = session.commit(planned, edits, operations);
  const firstIndex = after.runs.findIndex((r) => r.streamIndex === (runs[0] as TextRun).streamIndex && r.opIndex === (runs[0] as TextRun).opIndex);
  const lastIndex = after.runs.findIndex((r) => r.streamIndex === lastRun.streamIndex && r.opIndex === lastRun.opIndex);
  if (firstIndex < 0 || lastIndex < firstIndex) throw refuse('the result did not read back as expected, so it was not applied');
  const readBack = after.runs.slice(firstIndex, lastIndex + 1 + operations).filter((r) => r.text.length > 0);
  const wanted = newLines.map((l) => l.replace(/\s+$/, ''));
  const got = groupLines(readBack).map((l) => lineText(l, caps).replace(/\s+$/, ''));
  const squash = (t: string): string => (caps ? t.toLowerCase() : t).replace(/\s+/g, '');
  if (got.join('\n') !== wanted.join('\n') && squash(readBack.map((r) => r.text).join('')) !== squash(wanted.join(''))) {
    throw refuse('the result did not read back as the new text, so it was not applied');
  }

  const warnings: EditWarning[] = [];
  if (extra > 0) warnings.push({ code: 'text-grew', message: `The paragraph now takes ${extra} more line${extra === 1 ? '' : 's'}. Nothing below it was moved.` });
  if (newLines.length < block.length) warnings.push({ code: 'text-shrank', message: `The paragraph now takes ${block.length - newLines.length} fewer line${block.length - newLines.length === 1 ? '' : 's'}; the space it left was not filled.` });
  return { warnings };
}
