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
}

export interface TextRunListing {
  /** Size of the visible page as shown, in points. */
  pageWidth: number;
  pageHeight: number;
  runs: TextRunInfo[];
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
    return {
      pageWidth,
      pageHeight,
      runs: text.runs
        .filter((r) => r.text.trim().length > 0)
        .map((r) => ({ id: r.id, text: r.text, editable: r.editable, reason: r.reason, fontName: r.font?.baseFont || r.fontResource, fontSize: r.fontSize, rect: displayRect(doc.context, leaf, rotation, r) })),
      problem: null,
      hasFormObjects: text.hasFormObjects,
    };
  } catch (error) {
    if (error instanceof ContentSyntaxError) return { pageWidth, pageHeight, runs: [], problem: `the page's drawing instructions could not be read safely: ${error.message}`, hasFormObjects: false };
    throw error;
  }
}

/** Codes of the font used anywhere in the document, so that a subset font is only asked for glyphs it holds. */
function usedCodesInDocument(doc: PDFDocument, font: TextFont, onPage: PageText): ReadonlySet<number> {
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

function bytesOf(codes: number[], perCode: 1 | 2): Uint8Array {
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
