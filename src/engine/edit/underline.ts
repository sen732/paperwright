/**
 * Underlines drawn under existing text. PDF has no "underlined" text state: an underline is a thin filled bar in the page content.
 * Paperwright writes each one as marked content named /PWUnderline just after the text object that holds the text, so it can find
 * its own underlines again, move them with the text and take them away. Lines other programs drew are never treated as underlines.
 */

import type { PDFContext } from 'pdf-lib';
import { invert } from '../content/objects';
import { multiply, type ContentStream, type Matrix, type TextRun } from '../content/text-runs';
import { parseContent, type Op } from '../content/tokenizer';

export const UNDERLINE_TAG = 'PWUnderline';
/** Distance of the bar's middle below the baseline and its thickness, in ems (the values of the standard Helvetica and Times). */
const DROP = 0.1;
const THICKNESS = 0.05;

interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface UnderlineMark {
  streamIndex: number;
  /** Byte range of the whole marked sequence (BMC to EMC). */
  s: number;
  e: number;
  /** The bar in the page's own coordinates. */
  box: Box;
  /** Whether the bar runs along the page's own x axis (it always does when Paperwright wrote it and the page was not changed since). */
  upright: boolean;
}

export interface UnderlineBar {
  /** Left end, baseline and length of the text above it, in the page's own coordinates; `em` is the size of the text there. */
  x: number;
  baseline: number;
  width: number;
  em: number;
  /** The operator that sets its colour ("1 0 0 rg"), the text's own colour. */
  fill: string;
}

const fmt = (n: number): string => (Math.round(n * 1e6) / 1e6).toString();
const TAG_BYTES = Array.from(UNDERLINE_TAG, (c) => c.charCodeAt(0));

function mentions(bytes: Uint8Array): boolean {
  const first = TAG_BYTES[0] as number;
  for (let i = bytes.indexOf(first); i >= 0; i = bytes.indexOf(first, i + 1)) {
    if (TAG_BYTES.every((b, k) => bytes[i + k] === b)) return true;
  }
  return false;
}

/** Every underline Paperwright has drawn on the page. */
export function readUnderlines(_ctx: PDFContext, streams: readonly ContentStream[]): UnderlineMark[] {
  if (!streams.some((s) => mentions(s.bytes))) return [];
  const out: UnderlineMark[] = [];
  let ctm: Matrix = [1, 0, 0, 1, 0, 0];
  const stack: Matrix[] = [];
  streams.forEach((stream, streamIndex) => {
    const ops: Op[] = parseContent(stream.bytes);
    let open: { s: number; depth: number; box: Box | null; upright: boolean } | null = null;
    for (const op of ops) {
      const n = op.args.map((a) => (a.t === 'num' ? a.v : 0));
      if (op.op === 'q') stack.push(ctm);
      else if (op.op === 'Q') ctm = stack.pop() ?? ctm;
      else if (op.op === 'cm' && n.length === 6) ctm = multiply(n as Matrix, ctm);
      else if (op.op === 'BMC' || op.op === 'BDC') {
        if (open) open.depth++;
        else if (op.args[0]?.t === 'name' && op.args[0].v === UNDERLINE_TAG) open = { s: op.s, depth: 0, box: null, upright: true };
      } else if (op.op === 'EMC' && open) {
        if (open.depth > 0) open.depth--;
        else {
          if (open.box) out.push({ streamIndex, s: open.s, e: op.e, box: open.box, upright: open.upright });
          open = null;
        }
      } else if (op.op === 're' && open && n.length === 4) {
        const [x, y, w, h] = n as [number, number, number, number];
        const m = ctm;
        const pts = [[x, y], [x + w, y], [x + w, y + h], [x, y + h]].map(([px, py]) => [m[0] * (px as number) + m[2] * (py as number) + m[4], m[1] * (px as number) + m[3] * (py as number) + m[5]] as const);
        const xs = pts.map((p) => p[0]);
        const ys = pts.map((p) => p[1]);
        open.box = { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
        open.upright = Math.abs(m[1]) < 1e-6 && Math.abs(m[2]) < 1e-6;
      }
    }
  });
  return out;
}

/** The marks that lie under a run: just below its baseline and under at least half of its length. */
export function marksUnder(run: TextRun, marks: readonly UnderlineMark[]): UnderlineMark[] {
  const em = run.fontSize * Math.abs(run.matrix[0]);
  const x0 = run.matrix[4];
  const x1 = x0 + run.advance;
  if (!(em > 0) || !(x1 > x0)) return [];
  return marks.filter((m) => {
    const middle = (m.box.y0 + m.box.y1) / 2;
    const below = (run.matrix[5] - middle) / em;
    return m.upright && below > 0 && below < 0.3 && Math.min(x1, m.box.x1) - Math.max(x0, m.box.x0) >= 0.5 * (x1 - x0);
  });
}

/** The marked content that draws the bars, for a place in the content where `ctm` is in force. Null when `ctm` cannot be undone. */
export function underlineContent(bars: readonly UnderlineBar[], ctm: Matrix): string | null {
  const inverse = invert(ctm);
  if (!inverse) return null;
  return bars
    .filter((b) => b.width > 0)
    .map((b) => {
      const t = THICKNESS * b.em;
      return `\n/${UNDERLINE_TAG} BMC q ${inverse.map(fmt).join(' ')} cm ${b.fill} ${fmt(b.x)} ${fmt(b.baseline - DROP * b.em - t / 2)} ${fmt(b.width)} ${fmt(t)} re f Q EMC`;
    })
    .join('');
}

/** Where underlines for text in a text object go: just after the ET that ends it, or -1 when that is not in the same stream. */
export function afterTextObject(ops: readonly Op[], opIndex: number): number {
  for (let i = opIndex + 1; i < ops.length; i++) if ((ops[i] as Op).op === 'ET') return (ops[i] as Op).e;
  return -1;
}
