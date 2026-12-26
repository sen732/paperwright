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
import { blockAlignment, blockIssue, continues, dominantKey, isSmallCap, styleKey, lineText, paragraphText, planBlocks, smallCapsOf, virtualSpaces, type Align } from './text-layout';
import type { EditWarning } from './types';
import { marksUnder, readUnderlines } from './underline';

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
  /** For each character of `text`, how far along the run (0..1) it ends, worked out from the font's widths; null when the characters do not match the codes one to one. */
  charEnds: number[] | null;
  /** A line drawn by Paperwright lies under it. */
  underlined?: boolean;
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
  /** The same box in the page's own upright frame (see `TextRunListing.textRotation`); equal to `rect` on an unturned page. */
  frameRect: TextRunInfo['rect'];
}

/** A paragraph: lines that belong together and can be edited as one text. */
export interface TextBlockInfo {
  lines: TextLineInfo[];
  /** The paragraph's text (lines joined with spaces). */
  text: string;
  rect: TextRunInfo['rect'];
  /** The same box in the page's own upright frame (see `TextRunListing.textRotation`). */
  frameRect: TextRunInfo['rect'];
  fontSize: number;
  /** Distance between lines, points. */
  leading: number;
  /**
   * Baseline of the first line, points from the top of the page's upright frame: the page before its /Rotate is applied, where the
   * editable text runs left to right (text turned inside the page cannot be edited). On an unturned page that is the page as shown.
   */
  baseline: number;
  /** Left edge of the first line and of the others, points from the left of the upright frame (along the line's direction). */
  firstLeft: number;
  bodyLeft: number;
  /** How the lines line up: on a left edge, a right edge, a centre, or both edges (justified). */
  align: Align;
  /** True for small capitals: the text is shown as typed (small letters in lower case) and drawn in small capitals. */
  smallCaps: boolean;
  /** True when the paragraph mixes typefaces or colours (a bold word): each character keeps its own style when the text is edited. */
  mixedStyles: boolean;
  fontFamily: string;
  bold: boolean;
  italic: boolean;
  color: string | null;
  /** Whether a line drawn by Paperwright lies under all, some or none of the text. */
  underline: 'none' | 'some' | 'all';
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
  /**
   * How far (degrees clockwise: 0, 90, 180 or 270) the page is turned when shown, which is how far its editable text is turned on
   * screen. `frameWidth` x `frameHeight` is the page's upright frame, in which `frameRect`, `baseline`, `firstLeft` and
   * `bodyLeft` are measured; an editor laid out in that frame and turned by `textRotation` sits exactly on the text.
   */
  textRotation: number;
  frameWidth: number;
  frameHeight: number;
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

/**
 * Text that continues on from protected text (a letter tagged with replacement text, as small capitals are written by some
 * programs) is protected too: editing a fragment of such a line would leave the rest of it out of step and look editable
 * when it cannot be edited as the line it belongs to.
 */
export function markProtectedNeighbours(runs: readonly TextRun[]): void {
  const locked = runs.filter((r) => !r.editable && !r.decorative && r.text.trim().length > 0 && /replacement text/.test(r.reason ?? ''));
  if (locked.length === 0) return;
  for (const r of runs) {
    if (!r.editable) continue;
    if (locked.some((l) => continues(r, l) || continues(l, r))) {
      r.editable = false;
      r.reason = 'it is part of a line that also holds protected text (text tagged with replacement text), and editing a piece of such a line would leave the rest out of step';
    }
  }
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
    if (previous && !continues(previous, r)) flush();
    current.push(r);
  }
  flush();
  return groups;
}

/** A web font stack that looks like the PDF font: by name when it is known, otherwise by what the font says it is. */
function familyFor(name: string, flags: number): string {
  if (/courier|mono|consolas|lucida console/i.test(name) || (flags & 1) !== 0) return 'Courier New, Courier, monospace';
  if (/times|serif|georgia|garamond|cambria|caladea|palatino|minion|book|roman|century|baskerville|didot/i.test(name) && !/sans/i.test(name)) return 'Times New Roman, Times, serif';
  if ((flags & 2) !== 0 && !/arial|helvetica|calibri|carlito|verdana|tahoma|segoe/i.test(name)) return 'Times New Roman, Times, serif';
  return 'Arial, Helvetica, sans-serif';
}

/** Where each character of a run ends along it (0..1), by the font's own widths; null when characters and codes do not line up. */
function charEndsOf(run: TextRun): number[] | null {
  const codes = run.codes;
  if (!run.font || codes.length === 0 || codes.length !== run.text.length) return null;
  let total = 0;
  const ends: number[] = [];
  for (const code of codes) {
    const w = run.font.width(code);
    if (!Number.isFinite(w) || w < 0) return null;
    total += w;
    ends.push(total);
  }
  if (total <= 0) return null;
  return ends.map((e) => e / total);
}

/** Lists the text of one page for the interface. */
export function listPageText(doc: PDFDocument, pageIndex: number, rotation: number): TextRunListing {
  const leaf = doc.getPages()[pageIndex]?.node;
  if (!leaf) throw refuse('that page does not exist');
  const { crop } = visibleBox(doc.context, leaf);
  const landscape = rotation === 90 || rotation === 270;
  const pageWidth = landscape ? crop.y1 - crop.y0 : crop.x1 - crop.x0;
  const pageHeight = landscape ? crop.x1 - crop.x0 : crop.y1 - crop.y0;
  const frame = { textRotation: ((rotation % 360) + 360) % 360, frameWidth: crop.x1 - crop.x0, frameHeight: crop.y1 - crop.y0 };
  try {
    const streams = pageContentStreams(doc.context, leaf);
    const text = readPageText(doc.context, leaf, streams);
    markProtectedNeighbours(text.runs);
    const lineGroups = groupLines(text.runs);
    const underlines = readUnderlines(doc.context, streams);
    const blocks = planBlocks(lineGroups);
    const lineInfo = (group: TextRun[], caps: ReturnType<typeof smallCapsOf> = null): TextLineInfo => {
      const rects = group.map((r) => displayRect(doc.context, leaf, rotation, r));
      const x0 = Math.min(...rects.map((r) => r.x));
      const y0 = Math.min(...rects.map((r) => r.y));
      const x1 = Math.max(...rects.map((r) => r.x + r.width));
      const y1 = Math.max(...rects.map((r) => r.y + r.height));
      const upright = group.map((r) => displayRect(doc.context, leaf, 0, r));
      const u0 = Math.min(...upright.map((r) => r.x));
      const v0 = Math.min(...upright.map((r) => r.y));
      const frameRect = { x: u0, y: v0, width: Math.max(...upright.map((r) => r.x + r.width)) - u0, height: Math.max(...upright.map((r) => r.y + r.height)) - v0 };
      return { runs: group.map((r) => r.id), texts: group.map((r) => r.text), text: lineText(group, caps), fontSize: (group[0] as TextRun).fontSize, rect: { x: x0, y: y0, width: x1 - x0, height: y1 - y0 }, frameRect };
    };
    const underlineOf = (runs: TextRun[]): TextBlockInfo['underline'] => {
      if (underlines.length === 0) return 'none';
      const shown = runs.filter((r) => r.text.trim() !== '');
      const n = shown.filter((r) => marksUnder(r, underlines).length > 0).length;
      return n === 0 ? 'none' : n === shown.length ? 'all' : 'some';
    };
    const blockInfo = (block: TextRun[][]): TextBlockInfo => {
      const issue = blockIssue(block, text.runs);
      // Small capitals are shown as the text they were typed as: the small letters in lower case.
      const caps = issue === null ? smallCapsOf(block.flat()) : null;
      const infos = block.map((g) => lineInfo(g, caps));
      const x0 = Math.min(...infos.map((l) => l.rect.x));
      const y0 = Math.min(...infos.map((l) => l.rect.y));
      const x1 = Math.max(...infos.map((l) => l.rect.x + l.rect.width));
      const y1 = Math.max(...infos.map((l) => l.rect.y + l.rect.height));
      // A paragraph that mixes typefaces or colours is shown in the style most of it has.
      const mixedStyles = issue === null && caps === null && new Set(block.flat().map((r) => styleKey(r))).size > 1;
      const mainKey = mixedStyles ? dominantKey(block.flat()) : null;
      const ref = caps ? (block.flat().find((r) => !isSmallCap(r, caps)) as TextRun) : mixedStyles ? (block.flat().find((r) => styleKey(r) === mainKey) as TextRun) : ((block[0] as TextRun[])[0] as TextRun);
      const first0 = (block[0] as TextRun[])[0] as TextRun;
      const scale = Math.hypot(ref.matrix[0], ref.matrix[1]);
      // Measured in the upright frame, where the text runs left to right whatever the page's /Rotate.
      const origin = (run: TextRun): [number, number] => toDisplay(visibleBox(doc.context, leaf).crop, 0, run.matrix[4], run.matrix[5]);
      const f0 = Math.min(...infos.map((l) => l.frameRect.x));
      const g0 = Math.min(...infos.map((l) => l.frameRect.y));
      const frameRect = { x: f0, y: g0, width: Math.max(...infos.map((l) => l.frameRect.x + l.frameRect.width)) - f0, height: Math.max(...infos.map((l) => l.frameRect.y + l.frameRect.height)) - g0 };
      const secondLine = block[1] as TextRun[] | undefined;
      const baseline = origin(first0)[1];
      // The mean distance between lines: equal to the spacing of a regular paragraph, and the best single value for one whose spacing
      // varies (small capitals set as HTML), so an editor with one line height stays on the page's lines from the first to the last.
      const lastLine = block[block.length - 1] as TextRun[];
      const leading = secondLine ? Math.abs(origin(lastLine[0] as TextRun)[1] - baseline) / (block.length - 1) : 1.2 * ref.fontSize * scale;
      const name = ref.font?.baseFont || ref.fontResource || '';
      return {
        lines: infos,
        text: paragraphText(infos.map((l) => l.text)),
        rect: { x: x0, y: y0, width: x1 - x0, height: y1 - y0 },
        frameRect,
        fontSize: ref.fontSize * scale,
        leading,
        baseline,
        firstLeft: origin(first0)[0],
        bodyLeft: origin(secondLine ? (secondLine[0] as TextRun) : first0)[0],
        align: blockAlignment(block, visibleBox(doc.context, leaf).crop),
        fontFamily: familyFor(name, ref.font?.flags ?? 0),
        bold: /bold|black|heavy|semibold/i.test(name) || ((ref.font?.flags ?? 0) & 262144) !== 0,
        italic: /italic|oblique/i.test(name) || ((ref.font?.flags ?? 0) & 64) !== 0,
        color: ref.color,
        smallCaps: caps !== null,
        mixedStyles,
        underline: underlineOf(block.flat()),
        reflowable: issue === null,
        reason: issue,
      };
    };
    return {
      pageWidth,
      pageHeight,
      runs: text.runs
        .filter((r) => r.text.trim().length > 0)
        .map((r) => ({ id: r.id, text: r.text, editable: r.editable, reason: r.reason, fontName: r.font?.baseFont || r.fontResource, fontSize: r.fontSize, rect: displayRect(doc.context, leaf, rotation, r), quad: r.quad.map(([x, y]) => toDisplay(visibleBox(doc.context, leaf).crop, rotation, x, y)), charEnds: charEndsOf(r), ...(underlines.length > 0 && marksUnder(r, underlines).length > 0 ? { underlined: true } : {}) })),
      lines: lineGroups.map((group) => lineInfo(group)),
      blocks: blocks.map((b) => blockInfo(b)),
      problem: null,
      hasFormObjects: text.hasFormObjects,
      ...frame,
    };
  } catch (error) {
    if (error instanceof ContentSyntaxError) return { pageWidth, pageHeight, runs: [], lines: [], blocks: [], problem: `the page's drawing instructions could not be read safely: ${error.message}`, hasFormObjects: false, ...frame };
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

/** A change to the bytes of one content stream. */
export interface ByteEdit {
  streamIndex: number;
  s: number;
  e: number;
  text: string;
}

interface PlannedRun {
  run: TextRun;
  text: string;
}

/**
 * One pass of editing over a page's text. Runs are planned (their new characters encoded and the byte change worked out),
 * then all changes are made together, the result is read back, and only then is it written. Reading the page and the
 * document's fonts happens once however many runs change.
 */
export class TextEditSession {
  readonly streams: ContentStream[];
  readonly page: PageText;
  private readonly parsed = new Map<number, ReturnType<typeof parseContent>>();
  private readonly usedByFont = new Map<string, ReadonlySet<number>>();

  constructor(
    readonly doc: PDFDocument,
    readonly leaf: PDFDict,
  ) {
    this.streams = pageContentStreams(doc.context, leaf);
    try {
      this.page = readPageText(doc.context, leaf, this.streams);
      markProtectedNeighbours(this.page.runs);
    } catch (error) {
      if (error instanceof ContentSyntaxError) throw refuse(`the page's drawing instructions could not be read safely (${error.message})`);
      throw error;
    }
  }

  run(id: string, expected?: string): TextRun {
    const run = this.page.runs.find((r) => r.id === id);
    if (!run) throw refuse('that text is no longer on the page');
    if (expected !== undefined && run.text !== expected) throw refuse('the text on the page is not what you were editing; it has changed');
    if (!run.editable) throw refuse(run.reason ?? 'it is not editable');
    return run;
  }

  used(font: TextFont): ReadonlySet<number> {
    const key = font.ref ?? font.baseFont;
    let used = this.usedByFont.get(key);
    if (!used) {
      used = usedCodesInDocument(this.doc, font, this.page);
      this.usedByFont.set(key, used);
    }
    return used;
  }

  ops(streamIndex: number): ReturnType<typeof parseContent> {
    let ops = this.parsed.get(streamIndex);
    if (!ops) {
      ops = parseContent((this.streams[streamIndex] as ContentStream).bytes);
      this.parsed.set(streamIndex, ops);
    }
    return ops;
  }

  /** The byte change that makes `run` show `text`. Refuses when the font cannot show it. */
  plan(run: TextRun, text: string): { planned: PlannedRun; edit: ByteEdit } {
    if (typeof text !== 'string' || text.length > 20000) throw refuse('the new text is too long');
    if (/[\u0000-\u001f\u007f]/.test(text)) throw refuse('the new text has a line break or control character');
    const font = run.font;
    const encoded = font.encode(text, this.used(font));
    if ('missing' in encoded) {
      const shown = encoded.missing.slice(0, 8).map((c) => `“${c}”`).join(' ');
      throw refuse(
        `the font “${font.baseFont || run.fontResource}” does not have ${encoded.missing.length === 1 ? 'the character' : 'the characters'} ${shown}${font.subset ? ' (this PDF keeps only the letters it uses from the font; choosing another typeface for the text first makes them available)' : ''}`,
      );
    }
    const next = encoded.codes;
    const old = run.codes;
    let prefix = 0;
    while (prefix < old.length && prefix < next.length && old[prefix] === next[prefix]) prefix++;
    let suffix = 0;
    while (suffix < old.length - prefix && suffix < next.length - prefix && old[old.length - 1 - suffix] === next[next.length - 1 - suffix]) suffix++;
    const middle = next.slice(prefix, next.length - suffix);
    const stream = this.streams[run.streamIndex] as ContentStream;
    const op = this.ops(run.streamIndex)[run.opIndex];
    if (!op) throw refuse('the page changed while it was being edited');
    const perCode = font.bytesPerCode;
    let edit: { s: number; e: number; text: string };
    if (op.op === 'TJ') {
      const array = op.args[0];
      if (!array || array.t !== 'arr') throw refuse('the text operation is not written in a form that can be edited');
      edit = { s: array.s, e: array.e, text: rebuildArray(array, perCode, prefix, old.length, suffix, middle, stream.bytes) };
    } else {
      const operand = op.args[op.op === '"' ? 2 : 0];
      if (!operand || operand.t !== 'str') throw refuse('the text operation is not written in a form that can be edited');
      edit = { s: operand.s, e: operand.e, text: hexString(bytesOf(next, perCode)) };
    }
    return { planned: { run, text }, edit: { streamIndex: run.streamIndex, ...edit } };
  }

  /**
   * Makes all the changes, proves that the page reads back with exactly the new text in every changed run (and `added` more
   * text operations), then writes it. Returns the page as read back.
   */
  commit(planned: PlannedRun[], edits: ByteEdit[], added = 0, verify?: (check: PageText) => void): PageText {
    const byStream = new Map<number, ByteEdit[]>();
    for (const e of edits) byStream.set(e.streamIndex, [...(byStream.get(e.streamIndex) ?? []), e]);
    const changed = new Map<number, Uint8Array>();
    for (const [index, list] of byStream) {
      const sorted = [...list].sort((a, b) => a.s - b.s || a.e - b.e);
      for (let i = 1; i < sorted.length; i++) if ((sorted[i] as ByteEdit).s < (sorted[i - 1] as ByteEdit).e) throw refuse('two changes overlap, so nothing was applied');
      changed.set(index, replaceRanges((this.streams[index] as ContentStream).bytes, sorted));
    }
    const replaced = this.streams.map((s, i) => (changed.has(i) ? { ref: s.ref, bytes: changed.get(i) as Uint8Array } : s));
    let check: PageText;
    try {
      check = readPageText(this.doc.context, this.leaf, replaced, new Map());
    } catch {
      throw refuse('the result could not be read back, so it was not applied');
    }
    if (check.runs.length !== this.page.runs.length + added) throw refuse('the result changed the number of text operations unexpectedly, so it was not applied');
    for (const p of planned) {
      const after = check.runs.find((r) => r.streamIndex === p.run.streamIndex && r.opIndex === p.run.opIndex);
      if (!after || after.text !== p.text) throw refuse('the result did not read back as the new text, so it was not applied');
    }
    verify?.(check);
    writeContentStreams(this.doc.context, this.leaf, this.streams, changed);
    return check;
  }

  /** What the reader should be told after the runs were changed: width changes and new overlaps. */
  warnings(planned: PlannedRun[], check: PageText): EditWarning[] {
    const out: EditWarning[] = [];
    let delta = 0;
    let overlaps = false;
    for (const p of planned) {
      const after = check.runs.find((r) => r.streamIndex === p.run.streamIndex && r.opIndex === p.run.opIndex);
      if (!after) continue;
      delta += after.advance - p.run.advance;
      const same = (r: TextRun, o: TextRun): boolean => r.streamIndex === o.streamIndex && r.opIndex === o.opIndex;
      const hit = (r: TextRun, o: TextRun): boolean => r.text.trim().length > 0 && r.box.x0 < o.box.x1 && r.box.x1 > o.box.x0 && r.box.y0 < o.box.y1 && r.box.y1 > o.box.y0;
      const touching = check.runs.filter((r) => !same(r, after) && !planned.some((q) => same(r, q.run)) && hit(r, after));
      const before = this.page.runs.filter((r) => r.id !== p.run.id && !planned.some((q) => q.run.id === r.id) && hit(r, p.run));
      if (touching.length > before.length) overlaps = true;
    }
    if (Math.abs(delta) > 0.5) {
      out.push({
        code: 'text-width-changed',
        message: `The edited text is ${Math.abs(delta).toFixed(1)} points ${delta > 0 ? 'wider' : 'narrower'} than before. Text after it on the same line was not moved.`,
      });
    }
    if (overlaps) out.push({ code: 'text-overlap', message: 'The edited text now overlaps other text on the page. Shorten it or move the other text.' });
    return out;
  }
}

/** Applies one text edit to the page leaf. Throws a PaperwrightError (with a reason) when it must not be done. */
export function editRunText(doc: PDFDocument, leaf: PDFDict, rotation: number, request: TextEditRequest): TextEditOutcome {
  void rotation;
  const session = new TextEditSession(doc, leaf);
  const run = session.run(request.run, request.expected);
  if (request.text === run.text) throw refuse('the text is unchanged');
  const { planned, edit } = session.plan(run, request.text);
  const check = session.commit([planned], [edit]);
  return { warnings: session.warnings([planned], check) };
}

export interface LineEditRequest {
  page: number;
  /** The runs of the line, in order, and the text each had when the line was listed. */
  runs: string[];
  expected: string[];
  /** The new text of the whole line (a space is implied between words that are placed apart). */
  text: string;
}

/**
 * Edits a line made of several runs. The old and new line text are compared from both ends; the changed part is applied to
 * the run(s) it falls in, and every other run is left alone. Spaces that are only implied by the placement of words cannot
 * be removed or changed. All changes are made together or not at all.
 */
export function editLineText(doc: PDFDocument, leaf: PDFDict, rotation: number, request: LineEditRequest): TextEditOutcome {
  void rotation;
  if (request.runs.length === 0 || request.runs.length !== request.expected.length) throw refuse('the line is not described correctly');
  if (typeof request.text !== 'string' || request.text.length > 4000) throw refuse('the new text is too long');
  const session = new TextEditSession(doc, leaf);
  const runs = request.runs.map((id, i) => session.run(id, request.expected[i]));
  const spaces = virtualSpaces(runs);
  // The line as pieces: a run's characters, or the space implied before a run (which belongs to no run).
  const pieces: Array<{ run: number | null; chars: string[] }> = [];
  runs.forEach((run, i) => {
    if (spaces[i]) pieces.push({ run: null, chars: [' '] });
    pieces.push({ run: i, chars: Array.from(run.text) });
  });
  const old = pieces.flatMap((p) => p.chars);
  const next = Array.from(request.text);
  let prefix = 0;
  while (prefix < old.length && prefix < next.length && old[prefix] === next[prefix]) prefix++;
  let suffix = 0;
  while (suffix < old.length - prefix && suffix < next.length - prefix && old[old.length - 1 - suffix] === next[next.length - 1 - suffix]) suffix++;
  if (prefix === old.length && prefix === next.length) throw refuse('the text is unchanged');
  const oldEnd = old.length - suffix;
  const inserted = next.slice(prefix, next.length - suffix).join('');

  const offsets: number[] = [];
  let at = 0;
  for (const piece of pieces) (offsets.push(at), (at += piece.chars.length));
  const clamp = (n: number, len: number): number => Math.min(Math.max(n, 0), len);
  const overlapped = pieces.map((piece, i) => Math.max(prefix, offsets[i] as number) < Math.min(oldEnd, (offsets[i] as number) + piece.chars.length));
  if (pieces.some((piece, i) => piece.run === null && overlapped[i])) {
    throw refuse('the space between two separately placed words cannot be removed or changed here; change the words themselves, or edit the whole paragraph');
  }
  const replacement = new Map<number, string>();
  const first = overlapped.indexOf(true);
  if (first >= 0) {
    pieces.forEach((piece, i) => {
      if (!overlapped[i] || piece.run === null) return;
      const o = offsets[i] as number;
      const head = piece.chars.slice(0, clamp(prefix - o, piece.chars.length)).join('');
      const tail = piece.chars.slice(clamp(oldEnd - o, piece.chars.length)).join('');
      replacement.set(piece.run, head + (i === first ? inserted : '') + tail);
    });
  } else {
    // A pure insertion goes at the end of the run before the place, or at the start of the run after it.
    let target = pieces.findIndex((piece, i) => piece.run !== null && (offsets[i] as number) < prefix && prefix <= (offsets[i] as number) + piece.chars.length);
    if (target < 0) target = pieces.findIndex((piece, i) => piece.run !== null && (offsets[i] as number) === prefix);
    if (target < 0) target = pieces.findIndex((piece) => piece.run !== null);
    const piece = pieces[target] as { run: number; chars: string[] };
    const cut = clamp(prefix - (offsets[target] as number), piece.chars.length);
    replacement.set(piece.run, piece.chars.slice(0, cut).join('') + inserted + piece.chars.slice(cut).join(''));
  }
  const planned: PlannedRun[] = [];
  const edits: ByteEdit[] = [];
  for (const [index, text] of replacement) {
    const run = runs[index] as TextRun;
    if (text === run.text) continue;
    const p = session.plan(run, text);
    planned.push(p.planned);
    edits.push(p.edit);
  }
  if (planned.length === 0) throw refuse('the text is unchanged');
  const check = session.commit(planned, edits);
  return { warnings: session.warnings(planned, check) };
}
