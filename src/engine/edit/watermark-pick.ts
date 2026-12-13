/**
 * Removing a watermark by pointing at it.
 *
 * `listPageMarks` lists everything a page draws that a reader can click: each block of text, each picture, each drawn shape,
 * each form object (a group of drawing instructions stored once and drawn by reference) and, inside a form object, the things
 * it draws in turn, and each annotation. Every entry carries the exact outline it covers on the page as shown (a turned
 * rectangle for turned text and pictures), its paint order (what is drawn later is on top), and where its drawing
 * instructions are, so that it can be removed for real. Nothing is searched beyond the page asked for.
 *
 * `removeMarks` takes the chosen entries out: the drawing instructions are deleted from the content stream (or the annotation
 * from the page), then the resources only they used, and objects nothing refers to any more are dropped when the file is
 * written. Nothing is painted over. Three reaches:
 *  - `selected`: just the chosen entries;
 *  - `page`: every entry on that page that matches one of them (the same words, picture, drawing or annotation appearance, at
 *    the same angle, opacity and size);
 *  - `document`: every matching entry on every page.
 * For something drawn inside a form object that several places draw (a template on every page, say), `forms: 'instance'`
 * changes only the place the reader clicked: the form is copied for that place and the copy is changed. `forms: 'all'`
 * changes the form itself, so every place that draws it changes. For a whole form object, `instance` removes this one use of it
 * and `all` every use of it in the document.
 *
 * Every change is checked: after the instructions are removed, every other text run and drawn object in each changed content
 * stream must be exactly what it was, or nothing is changed. A picture that fills most of the page opaquely (a scan) is never
 * offered for removal: a watermark that is part of its pixels cannot be taken out without guessing what is beneath it.
 */

import { PDFArray, PDFDict, PDFName, PDFRawStream, PDFRef, decodePDFRawStream, type PDFContext, type PDFDocument, type PDFObject } from 'pdf-lib';
import { PaperwrightError } from '../../shared/errors';
import { readPageObjects } from '../content/objects';
import { multiply, pageContentStreams, readPageText, type ContentStream, type Matrix, type TextRun } from '../content/text-runs';
import { ContentSyntaxError, parseContent, replaceRanges, type Op, type Token } from '../content/tokenizer';
import { freshName, privatePageResources, privateSubDict, resourceNameStillUsed, writeContentStreams } from './content-write';
import { visibleBox } from './page-boxes';
import { N, arrayOf, dictOf, items, nameOf, numberOf, resolve, textOf } from './pdf-objects';
import { pruneUnreachable } from './structure';
import { dropUnusedLayers, fnv, isWatermarkArtifact, pageHasInheritingForm } from './watermark';

export type MarkKind = 'text' | 'image' | 'inline-image' | 'shape' | 'form' | 'annotation';

/** One thing on a page that can be clicked, as the interface sees it (points on the page as shown, from its top left). */
export interface MarkInfo {
  id: string;
  kind: MarkKind;
  /** The words, or a short description. */
  label: string;
  /** 0 for something the page draws itself; 1 inside a form object the page draws; and so on. */
  depth: number;
  /** The form object entry this one is drawn inside, or null. */
  parent: string | null;
  /** Paint order on the page: a higher number is drawn later, on top. Annotations are drawn after all page content. */
  order: number;
  /** The exact outline (four corners for text, pictures and forms; the bounds for shapes). */
  outline: Array<[number, number]>;
  rect: { x: number; y: number; width: number; height: number };
  opacity: number;
  /** Angle on the page as shown, in degrees counter-clockwise (0 = upright), with the page's /Rotate taken into account. */
  angle: number;
  /** The file itself labels it a watermark (marked content /Artifact /Watermark, or a Watermark annotation). */
  marked: boolean;
  /** For a form object: how many things it draws. */
  inner: number;
  removable: boolean;
  /** Why it cannot be removed, when it cannot. */
  reason: string | null;
  /** Something the reader should know before removing it. */
  note: string | null;
}

export interface MarkListing {
  pageWidth: number;
  pageHeight: number;
  marks: MarkInfo[];
  truncated: boolean;
  problem: string | null;
}

export type MarkScope = 'selected' | 'page' | 'document';
export type FormReach = 'instance' | 'all';

export interface MarkMatches {
  /** Entries on the page that match the chosen ones (the chosen ones included). */
  onPage: number;
  inDocument: number;
  documentPages: number;
  /** Of those in the document, how many cannot be removed safely (they are left alone). */
  unremovable: number;
  /** How many places in the document draw the form object involved (the chosen form itself, or the one the chosen thing is inside); 0 when none is involved. */
  instances: number;
}

export interface MarkRemoval {
  removed: number;
  pages: number[];
  skipped: number;
}

interface ChainStep {
  /** Where the Do is: the page (stream index into the page's streams) or a form object's single stream. */
  streamIndex: number;
  s: number;
  e: number;
  name: string;
  /** The form object drawn. */
  ref: PDFRef;
}

interface Edit {
  streamIndex: number;
  s: number;
  e: number;
  text: string;
}

interface Mark {
  id: string;
  page: number;
  kind: MarkKind;
  label: string;
  depth: number;
  parent: string | null;
  order: number;
  outline: Array<[number, number]>;
  alpha: number;
  soft: boolean;
  angle: number;
  w: number;
  h: number;
  sig: string;
  marked: boolean;
  chain: ChainStep[];
  /** The form object whose content holds the instructions, or null for the page's own content. */
  scopeRef: PDFRef | null;
  edits: Edit[];
  names: string[];
  formRef: PDFRef | null;
  /** For a whole form object: the path of this use of it (the chain with its own Do added). */
  self: string | null;
  annotIndex: number;
  inner: number;
  removable: boolean;
  reason: string | null;
  note: string | null;
}

const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];
const MAX_MARKS = 5000;
const MAX_OPS = 400_000;
const MAX_DEPTH = 8;
const PATH_BUILD = new Set(['m', 'l', 'c', 'v', 'y', 'h', 're']);
const PATH_PAINT = new Set(['S', 's', 'f', 'F', 'f*', 'B', 'B*', 'b', 'b*']);
const SHOW = new Set(['Tj', 'TJ', "'", '"']);
const PAINTS = new Set([...PATH_PAINT, ...SHOW, 'Do', 'BI', 'sh', 'EI']);
/** What each state operator sets, for deciding whether removing it would change later content. */
const SETS: Record<string, string[]> = {
  Tf: ['Tf'], Tc: ['Tc'], Tw: ['Tw'], Tz: ['Tz'], TL: ['TL'], Ts: ['Ts'], Tr: ['Tr'],
  g: ['fill', 'fillspace'], rg: ['fill', 'fillspace'], k: ['fill', 'fillspace'], cs: ['fill', 'fillspace'], sc: ['fill'], scn: ['fill'],
  G: ['stroke', 'strokespace'], RG: ['stroke', 'strokespace'], K: ['stroke', 'strokespace'], CS: ['stroke', 'strokespace'], SC: ['stroke'], SCN: ['stroke'],
  w: ['w'], J: ['J'], j: ['j'], M: ['M'], d: ['d'], ri: ['ri'], i: ['i'], gs: ['gs'], cm: ['cm'],
};
/** `"` also sets word and character spacing, which stay set after the text object ends. */
const SHOW_SETS: Record<string, string[]> = { '"': ['Tw', 'Tc'] };
const NEVER_RESET = new Set(['gs', 'cm']);

const num = (t: Token | undefined): number => (t && t.t === 'num' ? t.v : 0);
const apply = (m: Matrix, x: number, y: number): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
const angleOf = (m: Matrix): number => {
  const a = (Math.atan2(m[1], m[0]) * 180) / Math.PI;
  return Math.round(a * 10) / 10;
};
const corners = (m: Matrix, x0: number, y0: number, x1: number, y1: number): Array<[number, number]> => [apply(m, x0, y0), apply(m, x1, y0), apply(m, x1, y1), apply(m, x0, y1)];
const dist = (a: [number, number], b: [number, number]): number => Math.hypot(a[0] - b[0], a[1] - b[1]);
const polyArea = (p: Array<[number, number]>): number => {
  let s = 0;
  for (let i = 0; i < p.length; i++) {
    const a = p[i]!;
    const b = p[(i + 1) % p.length]!;
    s += a[0] * b[1] - b[0] * a[1];
  }
  return Math.abs(s) / 2;
};
const refuse = (detail: string): PaperwrightError => new PaperwrightError('edit-invalid-selection', `This cannot be removed: ${detail}.`);
const enc = new TextEncoder();

/** The corners of the smallest rectangle, turned by `angle`, that holds the points. */
function turnedBox(points: Array<[number, number]>, angle: number): Array<[number, number]> {
  const t = (angle * Math.PI) / 180;
  const c = Math.cos(t);
  const s = Math.sin(t);
  const local = points.map(([x, y]) => [x * c + y * s, -x * s + y * c] as [number, number]);
  const xs = local.map((p) => p[0]);
  const ys = local.map((p) => p[1]);
  const x0 = Math.min(...xs);
  const x1 = Math.max(...xs);
  const y0 = Math.min(...ys);
  const y1 = Math.max(...ys);
  const back = (x: number, y: number): [number, number] => [x * c - y * s, x * s + y * c];
  return [back(x0, y0), back(x1, y0), back(x1, y1), back(x0, y1)];
}

function resourcesOf(ctx: PDFContext, owner: PDFDict): PDFDict | undefined {
  let node: PDFDict | undefined = owner;
  for (let i = 0; node && i < 40; i++) {
    const r = dictOf(ctx, node.get(N('Resources')));
    if (r) return r;
    node = dictOf(ctx, node.get(N('Parent')));
  }
  return undefined;
}

interface ScopeData {
  streams: ContentStream[];
  ops: Op[][];
  runs: TextRun[];
}

interface Scan {
  doc: PDFDocument;
  ctx: PDFContext;
  page: number;
  pageArea: number;
  marks: Mark[];
  order: number;
  truncated: boolean;
  /** Parsed form objects, by reference, shared by every place that draws them. */
  forms: Map<string, ScopeData | null>;
}

interface ScopeInput {
  owner: PDFDict;
  data: ScopeData;
  base: Matrix;
  alpha: number;
  soft: boolean;
  chain: ChainStep[];
  scopeRef: PDFRef | null;
  depth: number;
  parent: string | null;
  stack: string[];
}

function formData(scan: Scan, ref: PDFRef): ScopeData | null {
  const key = ref.tag;
  if (scan.forms.has(key)) return scan.forms.get(key) ?? null;
  const form = scan.ctx.lookup(ref);
  let data: ScopeData | null = null;
  if (form instanceof PDFRawStream && form.dict.has(N('Resources'))) {
    try {
      const bytes = decodePDFRawStream(form).decode();
      const streams: ContentStream[] = [{ ref, bytes }];
      const ops = [parseContent(bytes)];
      let runs: TextRun[] = [];
      try {
        runs = readPageText(scan.ctx, form.dict as unknown as PDFDict, streams).runs;
      } catch {
        runs = [];
      }
      data = { streams, ops, runs };
    } catch {
      data = null;
    }
  }
  scan.forms.set(key, data);
  return data;
}

/**
 * Whether removing the operations from..to of stream `si` leaves everything drawn after them unchanged: state they set
 * (colour, font, transform...) must be put back by a Q or set again before anything else is painted.
 */
function neutral(ops: Op[][], si: number, from: number, to: number): boolean {
  const leaked = new Set<string>();
  let depth = 0;
  for (let i = from; i <= to; i++) {
    const o = ops[si]![i]!;
    if (o.op === 'q') depth++;
    else if (o.op === 'Q') {
      depth--;
      if (depth < 0) return false;
    } else if (depth === 0) {
      for (const c of SETS[o.op] ?? []) leaked.add(c);
      for (const c of SHOW_SETS[o.op] ?? []) leaked.add(c);
    }
  }
  if (depth !== 0) return false;
  if (leaked.size === 0) return true;
  depth = 0;
  for (let s = si; s < ops.length; s++) {
    const list = ops[s]!;
    for (let i = s === si ? to + 1 : 0; i < list.length; i++) {
      const o = list[i]!;
      if (o.op === 'q') depth++;
      else if (o.op === 'Q') {
        depth--;
        if (depth < 0) return true;
      } else if (PAINTS.has(o.op) || (o.op === 'T*' && leaked.has('TL'))) {
        return false;
      } else if (depth === 0) {
        for (const c of SETS[o.op] ?? []) if (!NEVER_RESET.has(c)) leaked.delete(c);
        if (leaked.size === 0) return true;
      }
    }
  }
  return true;
}

function xobject(ctx: PDFContext, resources: PDFDict | undefined, name: string): { ref: PDFRef | null; stream: PDFRawStream | null; subtype: string | null } {
  const raw = dictOf(ctx, resources?.get(N('XObject')))?.get(N(name));
  const target = resolve(ctx, raw);
  if (!(target instanceof PDFRawStream)) return { ref: null, stream: null, subtype: null };
  return { ref: raw instanceof PDFRef ? raw : null, stream: target, subtype: nameOf(ctx, target.dict.get(N('Subtype')))?.decodeText() ?? null };
}

function streamHash(stream: PDFRawStream): string {
  try {
    return fnv(decodePDFRawStream(stream).decode());
  } catch {
    return fnv(stream.contents);
  }
}

interface Paint {
  kind: 'text' | 'image' | 'inline-image' | 'shape' | 'form';
  si: number;
  first: number;
  last: number;
  /** Text: the runs, and whether they are the whole BT..ET block. */
  runs?: TextRun[];
  whole?: boolean;
  outline: Array<[number, number]>;
  angle: number;
  w: number;
  h: number;
  alpha: number;
  soft: boolean;
  sig: string;
  label: string;
  marked: boolean;
  name: string | null;
  formRef?: PDFRef | null;
  formMatrix?: Matrix;
  ctm: Matrix;
  order: number;
  clip?: boolean;
  bigOpaque?: boolean;
}

interface Enclosure {
  si: number;
  start: number;
  end: number;
  paints: number[];
}

function scanScope(scan: Scan, input: ScopeInput): void {
  const { ctx } = scan;
  const resources = resourcesOf(ctx, input.owner);
  const ops = input.data.ops;
  const paints: Paint[] = [];
  const closed: Enclosure[] = [];
  let ctm = input.base;
  let alpha = input.alpha;
  let soft = input.soft;
  const gstack: Array<{ ctm: Matrix; alpha: number; soft: boolean; enc: Enclosure }> = [];
  const mstack: Array<{ enc: Enclosure; marked: boolean }> = [];
  let bt: { enc: Enclosure; alphaMin: number } | null = null;
  let path: { si: number; first: number; points: Array<[number, number]>; ctm: Matrix } | null = null;
  let clipNext = false;
  let lineWidth = 1;
  const wstack: number[] = [];
  const markedNow = (): boolean => mstack.some((m) => m.marked);
  const open = (): Enclosure[] => [...gstack.map((g) => g.enc), ...mstack.map((m) => m.enc), ...(bt ? [bt.enc] : [])];
  const add = (p: Omit<Paint, 'order'>): void => {
    const paint: Paint = { ...p, order: scan.order++ };
    paints.push(paint);
    const index = paints.length - 1;
    for (const e of open()) e.paints.push(index);
  };
  const pageArea = scan.pageArea;
  let total = 0;
  ops.forEach((list, si) => {
    total += list.length;
    if (total > MAX_OPS) throw new ContentSyntaxError('too many drawing instructions', 0);
    list.forEach((op, i) => {
      const a = op.args;
      if (PATH_BUILD.has(op.op) && !bt) {
        if (!path) path = { si, first: i, points: [], ctm };
        const nums = a.map(num);
        if (op.op === 're' && nums.length === 4) {
          const [x, y, w, h] = nums as [number, number, number, number];
          path.points.push(apply(ctm, x, y), apply(ctm, x + w, y), apply(ctm, x + w, y + h), apply(ctm, x, y + h));
        } else if (op.op !== 'h') for (let k = 0; k + 1 < nums.length; k += 2) path.points.push(apply(ctm, nums[k]!, nums[k + 1]!));
        return;
      }
      switch (op.op) {
        case 'q':
          gstack.push({ ctm, alpha, soft, enc: { si, start: i, end: -1, paints: [] } });
          wstack.push(lineWidth);
          return;
        case 'Q': {
          const top = gstack.pop();
          if (!top) return;
          if (top.enc.si === si) closed.push({ ...top.enc, end: i });
          ({ ctm, alpha, soft } = top);
          lineWidth = wstack.pop() ?? lineWidth;
          return;
        }
        case 'cm':
          if (a.length === 6) ctm = multiply(a.map(num) as Matrix, ctm);
          return;
        case 'w':
          lineWidth = num(a[0]);
          return;
        case 'gs': {
          const name = a[0];
          if (name?.t !== 'name') return;
          const g = dictOf(ctx, dictOf(ctx, resources?.get(N('ExtGState')))?.get(N(name.v)));
          if (!g) return;
          const ca = numberOf(ctx, g.get(N('ca')));
          if (ca !== undefined) alpha = input.alpha * ca;
          const sm = resolve(ctx, g.get(N('SMask')));
          if (sm !== undefined) soft = input.soft || sm instanceof PDFDict;
          const bm = resolve(ctx, g.get(N('BM')));
          if (bm !== undefined && bm instanceof PDFName && !['Normal', 'Compatible'].includes(bm.decodeText())) soft = true;
          if (bt) bt.alphaMin = Math.min(bt.alphaMin, alpha);
          return;
        }
        case 'BDC':
        case 'BMC':
          mstack.push({ enc: { si, start: i, end: -1, paints: [] }, marked: isWatermarkArtifact(ctx, resources, op) });
          return;
        case 'EMC': {
          const top = mstack.pop();
          if (top && top.enc.si === si) closed.push({ ...top.enc, end: i });
          return;
        }
        case 'BT':
          bt = { enc: { si, start: i, end: -1, paints: [] }, alphaMin: alpha };
          return;
        case 'ET': {
          if (!bt) return;
          const block = bt;
          const startByte = list[block.enc.start]!.s;
          const inside = input.data.runs.filter((r) => r.streamIndex === si && r.s >= startByte && r.e <= op.e);
          // consecutive runs that look alike make one clickable block; a different font, size, colour or angle starts another
          const groups: TextRun[][] = [];
          for (const r of inside) {
            const key = `${r.style}|${angleOf(multiply(r.matrix, input.base))}`;
            const last = groups[groups.length - 1];
            if (last && `${last[0]!.style}|${angleOf(multiply(last[0]!.matrix, input.base))}` === key) last.push(r);
            else groups.push([r]);
          }
          for (const g of groups) {
            const m0 = multiply(g[0]!.matrix, input.base);
            const angle = angleOf(m0);
            const pts = g.flatMap((r) => r.quad.map(([x, y]) => apply(input.base, x, y)));
            const outline = turnedBox(pts, angle);
            const words = g.map((r) => r.text).join('').replace(/\s+/g, ' ').trim();
            const size = Math.hypot(m0[2], m0[3]) * g[0]!.fontSize;
            add({
              kind: 'text',
              si,
              first: groups.length === 1 ? block.enc.start : list.findIndex((o) => o.s === g[0]!.s),
              last: groups.length === 1 ? i : list.findIndex((o) => o.e === g[g.length - 1]!.e),
              runs: g,
              whole: groups.length === 1,
              outline,
              angle,
              w: dist(outline[0]!, outline[1]!),
              h: dist(outline[1]!, outline[2]!),
              alpha: Math.min(block.alphaMin, alpha),
              soft,
              sig: `t:${words.toLowerCase()}|${Math.round(size * 2) / 2}`,
              label: words || '(text)',
              marked: markedNow(),
              name: null,
              ctm,
            });
          }
          if (bt.enc.si === si) closed.push({ ...bt.enc, end: i });
          bt = null;
          return;
        }
        case 'W':
        case 'W*':
          clipNext = true;
          return;
        case 'n':
          path = null;
          clipNext = false;
          return;
        case 'BI': {
          const outline = corners(ctm, 0, 0, 1, 1);
          add({ kind: 'inline-image', si, first: i, last: i, outline, angle: angleOf(ctm), w: Math.hypot(ctm[0], ctm[1]), h: Math.hypot(ctm[2], ctm[3]), alpha, soft, sig: `ii:${fnv(input.data.streams[si]!.bytes.subarray(op.s, op.e))}`, label: 'inline picture', marked: markedNow(), name: null, ctm, bigOpaque: alpha >= 0.95 && !soft && polyArea(outline) / pageArea >= 0.5 });
          return;
        }
        case 'Do': {
          const name = a[0]?.t === 'name' ? a[0].v : null;
          if (!name) return;
          const x = xobject(ctx, resources, name);
          if (!x.stream) return;
          if (x.subtype === 'Image') {
            const outline = corners(ctm, 0, 0, 1, 1);
            const w = numberOf(ctx, x.stream.dict.get(N('Width'))) ?? 0;
            const h = numberOf(ctx, x.stream.dict.get(N('Height'))) ?? 0;
            const shaped = x.stream.dict.has(N('SMask')) || x.stream.dict.has(N('Mask'));
            add({ kind: 'image', si, first: i, last: i, outline, angle: angleOf(ctm), w: Math.hypot(ctm[0], ctm[1]), h: Math.hypot(ctm[2], ctm[3]), alpha, soft: soft || shaped, sig: `i:${w}x${h}:${streamHash(x.stream)}`, label: `picture ${w}×${h}`, marked: markedNow(), name, ctm, bigOpaque: alpha >= 0.95 && !soft && !shaped && polyArea(outline) / pageArea >= 0.5 });
          } else if (x.subtype === 'Form') {
            const bb = items(arrayOf(ctx, x.stream.dict.get(N('BBox')))).map((v) => numberOf(ctx, v) ?? 0);
            const fm = items(arrayOf(ctx, x.stream.dict.get(N('Matrix')))).map((v) => numberOf(ctx, v) ?? 0);
            const formMatrix: Matrix = fm.length === 6 ? (fm as Matrix) : IDENTITY;
            const total = multiply(formMatrix, ctm);
            const outline = bb.length === 4 ? corners(total, Math.min(bb[0]!, bb[2]!), Math.min(bb[1]!, bb[3]!), Math.max(bb[0]!, bb[2]!), Math.max(bb[1]!, bb[3]!)) : corners(ctm, 0, 0, 1, 1);
            add({ kind: 'form', si, first: i, last: i, outline, angle: angleOf(total), w: dist(outline[0]!, outline[1]!), h: dist(outline[1]!, outline[2]!), alpha, soft, sig: `f:${x.ref ? x.ref.tag : ''}:${streamHash(x.stream)}`, label: 'drawing group (form object)', marked: markedNow(), name, formRef: x.ref, formMatrix, ctm });
          }
          return;
        }
        case 'sh':
          return;
        default:
          if (PATH_PAINT.has(op.op)) {
            const p = path as { si: number; first: number; points: Array<[number, number]>; ctm: Matrix } | null;
            if (p && p.si === si && p.points.length > 0) {
              const stroke = op.op === 'S' || op.op === 's' || op.op === 'B' || op.op === 'B*' || op.op === 'b' || op.op === 'b*';
              const grow = stroke ? (lineWidth / 2) * Math.hypot(ctm[0], ctm[1]) : 0;
              const xs = p.points.map((q) => q[0]);
              const ys = p.points.map((q) => q[1]);
              const box = { x0: Math.min(...xs) - grow, y0: Math.min(...ys) - grow, x1: Math.max(...xs) + grow, y1: Math.max(...ys) + grow };
              const outline: Array<[number, number]> = [[box.x0, box.y0], [box.x1, box.y0], [box.x1, box.y1], [box.x0, box.y1]];
              const bytes = input.data.streams[si]!.bytes.subarray(list[p.first]!.s, op.e);
              add({ kind: 'shape', si, first: p.first, last: i, outline, angle: 0, w: box.x1 - box.x0, h: box.y1 - box.y0, alpha, soft, sig: `s:${fnv(bytes)}|${p.ctm.slice(0, 4).map((v) => v.toFixed(3)).join(',')}`, label: 'drawn shape', marked: markedNow(), name: null, ctm: p.ctm, clip: clipNext });
            }
            path = null;
            clipNext = false;
          }
      }
    });
  });

  const balancedEnc = closed.filter((e) => e.end >= e.start);
  for (let index = 0; index < paints.length; index++) {
    const p = paints[index]!;
    if (scan.marks.length >= MAX_MARKS) {
      scan.truncated = true;
      return;
    }
    const list = ops[p.si]!;
    const pathKey = input.chain.map((c) => `${c.streamIndex}.${c.s}`).join('>');
    const id = `${pathKey}/${p.kind[0]}${p.si}.${list[p.first]!.s}`;
    let edits: Edit[] = [];
    let first = p.first;
    let last = p.last;
    let removable = true;
    let reason: string | null = null;
    if (p.kind !== 'text' || p.whole) {
      // the outermost q..Q, marked-content or text block that holds this and nothing else, when taking it out changes nothing else
      const holders = balancedEnc.filter((e) => e.si === p.si && e.start <= p.first && e.end >= p.last && e.paints.length === 1 && e.paints[0] === index).sort((x, y) => x.start - y.start);
      const chosen = holders.find((e) => neutral(ops, p.si, e.start, e.end));
      if (chosen) ((first = chosen.start), (last = chosen.end));
      else if (p.kind === 'text' || !neutral(ops, p.si, p.first, p.last)) {
        first = -1;
      }
    } else first = -1;
    if (first >= 0) edits = [{ streamIndex: p.si, s: list[first]!.s, e: list[last]!.e, text: '\n' }];
    else if (p.kind === 'text' && p.runs) {
      // only the operations that show the text: positions and fonts stay for whatever follows
      for (const r of p.runs) {
        const o = list.find((x) => x.s === r.s && x.e === r.e);
        if (!o) continue;
        if (o.op === '"') {
          removable = false;
          reason = 'its text is drawn together with spacing settings that the following text uses';
        }
        edits.push({ streamIndex: p.si, s: r.s, e: r.e, text: o.op === "'" ? ' T* ' : ' ' });
      }
      first = p.first;
      last = p.last;
    } else {
      removable = false;
      reason = 'its drawing instructions change settings (colour, font, position) that later content depends on';
    }
    if (p.clip) {
      removable = false;
      reason = 'it is also a clipping outline that limits what else on the page is shown';
    }
    const self = p.kind === 'form' ? (pathKey ? `${pathKey}>${p.si}.${list[p.first]!.s}` : `${p.si}.${list[p.first]!.s}`) : null;
    const names = new Set<string>();
    for (const ed of edits) for (const o of list) if (o.s >= ed.s && o.e <= ed.e) for (const t of o.args) if (t.t === 'name') names.add(t.v);
    if (p.bigOpaque) {
      removable = false;
      reason =
        'this is one opaque picture covering most of the page, probably a scan or photo. A watermark that is part of its pixels cannot be removed without losing or guessing the content beneath it, so the picture is left as it is. Marks stored separately from it (text, another picture or a drawing laid over it) can be removed';
    }
    const mark: Mark = {
      id,
      page: scan.page,
      kind: p.kind,
      label: p.label,
      depth: input.depth,
      parent: input.parent,
      order: p.order,
      outline: p.outline,
      alpha: p.alpha,
      soft: p.soft,
      angle: p.angle,
      w: p.w,
      h: p.h,
      sig: p.sig,
      marked: p.marked,
      chain: input.chain,
      scopeRef: input.scopeRef,
      edits,
      names: [...names],
      formRef: p.formRef ?? null,
      self,
      annotIndex: -1,
      inner: 0,
      removable,
      reason,
      note: null,
    };
    scan.marks.push(mark);
    if (p.kind === 'form' && p.formRef && p.name && input.depth < MAX_DEPTH && !input.stack.includes(p.formRef.tag)) {
      const data = formData(scan, p.formRef);
      const before = scan.marks.length;
      if (data) {
        const step: ChainStep = { streamIndex: p.si, s: list[p.first]!.s, e: list[p.first]!.e, name: p.name, ref: p.formRef };
        const formDict = (scan.ctx.lookup(p.formRef) as PDFRawStream).dict as unknown as PDFDict;
        scanScope(scan, {
          owner: formDict,
          data,
          base: multiply(p.formMatrix ?? IDENTITY, p.ctm),
          alpha: p.alpha,
          soft: p.soft,
          chain: [...input.chain, step],
          scopeRef: p.formRef,
          depth: input.depth + 1,
          parent: id,
          stack: [...input.stack, p.formRef.tag],
        });
      }
      const innerMarks = scan.marks.slice(before);
      mark.inner = innerMarks.filter((m) => m.parent === id).length;
      const words = innerMarks.filter((m) => m.kind === 'text').map((m) => m.label).join(' ').replace(/\s+/g, ' ').trim();
      if (words) mark.label = `drawing group with “${words.length > 50 ? `${words.slice(0, 50)}…` : words}”`;
      if (innerMarks.some((m) => m.marked)) mark.marked = true;
      const big = innerMarks.filter((m) => m.kind === 'text' && !m.marked && m.alpha >= 0.95 && Math.abs(m.angle) < 1).length;
      if (mark.inner > 1 && big > 0) mark.note = `This group also draws ${mark.inner - 1} other thing${mark.inner === 2 ? '' : 's'}, including upright text; removing the whole group removes all of them. Pick the watermark inside it instead to keep the rest.`;
    }
    if (p.kind === 'form' && !p.formRef) {
      mark.removable = false;
      mark.reason = 'the drawing group is not stored as a separate object';
    }
  }
}

function annotationMarks(scan: Scan, leaf: PDFDict): void {
  const ctx = scan.ctx;
  items(arrayOf(ctx, leaf.get(N('Annots')))).forEach((entry, index) => {
    const annot = dictOf(ctx, entry);
    if (!annot) return;
    const subtype = nameOf(ctx, annot.get(N('Subtype')))?.decodeText() ?? '';
    if (['Link', 'Popup', 'Widget'].includes(subtype)) return;
    const flags = numberOf(ctx, annot.get(N('F'))) ?? 0;
    if (flags & 2) return; // hidden
    const r = items(arrayOf(ctx, annot.get(N('Rect')))).map((v) => numberOf(ctx, v) ?? 0);
    if (r.length !== 4) return;
    const x0 = Math.min(r[0]!, r[2]!);
    const x1 = Math.max(r[0]!, r[2]!);
    const y0 = Math.min(r[1]!, r[3]!);
    const y1 = Math.max(r[1]!, r[3]!);
    const normal = resolve(ctx, dictOf(ctx, annot.get(N('AP')))?.get(N('N')));
    const sig = `a:${subtype}:${normal instanceof PDFRawStream ? streamHash(normal) : fnv(enc.encode(textOf(ctx, annot.get(N('Contents'))) ?? ''))}`;
    const contents = (textOf(ctx, annot.get(N('Contents'))) ?? '').replace(/\s+/g, ' ').trim();
    const ca = numberOf(ctx, annot.get(N('CA'))) ?? 1;
    scan.marks.push({
      id: `a${index}`,
      page: scan.page,
      kind: 'annotation',
      label: `${subtype === 'Watermark' ? 'watermark' : subtype.toLowerCase() || 'unknown'} annotation${contents ? ` “${contents.slice(0, 50)}”` : ''}`,
      depth: 0,
      parent: null,
      order: 1_000_000 + index,
      outline: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]],
      alpha: ca,
      soft: false,
      angle: 0,
      w: x1 - x0,
      h: y1 - y0,
      sig,
      marked: subtype === 'Watermark',
      chain: [],
      scopeRef: null,
      edits: [],
      names: [],
      formRef: null,
      self: null,
      annotIndex: index,
      inner: 0,
      removable: true,
      reason: null,
      note: null,
    });
  });
}

/** Every clickable thing on one page (0-based), in page coordinates. */
function scanPage(doc: PDFDocument, page: number, forms = new Map<string, ScopeData | null>()): { marks: Mark[]; truncated: boolean; streams: ContentStream[]; ops: Op[][] } {
  const ctx = doc.context;
  const leaf = doc.getPages()[page]?.node;
  if (!leaf) throw refuse('that page does not exist');
  const { crop } = visibleBox(ctx, leaf);
  const streams = pageContentStreams(ctx, leaf);
  const ops = streams.map((s) => parseContent(s.bytes));
  const runs = readPageText(ctx, leaf, streams).runs;
  const scan: Scan = { doc, ctx, page, pageArea: Math.max(1, (crop.x1 - crop.x0) * (crop.y1 - crop.y0)), marks: [], order: 0, truncated: false, forms };
  scanScope(scan, { owner: leaf, data: { streams, ops, runs }, base: IDENTITY, alpha: 1, soft: false, chain: [], scopeRef: null, depth: 0, parent: null, stack: [] });
  annotationMarks(scan, leaf);
  // angles as the reader sees them: a page shown turned (/Rotate) turns everything on it, so the same mark drawn turned back
  // on such a page (as producers do to keep it at the same angle on screen) is the same mark
  const rotate = doc.getPages()[page]!.getRotation().angle;
  for (const m of scan.marks) m.angle = Math.round(((((m.angle - rotate + 180) % 360) + 360) % 360 - 180) * 10) / 10;
  return { marks: scan.marks, truncated: scan.truncated, streams, ops };
}

/** Maps the page's own coordinates to the page as shown (points, origin at the top left, y down). */
function displayMatrix(box: { x0: number; y0: number; x1: number; y1: number }, rotation: number): Matrix {
  switch (((rotation % 360) + 360) % 360) {
    case 90:
      return [0, 1, 1, 0, -box.y0, -box.x0];
    case 180:
      return [-1, 0, 0, 1, box.x1, -box.y0];
    case 270:
      return [0, -1, -1, 0, box.y1, box.x1];
    default:
      return [1, 0, 0, -1, -box.x0, box.y1];
  }
}

export function listPageMarks(doc: PDFDocument, page: number): MarkListing {
  const leaf = doc.getPages()[page]?.node;
  if (!leaf) throw refuse('that page does not exist');
  const rotation = doc.getPages()[page]!.getRotation().angle;
  const { crop } = visibleBox(doc.context, leaf);
  const landscape = rotation % 180 !== 0;
  const pageWidth = landscape ? crop.y1 - crop.y0 : crop.x1 - crop.x0;
  const pageHeight = landscape ? crop.x1 - crop.x0 : crop.y1 - crop.y0;
  const d = displayMatrix(crop, rotation);
  try {
    const { marks, truncated } = scanPage(doc, page);
    return {
      pageWidth,
      pageHeight,
      truncated,
      problem: null,
      marks: marks.map((m) => {
        const outline = m.outline.map(([x, y]) => apply(d, x, y));
        const xs = outline.map((p) => p[0]);
        const ys = outline.map((p) => p[1]);
        return {
          id: m.id,
          kind: m.kind,
          label: m.label,
          depth: m.depth,
          parent: m.parent,
          order: m.order,
          outline,
          rect: { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) },
          opacity: Math.round(m.alpha * 100) / 100,
          angle: m.angle,
          marked: m.marked,
          inner: m.inner,
          removable: m.removable,
          reason: m.reason,
          note: m.note,
        };
      }),
    };
  } catch (error) {
    if (error instanceof ContentSyntaxError) return { pageWidth, pageHeight, marks: [], truncated: false, problem: `the page's drawing instructions could not be read safely: ${error.message}` };
    throw error;
  }
}

/** The same thing drawn again: the same words, picture, drawing or appearance, at the same angle, opacity and size. */
function matches(a: Mark, b: Mark): boolean {
  if (a.kind !== b.kind || a.sig !== b.sig) return false;
  const turn = (((a.angle - b.angle) % 360) + 360) % 360;
  if (Math.min(turn, 360 - turn) > 2) return false;
  if (Math.abs(a.alpha - b.alpha) > 0.05 || a.soft !== b.soft) return false;
  const near = (x: number, y: number): boolean => (x < 1 && y < 1) || (Math.min(x, y) / Math.max(x, y) >= 0.9);
  return near(a.w, b.w) && near(a.h, b.h);
}


function allMarks(doc: PDFDocument): Mark[] {
  const forms = new Map<string, ScopeData | null>();
  const out: Mark[] = [];
  for (let p = 0; p < doc.getPageCount(); p++) {
    try {
      out.push(...scanPage(doc, p, forms).marks);
    } catch {
      /* a page that cannot be read is left alone */
    }
  }
  return out;
}

function pick(doc: PDFDocument, page: number, ids: readonly string[]): { marks: Mark[]; chosen: Mark[] } {
  const { marks } = scanPage(doc, page);
  const chosen = ids.map((id) => {
    const m = marks.find((x) => x.id === id);
    if (!m) throw refuse('it is no longer on the page');
    return m;
  });
  return { marks, chosen };
}

/** The form object whose instances matter for a mark: the form itself for a whole form, else the one it is drawn inside. */
const formOf = (m: Mark): string | null => (m.kind === 'form' ? (m.formRef?.tag ?? null) : (m.scopeRef?.tag ?? null));

export function countMarkMatches(doc: PDFDocument, page: number, ids: readonly string[]): MarkMatches {
  const { marks, chosen } = pick(doc, page, ids);
  const everything = allMarks(doc);
  const onPage = marks.filter((m) => chosen.some((c) => matches(c, m)));
  const inDoc = everything.filter((m) => chosen.some((c) => matches(c, m)));
  const forms = new Set(chosen.map(formOf).filter((x): x is string => x !== null));
  const instances = forms.size === 0 ? 0 : Math.max(...[...forms].map((tag) => everything.filter((m) => m.kind === 'form' && m.formRef?.tag === tag).length));
  return { onPage: onPage.length, inDocument: inDoc.length, documentPages: new Set(inDoc.map((m) => m.page)).size, unremovable: inDoc.filter((m) => !m.removable).length, instances };
}

/** A description of what a content stream shows, for checking that only the removed things changed. */
function shown(ctx: PDFContext, owner: PDFDict, streams: ContentStream[], alias: ReadonlyMap<string, string>): { text: Array<{ at: [number, number]; key: string }>; objects: Array<{ at: [number, number]; key: string }> } {
  const r = (n: number): string => (Math.round(n * 100) / 100).toString();
  const text = readPageText(ctx, owner, streams).runs.map((run) => ({ at: [run.streamIndex, run.s] as [number, number], key: `${run.text}|${run.fontResource}|${r(run.fontSize)}|${run.quad.map((p) => `${r(p[0])},${r(p[1])}`).join(';')}` }));
  const objects = readPageObjects(ctx, owner, streams).objects.map((o) => ({ at: [o.streamIndex, o.s] as [number, number], key: `${o.kind}|${o.resource ? (alias.get(o.resource) ?? o.resource) : ''}|${o.ctm.map(r).join(',')}|${r(o.box.x0)},${r(o.box.y0)},${r(o.box.x1)},${r(o.box.y1)}` }));
  return { text, objects };
}

interface Target {
  key: string;
  /** The page whose streams change (for a page scope), or -1. */
  page: number;
  /** The object to change (a form, or its copy), or null for a page. */
  ref: PDFRef | null;
  /** What it was before (the original form or page dict) and its streams. */
  owner: PDFDict;
  streams: ContentStream[];
  edits: Edit[];
  /** Resource names a removed part used, to drop when nothing else uses them. */
  names: Set<string>;
  alias: Map<string, string>;
}

/** Removes the chosen marks (and, by scope, those matching them). Throws, changing nothing usable, when that is not safe. */
export function removeMarks(doc: PDFDocument, page: number, ids: readonly string[], scope: MarkScope, reach: FormReach): MarkRemoval {
  if (ids.length === 0) throw refuse('nothing was chosen');
  const ctx = doc.context;
  const { marks, chosen } = pick(doc, page, ids);
  for (const c of chosen) if (!c.removable) throw refuse(c.reason ?? 'it is not safe to remove');
  let wanted: Mark[] = scope === 'selected' ? [...chosen] : marks.filter((m) => chosen.some((c) => matches(c, m)));
  const needDoc = scope === 'document' || wanted.some((m) => m.depth > 0 || m.kind === 'form');
  const everything = needDoc ? allMarks(doc) : marks;
  if (scope === 'document') wanted = everything.filter((m) => chosen.some((c) => matches(c, m)));
  const skipped = wanted.filter((m) => !m.removable).length;
  wanted = wanted.filter((m) => m.removable);
  // every use of a whole form object, when that is what was asked
  const formReach: FormReach = scope === 'document' ? 'all' : reach;
  if (formReach === 'all') {
    const tags = new Set(wanted.filter((m) => m.kind === 'form' && m.formRef).map((m) => m.formRef!.tag));
    for (const m of everything) if (m.kind === 'form' && m.formRef && tags.has(m.formRef.tag) && m.removable && !wanted.some((w) => w.page === m.page && w.id === m.id)) wanted.push(m);
  }
  // something inside a form object that is itself being removed goes with it
  const formPaths = new Set(wanted.filter((m) => m.self).map((m) => `${m.page}|${m.self}`));
  wanted = wanted.filter((m) => {
    const steps = m.chain.map((c) => `${c.streamIndex}.${c.s}`);
    for (let k = 1; k <= steps.length; k++) if (formPaths.has(`${m.page}|${steps.slice(0, k).join('>')}`)) return false;
    return true;
  });
  if (wanted.length === 0) throw refuse(skipped > 0 ? 'every match is drawn in a way that cannot be taken out safely' : 'nothing was found to remove');

  // how many places draw each form object, to know when a copy is needed for changing one place only
  const uses = new Map<string, number>();
  for (const m of everything) if (m.kind === 'form' && m.formRef) uses.set(m.formRef.tag, (uses.get(m.formRef.tag) ?? 0) + 1);

  const targets = new Map<string, Target>();
  const pageTarget = (p: number): Target => {
    const key = `p${p}`;
    let t = targets.get(key);
    if (!t) {
      const leaf = doc.getPage(p).node;
      t = { key, page: p, ref: null, owner: leaf, streams: pageContentStreams(ctx, leaf), edits: [], names: new Set(), alias: new Map() };
      targets.set(key, t);
    }
    return t;
  };
  const formTarget = (ref: PDFRef, original: PDFRef): Target => {
    const key = `f${ref.tag}`;
    let t = targets.get(key);
    if (!t) {
      const form = ctx.lookup(original) as PDFRawStream;
      t = { key, page: -1, ref, owner: form.dict as unknown as PDFDict, streams: [{ ref: original, bytes: decodePDFRawStream(form).decode() }], edits: [], names: new Set(), alias: new Map() };
      targets.set(key, t);
    }
    return t;
  };
  const copies = new Map<string, PDFRef>();
  const copyOf = (original: PDFRef): PDFRef => {
    const form = ctx.lookup(original) as PDFRawStream;
    const bytes = decodePDFRawStream(form).decode();
    const entries: Record<string, PDFObject> = {};
    for (const [k, v] of form.dict.entries()) {
      const key = k.decodeText();
      if (key === 'Length' || key === 'Filter' || key === 'DecodeParms' || key === 'DL') continue;
      entries[key] = v;
    }
    return ctx.register(ctx.flateStream(bytes, entries as never));
  };
  const addName = (t: Target, ref: PDFRef, old: string): string => {
    const owner = (t.ref ? (ctx.lookup(t.ref) as PDFRawStream).dict : t.owner) as unknown as PDFDict;
    // a page that takes its resources from the page tree gets its own copy first, so nothing it draws is lost
    if (!dictOf(ctx, owner.get(N('Resources')))) {
      const inherited = resourcesOf(ctx, owner);
      if (inherited) owner.set(N('Resources'), inherited);
    }
    const resources = privatePageResources(ctx, owner);
    const xo = privateSubDict(ctx, resources, 'XObject');
    const name = freshName(xo, `${old}c`);
    xo.set(name, ref);
    t.alias.set(name.decodeText(), old);
    return name.decodeText();
  };
  const touched = new Set<number>();
  const annots = new Map<number, Set<number>>();
  /** Edits to forms changed for every use, repeated in any copy made of them. */
  const formWide = new Map<string, Edit[]>();

  for (const m of wanted) {
    touched.add(m.page);
    if (m.kind === 'annotation') {
      annots.set(m.page, (annots.get(m.page) ?? new Set()).add(m.annotIndex));
      continue;
    }
    let target: Target;
    if (!m.scopeRef) target = pageTarget(m.page);
    else if (formReach === 'all' || (uses.get(m.scopeRef.tag) ?? 0) <= 1 && m.chain.every((c) => (uses.get(c.ref.tag) ?? 0) <= 1)) {
      target = formTarget(m.scopeRef, m.scopeRef);
      formWide.set(m.scopeRef.tag, [...(formWide.get(m.scopeRef.tag) ?? []), ...m.edits]);
    } else {
      // copy each form on the way down for this one place, and point the place at the copy
      let parent = pageTarget(m.page);
      let path = `p${m.page}`;
      for (const step of m.chain) {
        path += `>${step.streamIndex}.${step.s}`;
        let copy = copies.get(path);
        if (!copy) {
          copy = copyOf(step.ref);
          copies.set(path, copy);
          const name = addName(parent, copy, step.name);
          parent.edits.push({ streamIndex: step.streamIndex, s: step.s, e: step.e, text: `/${name} Do` });
          parent.names.add(step.name);
          formTarget(copy, step.ref);
        }
        parent = targets.get(`f${copy.tag}`)!;
      }
      target = parent;
    }
    target.edits.push(...m.edits);
    for (const n of m.names) target.names.add(n);
  }
  for (const [path, copy] of copies) {
    void path;
    const t = targets.get(`f${copy.tag}`)!;
    const original = t.streams[0]!.ref!;
    t.edits.push(...(formWide.get(original.tag) ?? []));
  }

  let removed = wanted.filter((m) => m.kind !== 'annotation').length;
  const droppedXObjects = new Set<string>();
  for (const t of targets.values()) {
    // a removal that holds another change makes it unnecessary; identical removals count once
    const removals = t.edits.filter((e) => e.text.trim() === '' || e.text.trim() === 'T*');
    const unique: Edit[] = [];
    for (const e of t.edits) {
      if (unique.some((u) => u.streamIndex === e.streamIndex && u.s === e.s && u.e === e.e)) continue;
      if (removals.some((r) => r !== e && r.streamIndex === e.streamIndex && r.s <= e.s && r.e >= e.e && (r.s < e.s || r.e > e.e))) continue;
      unique.push(e);
    }
    const isRemoval = (e: Edit): boolean => !e.text.includes('Do');
    const before = shown(ctx, t.owner, t.streams, new Map());
    const inRemoved = (at: [number, number]): boolean => unique.some((e) => isRemoval(e) && e.streamIndex === at[0] && at[1] >= e.s && at[1] < e.e);
    const changed = new Map<number, Uint8Array>();
    const per = new Map<number, Edit[]>();
    for (const e of unique) per.set(e.streamIndex, [...(per.get(e.streamIndex) ?? []), e]);
    try {
      for (const [si, list] of per) changed.set(si, replaceRanges(t.streams[si]!.bytes, list));
    } catch {
      throw refuse('the parts to remove overlap in a way that cannot be separated');
    }
    let owner: PDFDict;
    let after: ContentStream[];
    if (t.page >= 0) {
      const leaf = doc.getPage(t.page).node;
      writeContentStreams(ctx, leaf, t.streams, changed);
      owner = leaf;
      after = pageContentStreams(ctx, leaf);
    } else {
      const ref = t.ref!;
      const current = ctx.lookup(ref) as PDFRawStream;
      const next = changed.get(0) ?? t.streams[0]!.bytes;
      const entries: Record<string, PDFObject> = {};
      for (const [k, v] of current.dict.entries()) {
        const key = k.decodeText();
        if (key === 'Length' || key === 'Filter' || key === 'DecodeParms' || key === 'DL') continue;
        entries[key] = v;
      }
      const replacement = ctx.flateStream(next, entries as never);
      ctx.assign(ref, replacement);
      owner = replacement.dict as unknown as PDFDict;
      after = [{ ref, bytes: next }];
    }
    const now = shown(ctx, owner, after, t.alias);
    const same = (a: string[], b: string[]): boolean => a.length === b.length && a.every((v, i) => v === b[i]);
    if (!same(before.text.filter((x) => !inRemoved(x.at)).map((x) => x.key), now.text.map((x) => x.key)) || !same(before.objects.filter((x) => !inRemoved(x.at)).map((x) => x.key), now.objects.map((x) => x.key))) {
      throw refuse('taking it out would also change other content drawn with it, so nothing was changed');
    }
    // resources that only the removed parts used
    const own = dictOf(ctx, owner.get(N('Resources')));
    if (own && !pageHasInheritingForm(ctx, own) && t.names.size > 0) {
      const resources = privatePageResources(ctx, owner);
      for (const category of ['XObject', 'ExtGState', 'Font', 'Properties', 'Pattern', 'Shading', 'ColorSpace']) {
        const sub = dictOf(ctx, resources.get(N(category)));
        if (!sub) continue;
        const gone = [...sub.keys()].filter((k) => t.names.has(k.decodeText()) && !resourceNameStillUsed(after, k.decodeText()));
        if (gone.length === 0) continue;
        const copy = privateSubDict(ctx, resources, category);
        for (const k of gone) {
          const v = copy.get(k);
          if (category === 'XObject' && v instanceof PDFRef) droppedXObjects.add(v.tag);
          copy.delete(k);
        }
      }
    }
  }

  // other pages may list a removed picture or form without drawing it, which would keep it in the file
  if (droppedXObjects.size > 0) {
    doc.getPages().forEach((p) => {
      const resources = dictOf(ctx, p.node.get(N('Resources')));
      const xo = dictOf(ctx, resources?.get(N('XObject')));
      if (!resources || !xo || pageHasInheritingForm(ctx, resources)) return;
      const listed = [...xo.keys()].filter((k) => {
        const v = xo.get(k);
        return v instanceof PDFRef && droppedXObjects.has(v.tag);
      });
      if (listed.length === 0) return;
      let streams: ContentStream[];
      try {
        streams = pageContentStreams(ctx, p.node);
      } catch {
        return;
      }
      const gone = listed.filter((k) => !resourceNameStillUsed(streams, k.decodeText()));
      if (gone.length === 0) return;
      const copy = privateSubDict(ctx, privatePageResources(ctx, p.node), 'XObject');
      for (const k of gone) copy.delete(k);
    });
  }

  for (const [p, indexes] of annots) {
    const leaf = doc.getPage(p).node;
    const list = arrayOf(ctx, leaf.get(N('Annots')));
    if (!list) continue;
    const keep = items(list).filter((_, i) => !indexes.has(i));
    removed += list.size() - keep.length;
    if (keep.length > 0) leaf.set(N('Annots'), ctx.obj(keep) as PDFArray);
    else leaf.delete(N('Annots'));
  }
  dropUnusedLayers(doc);
  pruneUnreachable(doc);
  return { removed, pages: [...touched].sort((a, b) => a - b), skipped };
}

