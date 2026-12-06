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
import { multiply, pageContentStreams, readPageText, type ContentStream, type Matrix, type TextRun } from '../content/text-runs';
import { ContentSyntaxError, hexString, parseContent, replaceRanges } from '../content/tokenizer';
import { writeContentStreams } from './content-write';
import { visibleBox } from './page-boxes';
import { bytesOf, editRunText, groupLines, usedCodesInDocument } from './text-edit';
import { blockIssue, lineRight, lineText, paragraphText, wrapParagraph } from './text-layout';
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
  const streams = pageContentStreams(ctx, leaf);
  let page;
  try {
    page = readPageText(ctx, leaf, streams);
  } catch (error) {
    if (error instanceof ContentSyntaxError) throw refuse(`the page's drawing instructions could not be read safely (${error.message})`);
    throw error;
  }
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
  const reference = runs[0] as TextRun;
  const font = reference.font;
  const scale = Math.abs(reference.matrix[0]);
  const unit = reference.fontSize * scale;
  const { tc, tw, tz } = reference.spacing;
  const used = usedCodesInDocument(doc, font, page);
  const widthCache = new Map<string, number>();
  const measure = {
    char(ch: string): number {
      const known = widthCache.get(ch);
      if (known !== undefined) return known;
      const encoded = font.encode(ch, used);
      if ('missing' in encoded) throw refuse(`the font “${font.baseFont || reference.fontResource}” does not have the character “${ch}”${font.subset ? ' (this PDF keeps only the letters it uses from the font)' : ''}`);
      if (encoded.codes.length !== 1) throw refuse(`the character “${ch}” is not written as one character in this font`);
      const code = encoded.codes[0] as number;
      const w = (((font.width(code) / 1000) * reference.fontSize + tc + (font.bytesPerCode === 1 && code === 32 ? tw : 0)) * (tz / 100)) * scale;
      widthCache.set(ch, w);
      return w;
    },
  };

  const oldLines = block.map((line) => lineText(line));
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
  const others = page.runs.filter((r) => !inBlock.has(r.id) && r.text.trim().length > 0);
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

  // Width available. A paragraph of several lines keeps its width; a single line may grow to the next obstacle or the margin.
  let right = blockRight;
  if (block.length === 1) {
    const band = { x0: blockRight, x1: crop.x1, y0: lastBaseline + descent, y1: lastBaseline + ascent };
    const hits = obstacles.filter((o) => overlaps(o, band)).map((o) => o.x0 - 0.5 * unit);
    right = Math.max(blockRight, Math.min(crop.x1 - 36, ...(hits.length > 0 ? hits : [Infinity])));
  }
  const newLines = wrapParagraph(newText, right - firstLeft, right - bodyLeft, measure);
  if (newLines.length > MAX_NEW_LINES) throw refuse('the new text needs too many lines');

  // Extra lines go straight below the last line, in the same left edge; they must not touch anything else.
  const extra = Math.max(0, newLines.length - block.length);
  const clear = (k: number): boolean => {
    const base = lastBaseline - k * leading;
    const box = { x0: bodyLeft, x1: right, y0: base + descent, y1: base + ascent };
    return !obstacles.some((o) => overlaps(o, box)) && box.y0 >= crop.y0;
  };
  for (let k = 1; k <= extra; k++) {
    if (!clear(k)) throw refuse(`the new text needs ${extra} more line${extra === 1 ? '' : 's'} but the space below the paragraph is used by other content or the page edge, and nothing else is moved`);
  }
  const lastRun = runs[runs.length - 1] as TextRun;

  // 1. Existing lines: the new text goes into each line's first run, the other runs of the line are emptied.
  block.forEach((line, i) => {
    const target = i < newLines.length ? (newLines[i] as string) : '';
    // A line that comes out exactly as it was is not touched at all (its kerning and spacing stay as written).
    if (i < newLines.length && target === (oldLines[i] as string).replace(/\s+$/, '')) return;
    line.forEach((run, j) => {
      const text = j === 0 ? target : '';
      if (run.text === text) return;
      editRunText(doc, leaf, 0, { page: request.page, run: run.id, expected: run.text, text });
    });
  });

  // 2. Lines beyond the last one: new text operations just below it, then the text state is put back as it was.
  if (extra > 0) {
    const streams2 = pageContentStreams(ctx, leaf);
    const stream = streams2[lastRun.streamIndex] as ContentStream;
    const op = parseContent(stream.bytes)[lastRun.opIndex];
    if (!op) throw refuse('the page changed while it was being edited');
    const inverse = invert(lastRun.ctm);
    if (!inverse) throw refuse('the position of the text on the page cannot be worked out');
    const m = (last[0] as TextRun).matrix;
    let insert = '';
    for (let k = 1; k <= extra; k++) {
      const text = newLines[block.length - 1 + k] as string;
      const encoded = font.encode(text, used);
      if ('missing' in encoded) throw refuse(`the font does not have the character “${encoded.missing[0]}”`);
      const placed: Matrix = [m[0], m[1], m[2], m[3], lastLeft, m[5] - k * leading];
      const tm = multiply(placed, inverse);
      insert += `\n${tm.map(fmt).join(' ')} Tm ${hexString(bytesOf(encoded.codes, font.bytesPerCode))} Tj`;
    }
    insert += `\n${lastRun.tlmAfter.map(fmt).join(' ')} Tm`;
    const bytes = replaceRanges(stream.bytes, [{ s: op.e, e: op.e, text: insert }]);
    writeContentStreams(ctx, leaf, streams2, new Map([[lastRun.streamIndex, bytes]]));
  }

  // 3. Read the page back: the paragraph's text, in order, must now be exactly the new lines.
  let after;
  try {
    after = readPageText(ctx, leaf, pageContentStreams(ctx, leaf));
  } catch {
    throw refuse('the result could not be read back, so it was not applied');
  }
  const firstIndex = after.runs.findIndex((r) => r.id === reference.id);
  const lastIndex = after.runs.findIndex((r) => r.id === lastRun.id);
  if (firstIndex < 0 || lastIndex < firstIndex) throw refuse('the result did not read back as expected, so it was not applied');
  const readBack = after.runs.slice(firstIndex, lastIndex + 1 + extra).filter((r) => r.text.length > 0);
  const lines = groupLines(readBack).map((l) => lineText(l).replace(/\s+$/, ''));
  const wanted = newLines.map((l) => l.replace(/\s+$/, ''));
  if (lines.join('\n') !== wanted.join('\n') && readBack.map((r) => r.text).join('').replace(/\s+/g, '') !== wanted.join('').replace(/\s+/g, '')) {
    throw refuse('the result did not read back as the new text, so it was not applied');
  }
  if (after.runs.length !== page.runs.length + extra) throw refuse('the result changed the number of text operations unexpectedly, so it was not applied');

  const warnings: EditWarning[] = [];
  if (extra > 0) warnings.push({ code: 'text-grew', message: `The paragraph now takes ${extra} more line${extra === 1 ? '' : 's'}. Nothing below it was moved.` });
  if (newLines.length < block.length) warnings.push({ code: 'text-shrank', message: `The paragraph now takes ${block.length - newLines.length} fewer line${block.length - newLines.length === 1 ? '' : 's'}; the space it left was not filled.` });
  return { warnings };
}
