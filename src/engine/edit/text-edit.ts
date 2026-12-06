/**
 * Editing text that is already in a page: the characters of one text-showing operation are replaced in the page's
 * own content stream. Nothing is drawn over the page, no other operation is touched, and the edit is refused (with the
 * reason) whenever the font cannot show the new characters or the old ones cannot be read for certain.
 */

import { type PDFContext, type PDFDict, type PDFDocument } from 'pdf-lib';
import { PaperwrightError } from '../../shared/errors';
import { ContentSyntaxError, hexString, parseContent, replaceRanges, type Token } from '../content/tokenizer';
import { pageContentStreams, readPageText, type ContentStream, type PageText, type TextRun } from '../content/text-runs';
import type { TextFont } from '../content/fonts';
import { writeContentStreams } from './content-write';
import { visibleBox } from './page-boxes';
import { blockIssue, lineText, paragraphText, planBlocks } from './text-layout';
import type { EditWarning } from './types';

const refuse = (detail: string): PaperwrightError => new PaperwrightError('edit-invalid-selection', `This text cannot be edited: ${detail}.`);

export interface TextRunInfo {
  id: string;
  text: string;
  editable: boolean;
  reason: string | null;
  fontName: string;
  fontSize: number;
  /** Where it is on the page as shown: points from the top-left of the visible page. */
  rect: { x: number; y: number; width: number; height: number };
  /** The exact outline of the text as shown (four corners), which for rotated text is much smaller than `rect`. */
  quad: Array<[number, number]>;
}

/**
 * Text that reads as one line: runs that follow each other on the same baseline with no gap between them (word processors
 * often write a sentence as many small operations). It is edited as one piece, and the change is spread back over the runs.
 */
export interface TextLineInfo {
  /** Ids of its runs, in order. */
  runs: string[];
  /** The text of each run, in order (what the edit is checked against). */
  texts: string[];
  text: string;
  fontSize: number;
  rect: TextRunInfo['rect'];
}

/** A paragraph: lines that belong together and can be edited as one text. */
export interface TextBlockInfo {
  lines: TextLineInfo[];
  /** The paragraph's text (lines joined with spaces). */
  text: string;
  rect: TextRunInfo['rect'];
  fontSize: number;
  /** Distance between lines, points on the page as shown. */
  leading: number;
  /** Baseline of the first line, points from the top of the page as shown. */
  baseline: number;
  /** Left edge of the first line and of the others, points from the left of the page as shown (along the line's direction). */
  firstLeft: number;
  bodyLeft: number;
  fontFamily: string;
  bold: boolean;
  italic: boolean;
  color: string | null;
  /** True when the whole paragraph can be re-wrapped; otherwise `reason` says why and its lines are edited one by one. */
  reflowable: boolean;
  reason: string | null;
}

export interface TextRunListing {
  /** Size of the visible page as shown, in points. */
  pageWidth: number;
  pageHeight: number;
  runs: TextRunInfo[];
  /** The editable text, grouped into lines. */
  lines: TextLineInfo[];
  /** The editable text, grouped into paragraphs. */
  blocks: TextBlockInfo[];
  /** Why the page's text could not be read at all, or null. */
  problem: string | null;
  /** True when the page draws form objects, whose text is not listed. */
  hasFormObjects: boolean;
}

function toDisplay(box: { x0: number; y0: number; x1: number; y1: number }, rotation: number, x: number, y: number): [number, number] {
  switch (rotation) {
    case 90:
      return [y - box.y0, x - box.x0];
    case 180:
      return [box.x1 - x, y - box.y0];
    case 270:
      return [box.y1 - y, box.x1 - x];
    default:
      return [x - box.x0, box.y1 - y];
  }
}

export function displayRect(ctx: PDFContext, page: PDFDict, rotation: number, run: Pick<TextRun, 'box'>): TextRunInfo['rect'] {
  const { crop } = visibleBox(ctx, page);
  const corners = [
    toDisplay(crop, rotation, run.box.x0, run.box.y0),
    toDisplay(crop, rotation, run.box.x1, run.box.y0),
    toDisplay(crop, rotation, run.box.x1, run.box.y1),
    toDisplay(crop, rotation, run.box.x0, run.box.y1),
  ];
  const xs = corners.map((c) => c[0]);
  const ys = corners.map((c) => c[1]);
  return { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
}

const JOIN_GAP = 0.12;
const em = (r: TextRun): number => r.fontSize * Math.abs(r.matrix[0]);

function joins(a: TextRun, b: TextRun): boolean {
  const ea = em(a);
  const eb = em(b);
  if (!(ea > 0) || Math.abs(ea - eb) > 0.1 * ea) return false;
  if (Math.abs(a.matrix[5] - b.matrix[5]) > 0.15 * ea) return false;
  const gap = b.matrix[4] - (a.matrix[4] + a.advance);
  return Math.abs(gap) <= JOIN_GAP * ea;
}

/** Groups consecutive editable runs that continue one another. A run that cannot be edited ends a line. */
export function groupLines(runs: readonly TextRun[]): TextRun[][] {
  const groups: TextRun[][] = [];
  let current: TextRun[] = [];
  const flush = (): void => {
    if (current.some((r) => r.text.trim().length > 0)) groups.push(current);
    current = [];
  };
  for (const r of runs) {
    if (!r.editable) {
      flush();
      continue;
    }
    const previous = current[current.length - 1];
    if (previous && !joins(previous, r)) flush();
    current.push(r);
  }
  flush();
  return groups;
}

/** Lists the text of one page for the interface. */
export function listPageText(doc: PDFDocument, pageIndex: number, rotation: number): TextRunListing {
  const leaf = doc.getPages()[pageIndex]?.node;
  if (!leaf) throw refuse('that page does not exist');
  const { crop } = visibleBox(doc.context, leaf);
  const landscape = rotation === 90 || rotation === 270;
  const pageWidth = landscape ? crop.y1 - crop.y0 : crop.x1 - crop.x0;
  const pageHeight = landscape ? crop.x1 - crop.x0 : crop.y1 - crop.y0;
  try {
    const text = readPageText(doc.context, leaf, pageContentStreams(doc.context, leaf));
    const lineGroups = groupLines(text.runs);
    const blocks = planBlocks(lineGroups);
    const lineInfo = (group: TextRun[]): TextLineInfo => {
      const rects = group.map((r) => displayRect(doc.context, leaf, rotation, r));
      const x0 = Math.min(...rects.map((r) => r.x));
      const y0 = Math.min(...rects.map((r) => r.y));
      const x1 = Math.max(...rects.map((r) => r.x + r.width));
      const y1 = Math.max(...rects.map((r) => r.y + r.height));
      return { runs: group.map((r) => r.id), texts: group.map((r) => r.text), text: lineText(group), fontSize: (group[0] as TextRun).fontSize, rect: { x: x0, y: y0, width: x1 - x0, height: y1 - y0 } };
    };
    const blockInfo = (block: TextRun[][]): TextBlockInfo => {
      const infos = block.map((g) => lineInfo(g));
      const x0 = Math.min(...infos.map((l) => l.rect.x));
      const y0 = Math.min(...infos.map((l) => l.rect.y));
      const x1 = Math.max(...infos.map((l) => l.rect.x + l.rect.width));
      const y1 = Math.max(...infos.map((l) => l.rect.y + l.rect.height));
      const ref = (block[0] as TextRun[])[0] as TextRun;
      const scale = Math.hypot(ref.matrix[0], ref.matrix[1]);
      const origin = (run: TextRun): [number, number] => toDisplay(visibleBox(doc.context, leaf).crop, rotation, run.matrix[4], run.matrix[5]);
      const secondLine = block[1] as TextRun[] | undefined;
      const baseline = origin(ref)[1];
      const leading = secondLine ? Math.abs(origin(secondLine[0] as TextRun)[1] - baseline) : 1.2 * ref.fontSize * scale;
      const name = ref.font?.baseFont || ref.fontResource || '';
      const issue = blockIssue(block, text.runs);
      return {
        lines: infos,
        text: paragraphText(infos.map((l) => l.text)),
        rect: { x: x0, y: y0, width: x1 - x0, height: y1 - y0 },
        fontSize: ref.fontSize * scale,
        leading,
        baseline,
        firstLeft: origin(ref)[0],
        bodyLeft: origin(secondLine ? (secondLine[0] as TextRun) : ref)[0],
        fontFamily: /courier|mono/i.test(name) ? 'Courier New, Courier, monospace' : /times|serif|georgia|garamond|cambria|palatino|minion/i.test(name) && !/sans/i.test(name) ? 'Times New Roman, Times, serif' : 'Arial, Helvetica, sans-serif',
        bold: /bold|black|heavy|semibold/i.test(name),
        italic: /italic|oblique/i.test(name),
        color: ref.color,
        reflowable: issue === null,
        reason: issue,
      };
    };
    return {
      pageWidth,
      pageHeight,
      runs: text.runs
        .filter((r) => r.text.trim().length > 0)
        .map((r) => ({ id: r.id, text: r.text, editable: r.editable, reason: r.reason, fontName: r.font?.baseFont || r.fontResource, fontSize: r.fontSize, rect: displayRect(doc.context, leaf, rotation, r), quad: r.quad.map(([x, y]) => toDisplay(visibleBox(doc.context, leaf).crop, rotation, x, y)) })),
      lines: lineGroups.map((group) => lineInfo(group)),
      blocks: blocks.map((b) => blockInfo(b)),
      problem: null,
      hasFormObjects: text.hasFormObjects,
    };
  } catch (error) {
    if (error instanceof ContentSyntaxError) return { pageWidth, pageHeight, runs: [], lines: [], blocks: [], problem: `the page's drawing instructions could not be read safely: ${error.message}`, hasFormObjects: false };
    throw error;
  }
}

/** Codes of the font used anywhere in the document, so that a subset font is only asked for glyphs it holds. */
export function usedCodesInDocument(doc: PDFDocument, font: TextFont, onPage: PageText): ReadonlySet<number> {
  const used = new Set<number>(font.ref ? (onPage.usedCodes.get(font.ref) ?? []) : []);
  if (!font.ref || !(font.subset || font.embedded)) return used;
  const cache = new Map<string, TextFont>();
  for (const page of doc.getPages()) {
    try {
      const t = readPageText(doc.context, page.node, pageContentStreams(doc.context, page.node), cache);
      for (const c of t.usedCodes.get(font.ref) ?? []) used.add(c);
    } catch {
      // A page that cannot be read adds nothing to what is known to be used; the edit stays conservative.
    }
  }
  return used;
}

export function bytesOf(codes: number[], perCode: 1 | 2): Uint8Array {
  const out = new Uint8Array(codes.length * perCode);
  codes.forEach((c, i) => {
    if (perCode === 2) {
      out[2 * i] = (c >> 8) & 255;
      out[2 * i + 1] = c & 255;
    } else out[i] = c & 255;
  });
  return out;
}

/**
 * The replacement operand text for a TJ array. Strings and kerning numbers before the changed span stay in front, the new
 * characters follow as one string, and what comes after the changed span stays behind it. Kerning inside the changed
 * span goes with the characters it was between. A number exactly at an edge of the span stays with the unchanged side.
 */
function rebuildArray(array: Extract<Token, { t: 'arr' }>, perCode: 1 | 2, prefix: number, oldLength: number, suffix: number, middle: number[], source: Uint8Array): string {
  const suffixStart = oldLength - suffix;
  const front: string[] = [];
  const back: string[] = [];
  const hex = (codes: number[]): string => hexString(bytesOf(codes, perCode));
  let pos = 0;
  for (const t of array.items) {
    if (t.t === 'num') {
      const written = String.fromCharCode(...source.subarray(t.s, t.e));
      if (pos <= prefix) front.push(written);
      else if (pos >= suffixStart) back.push(written);
    } else if (t.t === 'str') {
      const codes: number[] = [];
      for (let i = 0; i < t.v.length; i += perCode) codes.push(perCode === 2 ? ((t.v[i] as number) << 8) | (t.v[i + 1] ?? 0) : (t.v[i] as number));
      const head = codes.filter((_, i) => pos + i < prefix);
      const tail = codes.filter((_, i) => pos + i >= suffixStart);
      if (head.length > 0) front.push(hex(head));
      if (tail.length > 0) back.push(hex(tail));
      pos += codes.length;
    }
  }
  return `[${[...front, ...(middle.length > 0 ? [hex(middle)] : []), ...back].join(' ')}]`;
}

export interface TextEditRequest {
  page: number;
  run: string;
  /** What the run reads now: guards against a stale view. */
  expected: string;
  text: string;
}

export interface TextEditOutcome {
  warnings: EditWarning[];
}

/** Applies one text edit to the page leaf. Throws a PaperwrightError (with a reason) when it must not be done. */
export function editRunText(doc: PDFDocument, leaf: PDFDict, rotation: number, request: TextEditRequest): TextEditOutcome {
  const ctx = doc.context;
  if (typeof request.text !== 'string' || request.text.length > 2000) throw refuse('the new text is too long');
  if (/[\u0000-\u001f\u007f]/.test(request.text)) throw refuse('the new text has a line break or control character');
  const streams = pageContentStreams(ctx, leaf);
  let page: PageText;
  try {
    page = readPageText(ctx, leaf, streams);
  } catch (error) {
    if (error instanceof ContentSyntaxError) throw refuse(`the page's drawing instructions could not be read safely (${error.message})`);
    throw error;
  }
  const run = page.runs.find((r) => r.id === request.run);
  if (!run) throw refuse('that text is no longer on the page');
  if (run.text !== request.expected) throw refuse('the text on the page is not what you were editing; it has changed');
  if (!run.editable) throw refuse(run.reason ?? 'it is not editable');
  if (request.text === run.text) throw refuse('the text is unchanged');

  const font = run.font;
  const used = usedCodesInDocument(doc, font, page);
  const encoded = font.encode(request.text, used);
  if ('missing' in encoded) {
    const shown = encoded.missing.slice(0, 8).map((c) => `“${c}”`).join(' ');
    throw refuse(
      `the font “${font.baseFont || run.fontResource}” does not have ${encoded.missing.length === 1 ? 'the character' : 'the characters'} ${shown}${font.subset ? ' (this PDF keeps only the letters it uses from the font)' : ''}`,
    );
  }
  const next = encoded.codes;
  const old = run.codes;
  let prefix = 0;
  while (prefix < old.length && prefix < next.length && old[prefix] === next[prefix]) prefix++;
  let suffix = 0;
  while (suffix < old.length - prefix && suffix < next.length - prefix && old[old.length - 1 - suffix] === next[next.length - 1 - suffix]) suffix++;
  const middle = next.slice(prefix, next.length - suffix);

  const stream = streams[run.streamIndex] as ContentStream;
  const ops = parseContent(stream.bytes);
  const op = ops[run.opIndex];
  if (!op) throw refuse('the page changed while it was being edited');
  const perCode = font.bytesPerCode;
  let edit: { s: number; e: number; text: string };
  if (op.op === 'TJ') {
    const array = op.args[0];
    if (!array || array.t !== 'arr') throw refuse('the text operation is not written in a form that can be edited');
    edit = { s: array.s, e: array.e, text: rebuildArray(array, perCode, prefix, old.length, suffix, middle, stream.bytes) };
  } else {
    const at = op.op === '"' ? 2 : 0;
    const operand = op.args[at];
    if (!operand || operand.t !== 'str') throw refuse('the text operation is not written in a form that can be edited');
    edit = { s: operand.s, e: operand.e, text: hexString(bytesOf(next, perCode)) };
  }
  const bytes = replaceRanges(stream.bytes, [edit]);
  // Prove that the new stream still parses and reads back as the new text before it is used.
  const probe = new Map<string, TextFont>();
  const replaced = streams.map((s, i) => (i === run.streamIndex ? { ref: s.ref, bytes } : s));
  let check: PageText;
  try {
    check = readPageText(ctx, leaf, replaced, probe);
  } catch {
    throw refuse('the result could not be read back, so it was not applied');
  }
  const after = check.runs.find((r) => r.streamIndex === run.streamIndex && r.opIndex === run.opIndex);
  if (!after || after.text !== request.text || check.runs.length !== page.runs.length) throw refuse('the result did not read back as the new text, so it was not applied');

  writeContentStreams(ctx, leaf, streams, new Map([[run.streamIndex, bytes]]));

  const warnings: EditWarning[] = [];
  const delta = after.advance - run.advance;
  if (Math.abs(delta) > 0.5) {
    warnings.push({
      code: 'text-width-changed',
      message: `The edited text is ${Math.abs(delta).toFixed(1)} points ${delta > 0 ? 'wider' : 'narrower'} than before. Text after it on the same line was not moved.`,
    });
  }
  const touching = check.runs.filter((r) => r !== after && r.text.trim() && r.box.x0 < after.box.x1 && r.box.x1 > after.box.x0 && r.box.y0 < after.box.y1 && r.box.y1 > after.box.y0 && !(r.streamIndex === after.streamIndex && r.opIndex === after.opIndex));
  const before = page.runs.filter((r) => r.id !== run.id && r.text.trim() && r.box.x0 < run.box.x1 && r.box.x1 > run.box.x0 && r.box.y0 < run.box.y1 && r.box.y1 > run.box.y0);
  if (touching.length > before.length) {
    warnings.push({ code: 'text-overlap', message: 'The edited text now overlaps other text on the page. Shorten it or move the other text.' });
  }
  void rotation;
  return { warnings };
}

export interface LineEditRequest {
  page: number;
  /** The runs of the line, in order, and the text each had when the line was listed. */
  runs: string[];
  expected: string[];
  /** The new text of the whole line. */
  text: string;
}

/**
 * Edits a line made of several runs. The old and new line text are compared from both ends; the changed part is applied to
 * the run(s) it falls in, and every other run is left alone. Each run is changed by the same checked, read-back edit as a
 * single run, and nothing is kept unless all of them succeed.
 */
export function editLineText(doc: PDFDocument, leaf: PDFDict, rotation: number, request: LineEditRequest): TextEditOutcome {
  if (request.runs.length === 0 || request.runs.length !== request.expected.length) throw refuse('the line is not described correctly');
  if (typeof request.text !== 'string' || request.text.length > 4000) throw refuse('the new text is too long');
  const old = Array.from(request.expected.join(''));
  const next = Array.from(request.text);
  let prefix = 0;
  while (prefix < old.length && prefix < next.length && old[prefix] === next[prefix]) prefix++;
  let suffix = 0;
  while (suffix < old.length - prefix && suffix < next.length - prefix && old[old.length - 1 - suffix] === next[next.length - 1 - suffix]) suffix++;
  if (prefix === old.length && prefix === next.length) throw refuse('the text is unchanged');
  const oldEnd = old.length - suffix;
  const inserted = next.slice(prefix, next.length - suffix).join('');

  const pieces = request.expected.map((t) => Array.from(t));
  const offsets: number[] = [];
  let at = 0;
  for (const piece of pieces) (offsets.push(at), (at += piece.length));
  const clamp = (n: number, len: number): number => Math.min(Math.max(n, 0), len);
  const replacement: Array<string | null> = pieces.map(() => null);
  const overlapped = pieces.map((piece, i) => Math.max(prefix, offsets[i] as number) < Math.min(oldEnd, (offsets[i] as number) + piece.length));
  const first = overlapped.indexOf(true);
  if (first >= 0) {
    pieces.forEach((piece, i) => {
      if (!overlapped[i]) return;
      const o = offsets[i] as number;
      const head = piece.slice(0, clamp(prefix - o, piece.length)).join('');
      const tail = piece.slice(clamp(oldEnd - o, piece.length)).join('');
      replacement[i] = head + (i === first ? inserted : '') + tail;
    });
  } else {
    // A pure insertion: it goes at the end of the run it follows (or the start of the first run).
    let target = pieces.findIndex((piece, i) => (offsets[i] as number) < prefix && prefix <= (offsets[i] as number) + piece.length);
    if (target < 0) target = 0;
    const piece = pieces[target] as string[];
    const cut = clamp(prefix - (offsets[target] as number), piece.length);
    replacement[target] = piece.slice(0, cut).join('') + inserted + piece.slice(cut).join('');
  }
  const warnings: EditWarning[] = [];
  request.runs.forEach((id, i) => {
    const text = replacement[i];
    if (text === null || text === undefined || text === request.expected[i]) return;
    warnings.push(...editRunText(doc, leaf, rotation, { page: request.page, run: id, expected: request.expected[i] as string, text }).warnings);
  });
  return { warnings };
}
