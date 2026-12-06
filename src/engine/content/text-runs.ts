/**
 * Reads the text a page shows, as it is written in the page's content streams: each text-showing operation becomes a
 * run with its characters, font, size, position and the exact bytes it occupies. Nothing is drawn or guessed; where
 * the characters cannot be known for certain the run is listed but marked as not editable, with the reason.
 */

import { PDFArray, PDFDict, PDFName, PDFRawStream, PDFRef, decodePDFRawStream, type PDFContext, type PDFObject } from 'pdf-lib';
import { N, dictOf, items, numberOf, refKey, resolve } from '../edit/pdf-objects';
import { loadFont, type TextFont } from './fonts';
import { ContentSyntaxError, parseContent, type Op, type Token } from './tokenizer';

export type Matrix = [number, number, number, number, number, number];
const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];
/** a × b: apply a first, then b. */
export function multiply(a: Matrix, b: Matrix): Matrix {
  return [
    a[0] * b[0] + a[1] * b[2],
    a[0] * b[1] + a[1] * b[3],
    a[2] * b[0] + a[3] * b[2],
    a[2] * b[1] + a[3] * b[3],
    a[4] * b[0] + a[5] * b[2] + b[4],
    a[4] * b[1] + a[5] * b[3] + b[5],
  ];
}
const apply = (m: Matrix, x: number, y: number): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

export interface ContentStream {
  /** The stream object in the file, or null for one that is not an indirect object. */
  ref: PDFRef | null;
  bytes: Uint8Array;
}

export interface TextRun {
  /** `stream:operation`, stable for a given content. */
  id: string;
  streamIndex: number;
  opIndex: number;
  operator: "Tj" | "TJ" | "'" | '"';
  /** The characters shown ("�" for a code whose character is unknown). */
  text: string;
  fontResource: string;
  font: TextFont;
  fontSize: number;
  /** Every code shown, in order. */
  codes: number[];
  /** Matrix from text space at the start of the run to the page's own coordinates. */
  matrix: Matrix;
  /** How far the run advances along its baseline, in the page's own units. */
  advance: number;
  /** The four corners of the text (before rotation and cropping): exact for rotated text, where `box` is only its bounds. */
  quad: Array<[number, number]>;
  /** Bounding box in the page's own coordinates (before rotation and cropping). */
  box: { x0: number; y0: number; x1: number; y1: number };
  editable: boolean;
  reason: string | null;
  /** Byte range of the operation in its stream. */
  s: number;
  e: number;
  /** The graphics matrix in force: text matrix × this = page coordinates. */
  ctm: Matrix;
  /** The text line matrix after the operation (what a following Td is relative to). */
  tlmAfter: Matrix;
  /** True when the run starts at a position set by BT, Td, TD, T*, Tm, ' or " rather than continuing the run before it. */
  positioned: boolean;
  /** Everything that decides how the characters look except where they are: font, size, colour, spacing, rise. */
  style: string;
  /** The fill colour as CSS, or null when it cannot be worked out (patterns, spot colours). */
  color: string | null;
  /** True for text that is turned, skewed or mirrored, or drawn translucent, masked or blended: decoration such as a watermark. */
  decorative: boolean;
  /** Character spacing, word spacing and horizontal scaling (percent) in force. */
  spacing: { tc: number; tw: number; tz: number };
}

export interface PageText {
  runs: TextRun[];
  /** Codes in use per font object, across the page. */
  usedCodes: Map<string, Set<number>>;
  /** True when the page draws form objects: text inside those is not listed. */
  hasFormObjects: boolean;
}

/** The decoded content streams of a page, in order. */
export function pageContentStreams(ctx: PDFContext, page: PDFDict): ContentStream[] {
  const contents = page.get(N('Contents'));
  const resolved = resolve(ctx, contents);
  const list: PDFObject[] = resolved instanceof PDFArray ? items(resolved) : contents === undefined ? [] : [contents];
  const out: ContentStream[] = [];
  for (const entry of list) {
    const stream = resolve(ctx, entry);
    if (!(stream instanceof PDFRawStream)) continue;
    out.push({ ref: entry instanceof PDFRef ? entry : null, bytes: decodePDFRawStream(stream).decode() });
  }
  return out;
}

function cssColor(fill: string): string | null {
  const [op, ...rest] = fill.split(' ');
  const n = rest.map(Number);
  const c = (v: number): number => Math.round(Math.min(Math.max(v, 0), 1) * 255);
  if (op === 'g' && n.length === 1 && n.every(Number.isFinite)) return `rgb(${c(n[0] as number)},${c(n[0] as number)},${c(n[0] as number)})`;
  if (op === 'rg' && n.length === 3 && n.every(Number.isFinite)) return `rgb(${c(n[0] as number)},${c(n[1] as number)},${c(n[2] as number)})`;
  if (op === 'k' && n.length === 4 && n.every(Number.isFinite)) {
    const [cy, m, y, k] = n as [number, number, number, number];
    return `rgb(${c((1 - cy) * (1 - k))},${c((1 - m) * (1 - k))},${c((1 - y) * (1 - k))})`;
  }
  return null;
}

const num = (t: Token | undefined): number => (t && t.t === 'num' ? t.v : 0);

interface TextState {
  tm: Matrix;
  tlm: Matrix;
}

export function readPageText(ctx: PDFContext, page: PDFDict, streams: ContentStream[], fontCache = new Map<string, TextFont>()): PageText {
  const result: PageText = { runs: [], usedCodes: new Map(), hasFormObjects: false };
  const resources = dictOf(ctx, page.get(N('Resources')));
  const fontDict = dictOf(ctx, resources?.get(N('Font')));
  const xobjects = dictOf(ctx, resources?.get(N('XObject')));
  const gstates = dictOf(ctx, resources?.get(N('ExtGState')));
  /** True when the graphics state in force makes the text translucent, masked or blended. */
  const stateIsSpecial = (name: string): boolean => {
    const g = dictOf(ctx, gstates?.get(N(name)));
    if (!g) return false;
    for (const key of ['ca', 'CA']) {
      const v = numberOf(ctx, g.get(N(key)));
      if (v !== undefined && v < 1) return true;
    }
    const mask = resolve(ctx, g.get(N('SMask')));
    if (mask !== undefined && !(mask instanceof PDFName && mask.decodeText() === 'None')) return true;
    const bm = resolve(ctx, g.get(N('BM')));
    if (bm instanceof PDFName && bm.decodeText() !== 'Normal' && bm.decodeText() !== 'Compatible') return true;
    return false;
  };
  const fontFor = (name: string): TextFont | null => {
    const entry = fontDict?.get(N(name));
    if (entry === undefined) return null;
    const key = entry instanceof PDFRef ? refKey(entry) : `direct:${name}:${streams.length}`;
    let font = fontCache.get(key);
    if (!font) {
      font = loadFont(ctx, entry);
      fontCache.set(key, font);
    }
    return font;
  };

  let ctm: Matrix = IDENTITY;
  const stack: Array<{ ctm: Matrix; special: boolean; fill: string }> = [];
  let special = false;
  let fill = 'g 0';
  let positioned = true;
  let text: TextState = { tm: IDENTITY, tlm: IDENTITY };
  let fontName = '';
  let fontSize = 0;
  let tc = 0;
  let tw = 0;
  let tz = 100;
  let tl = 0;
  let rise = 0;
  let mode = 0;
  const marked: boolean[] = []; // true when the sequence carries ActualText

  streams.forEach((stream, streamIndex) => {
    const ops: Op[] = parseContent(stream.bytes);
    ops.forEach((op, opIndex) => {
      const a = op.args;
      switch (op.op) {
        case 'q':
          stack.push({ ctm, special, fill });
          break;
        case 'Q': {
          const top = stack.pop();
          if (top) ({ ctm, special, fill } = top);
          break;
        }
        case 'g':
        case 'rg':
        case 'k':
        case 'sc':
        case 'scn':
        case 'cs':
          fill = `${op.op} ${a.map((t) => (t.t === 'num' ? t.v : t.t === 'name' ? `/${t.v}` : '?')).join(' ')}`;
          break;
        case 'gs':
          if (a[0]?.t === 'name' && stateIsSpecial(a[0].v)) special = true;
          break;
        case 'cm':
          if (a.length === 6) ctm = multiply(a.map(num) as Matrix, ctm);
          break;
        case 'BT':
          text = { tm: IDENTITY, tlm: IDENTITY };
          positioned = true;
          break;
        case 'Tc':
          tc = num(a[0]);
          break;
        case 'Tw':
          tw = num(a[0]);
          break;
        case 'Tz':
          tz = num(a[0]);
          break;
        case 'TL':
          tl = num(a[0]);
          break;
        case 'Ts':
          rise = num(a[0]);
          break;
        case 'Tr':
          mode = num(a[0]);
          break;
        case 'Tf':
          fontName = a[0]?.t === 'name' ? a[0].v : '';
          fontSize = num(a[1]);
          break;
        case 'Td':
        case 'TD': {
          const tx = num(a[0]);
          const ty = num(a[1]);
          if (op.op === 'TD') tl = -ty;
          text.tlm = multiply([1, 0, 0, 1, tx, ty], text.tlm);
          text.tm = text.tlm;
          positioned = true;
          break;
        }
        case 'T*':
          text.tlm = multiply([1, 0, 0, 1, 0, -tl], text.tlm);
          text.tm = text.tlm;
          positioned = true;
          break;
        case 'Tm':
          if (a.length === 6) {
            text.tm = a.map(num) as Matrix;
            text.tlm = text.tm;
            positioned = true;
          }
          break;
        case 'BMC':
          marked.push(false);
          break;
        case 'BDC': {
          const props = a[1];
          let actual = false;
          if (props?.t === 'dict') actual = props.items.some((t, i) => i % 2 === 0 && t.t === 'name' && (t.v === 'ActualText' || t.v === 'Alt' || t.v === 'E'));
          else if (props?.t === 'name') {
            const properties = dictOf(ctx, dictOf(ctx, resources?.get(N('Properties')))?.get(N(props.v)));
            actual = !!properties && (properties.has(N('ActualText')) || properties.has(N('Alt')) || properties.has(N('E')));
          }
          marked.push(actual);
          break;
        }
        case 'EMC':
          marked.pop();
          break;
        case 'Do': {
          const target = a[0]?.t === 'name' ? dictOf(ctx, xobjects?.get(N(a[0].v))) : undefined;
          if (target && (resolve(ctx, target.get(N('Subtype'))) as PDFName | undefined)?.decodeText() === 'Form') result.hasFormObjects = true;
          break;
        }
        case 'Tj':
        case 'TJ':
        case "'":
        case '"': {
          if (op.op === "'" || op.op === '"') {
            if (op.op === '"') {
              tw = num(a[0]);
              tc = num(a[1]);
            }
            text.tlm = multiply([1, 0, 0, 1, 0, -tl], text.tlm);
            text.tm = text.tlm;
            positioned = true;
          }
          const runPositioned = positioned;
          positioned = false;
          const pieces: Token[] = op.op === 'TJ' ? (a[0]?.t === 'arr' ? a[0].items : []) : op.op === '"' ? a.slice(2, 3) : a.slice(0, 1);
          const font = fontFor(fontName);
          const th = tz / 100;
          const start = multiply(text.tm, ctm);
          const codes: number[] = [];
          let chars = '';
          let readable = true;
          let x = 0; // advance in text space, scaled
          const bytesPerCode = font?.bytesPerCode ?? 1;
          for (const piece of pieces) {
            if (piece.t === 'num') {
              x += (-piece.v / 1000) * fontSize * th;
              continue;
            }
            if (piece.t !== 'str') continue;
            const b = piece.v;
            if (bytesPerCode === 2 && b.length % 2 === 1) readable = false;
            for (let i = 0; i < b.length; i += bytesPerCode) {
              const code = bytesPerCode === 2 ? ((b[i] as number) << 8) | (b[i + 1] ?? 0) : (b[i] as number);
              codes.push(code);
              const ch = font?.decode(code) ?? null;
              if (ch === null) readable = false;
              chars += ch ?? '�';
              const w = font ? font.width(code) : 0;
              x += ((w / 1000) * fontSize + tc + (bytesPerCode === 1 && code === 32 ? tw : 0)) * th;
            }
          }
          const asc = (font?.ascent ?? 0.78) * fontSize + rise;
          const desc = (font?.descent ?? -0.22) * fontSize + rise;
          const corners = [apply(start, 0, desc), apply(start, x, desc), apply(start, x, asc), apply(start, 0, asc)];
          const xs = corners.map((c) => c[0]);
          const ys = corners.map((c) => c[1]);
          let reason: string | null = null;
          if (!font) reason = 'its font is missing from the page';
          else if (font.readOnlyReason) reason = `its font cannot be edited: ${font.readOnlyReason}`;
          else if (!readable) reason = 'some of its characters cannot be read from the font';
          else if (mode !== 0 && mode !== 1 && mode !== 2) reason = mode === 3 ? 'it is invisible text (such as a scanned page’s text layer)' : 'it is used as a clipping path';
          else if (marked.some(Boolean)) reason = 'it is tagged with replacement text, which would no longer match';
          else if (!(fontSize > 0)) reason = 'its font size is not positive';
          else if (/^PW[FG]\d/.test(fontName)) reason = 'it was added as a watermark or stamp and can’t be edited with inline text editing yet. Use the Watermark / Header & footer / Page numbers tools instead';
          else if (!(Math.abs(start[1]) < 1e-6 && Math.abs(start[2]) < 1e-6 && start[0] > 0 && start[3] > 0)) reason = 'it is rotated, skewed or mirrored (as a watermark often is) and can’t be edited with inline text editing yet. If it was added as a watermark or stamp, use the Watermark / Header & footer / Page numbers tools instead';
          else if (special) reason = 'it is translucent, masked or blended (as a watermark usually is) and can’t be edited with inline text editing yet. If it was added as a watermark or stamp, use the Watermark / Header & footer / Page numbers tools instead';
          if (font && font.ref) {
            const set = result.usedCodes.get(font.ref) ?? new Set<number>();
            for (const c of codes) set.add(c);
            result.usedCodes.set(font.ref, set);
          }
          result.runs.push({
            id: `${streamIndex}:${opIndex}`,
            streamIndex,
            opIndex,
            operator: op.op as TextRun['operator'],
            text: chars,
            fontResource: fontName,
            font: font as TextFont,
            fontSize,
            codes,
            matrix: start,
            advance: Math.hypot(start[0], start[1]) * x,
            quad: corners as Array<[number, number]>,
            box: { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) },
            editable: reason === null,
            reason,
            s: op.s,
            e: op.e,
            ctm,
            tlmAfter: text.tlm,
            positioned: runPositioned,
            style: [font?.ref ?? fontName, fontSize, fill, tc, tw, tz, rise, mode].join('|'),
            color: cssColor(fill),
            spacing: { tc, tw, tz },
            decorative: special || !(Math.abs(start[1]) < 1e-6 && Math.abs(start[2]) < 1e-6 && start[0] > 0 && start[3] > 0),
          });
          text.tm = multiply([1, 0, 0, 1, x, 0], text.tm);
          break;
        }
        default:
          break;
      }
    });
  });
  return result;
}

export { ContentSyntaxError };
