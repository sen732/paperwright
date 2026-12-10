/**
 * Watermarks: finding them in the page content and removing them for real.
 *
 * A watermark is something drawn on the page (text, a picture, a form object, or vector shapes) that is not part of the
 * document's own content. Removal deletes the drawing instructions from the content stream, then the resources only they used,
 * and the objects only those used are dropped when the file is written. Nothing is covered with a white rectangle.
 *
 * What counts as evidence, in order of strength:
 *  - `marked`: the drawing sits inside marked content tagged /Artifact with /Subtype /Watermark, which is how Acrobat and
 *    other producers label watermarks, or a watermark annotation. Confidence "certain".
 *  - `layer`: the drawing sits in an optional-content layer whose name contains "watermark". Confidence "likely".
 *  - `repeated`: one text, picture or form drawn on most pages (or several times on a page) and either translucent, set at an
 *    angle, or covering a large part of the page. Confidence "likely".
 *  - `translucent-diagonal`: a single translucent, slanted or page-sized drawing. Confidence "ambiguous".
 * Only "certain" candidates are selected by default; the reader chooses the rest explicitly. Headers, footers and page numbers
 * (upright, opaque, small) are never offered, whatever their repetition.
 *
 * Removal is checked: after the instructions are removed, everything else on the page (every other text run and every other
 * drawn object) must be exactly what it was; if not, nothing is changed.
 *
 * Limits: only drawings made directly by the page's own content (and watermark annotations) are found. A watermark that a
 * producer baked into a form that also holds the page's real content, or into a picture, cannot be separated and is not offered.
 */

import { PDFArray, PDFDict, PDFName, PDFRawStream, PDFRef, decodePDFRawStream, type PDFContext, type PDFDocument, type PDFObject } from 'pdf-lib';
import { PaperwrightError } from '../../shared/errors';
import { readPageObjects } from '../content/objects';
import { multiply, type Matrix } from '../content/text-runs';
import { parseContent, replaceRanges, type Op, type Token } from '../content/tokenizer';
import { privatePageResources, privateSubDict, resourceNameStillUsed, writeContentStreams } from './content-write';
import { visibleBox } from './page-boxes';
import { N, arrayOf, dictOf, items, nameOf, numberOf, resolve } from './pdf-objects';
import { TextEditSession } from './text-edit';
import { pruneUnreachable } from './structure';

export type WatermarkKind = 'text' | 'image' | 'form' | 'shape';
export type WatermarkEvidence = 'marked' | 'layer' | 'repeated' | 'translucent-diagonal' | 'annotation';
export type WatermarkConfidence = 'certain' | 'likely' | 'ambiguous';

export interface WatermarkCandidate {
  /** Stable for the same drawing (it comes from what is drawn), so it can be chosen in one call and removed in another. */
  id: string;
  kind: WatermarkKind;
  evidence: WatermarkEvidence;
  confidence: WatermarkConfidence;
  /** The words, or a short description of the picture or form. */
  label: string;
  /** Pages (0-based) it is on, and how many times it is drawn in all. */
  pages: number[];
  occurrences: number;
  /** Where it is drawn, in the page's own coordinates, for showing the reader. */
  boxes: Array<{ page: number; x0: number; y0: number; x1: number; y1: number }>;
  /** Lowest opacity seen (1 = opaque) and whether any occurrence is slanted. */
  opacity: number;
  slanted: boolean;
  /** Whether it can be removed safely; when false `reason` says why. */
  removable: boolean;
  reason: string | null;
}

export interface WatermarkListing {
  candidates: WatermarkCandidate[];
  notes: string[];
}

interface Unit {
  page: number;
  streamIndex: number;
  s: number;
  e: number;
  kind: WatermarkKind;
  signature: string;
  label: string;
  evidence: WatermarkEvidence | null;
  box: { x0: number; y0: number; x1: number; y1: number };
  alpha: number;
  slanted: boolean;
  areaFraction: number;
  /** Resource names the unit uses. */
  names: string[];
  /** False when its instructions set state that could carry on to later content. */
  stateNeutral: boolean;
}

interface Paint {
  kind: 'text' | 'image' | 'form' | 'inline-image' | 'path';
  op: number; // first operation index
  last: number;
  ctm: Matrix;
  alpha: number;
  name: string | null;
  runs: Array<{ text: string; matrix: Matrix; box: Unit['box'] }>;
}

const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];
const MAX_OPS = 200_000;
const PATH_PAINT = new Set(['S', 's', 'f', 'F', 'f*', 'B', 'B*', 'b', 'b*', 'sh']);
const STATE_OPS = new Set(['gs', 'cm', 'w', 'J', 'j', 'M', 'd', 'ri', 'i', 'g', 'G', 'rg', 'RG', 'k', 'K', 'cs', 'CS', 'sc', 'SC', 'scn', 'SCN', 'Tf', 'Tc', 'Tw', 'Tz', 'TL', 'Ts', 'Tr']);

const num = (t: Token | undefined): number => (t && t.t === 'num' ? t.v : 0);
const apply = (m: Matrix, x: number, y: number): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
const boxOfPoints = (pts: Array<[number, number]>): Unit['box'] => ({ x0: Math.min(...pts.map((p) => p[0])), y0: Math.min(...pts.map((p) => p[1])), x1: Math.max(...pts.map((p) => p[0])), y1: Math.max(...pts.map((p) => p[1])) });
const unitSquare = (m: Matrix): Unit['box'] => boxOfPoints([apply(m, 0, 0), apply(m, 1, 0), apply(m, 0, 1), apply(m, 1, 1)]);

function slantedMatrix(m: Matrix): boolean {
  const deg = (Math.atan2(m[1], m[0]) * 180) / Math.PI;
  const off = Math.abs((((deg % 90) + 90) % 90));
  return Math.min(off, 90 - off) > 5;
}

function fnv(bytes: Uint8Array): string {
  let h = 0x811c9dc5;
  const n = Math.min(bytes.length, 1 << 20);
  for (let i = 0; i < n; i++) h = Math.imul(h ^ bytes[i]!, 0x01000193) >>> 0;
  return `${(h >>> 0).toString(16)}-${bytes.length}`;
}

function xobjectInfo(ctx: PDFContext, resources: PDFDict | undefined, name: string): { subtype: 'Image' | 'Form' | null; signature: string; label: string; box: Unit['box'] | null; matrix: Matrix } {
  const raw = dictOf(ctx, resources?.get(N('XObject')))?.get(N(name));
  const target = resolve(ctx, raw);
  const dict = target instanceof PDFRawStream ? target.dict : undefined;
  const subtype = dict ? nameOf(ctx, dict.get(N('Subtype')))?.decodeText() : undefined;
  if (!(target instanceof PDFRawStream) || !dict || (subtype !== 'Image' && subtype !== 'Form')) return { subtype: null, signature: `?${name}`, label: name, box: null, matrix: IDENTITY };
  let data: Uint8Array = new Uint8Array(0);
  try {
    data = decodePDFRawStream(target).decode();
  } catch {
    data = target.contents;
  }
  if (subtype === 'Image') {
    const w = numberOf(ctx, dict.get(N('Width'))) ?? 0;
    const h = numberOf(ctx, dict.get(N('Height'))) ?? 0;
    return { subtype, signature: `image:${w}x${h}:${fnv(data)}`, label: `picture ${w}×${h}`, box: null, matrix: IDENTITY };
  }
  const bbox = arrayOf(ctx, dict.get(N('BBox')));
  const b = items(bbox).map((v) => numberOf(ctx, v) ?? 0);
  const m = items(arrayOf(ctx, dict.get(N('Matrix')))).map((v) => numberOf(ctx, v) ?? 0);
  const matrix: Matrix = m.length === 6 ? (m as unknown as Matrix) : IDENTITY;
  const box = b.length === 4 ? boxOfPoints([apply(matrix, b[0]!, b[1]!), apply(matrix, b[2]!, b[1]!), apply(matrix, b[0]!, b[3]!), apply(matrix, b[2]!, b[3]!)]) : null;
  return { subtype, signature: `form:${fnv(data)}`, label: 'drawing (form object)', box, matrix };
}

function alphaOf(ctx: PDFContext, resources: PDFDict | undefined, name: string): number | null {
  const gs = dictOf(ctx, dictOf(ctx, resources?.get(N('ExtGState')))?.get(N(name)));
  const v = numberOf(ctx, gs?.get(N('ca')));
  return v === undefined ? null : v;
}

function layerName(ctx: PDFContext, resources: PDFDict | undefined, token: Token | undefined): string | null {
  if (!token) return null;
  if (token.t === 'name') {
    const props = dictOf(ctx, dictOf(ctx, resources?.get(N('Properties')))?.get(N(token.v)));
    const name = props?.get(N('Name'));
    const text = resolve(ctx, name);
    return text && 'decodeText' in text ? (text as unknown as { decodeText(): string }).decodeText() : null;
  }
  return null;
}

/** Whether marked-content properties (inline dictionary or a named property list) say /Subtype /Watermark. */
function isWatermarkArtifact(ctx: PDFContext, resources: PDFDict | undefined, op: Op): boolean {
  const tag = op.args[0];
  if (op.op !== 'BDC' || tag?.t !== 'name' || tag.v !== 'Artifact') return false;
  const props = op.args[1];
  if (props?.t === 'dict') {
    for (let i = 0; i + 1 < props.items.length; i += 2) {
      const k = props.items[i];
      const v = props.items[i + 1];
      if (k?.t === 'name' && k.v === 'Subtype' && v?.t === 'name' && v.v === 'Watermark') return true;
    }
    return false;
  }
  if (props?.t === 'name') {
    const d = dictOf(ctx, dictOf(ctx, resources?.get(N('Properties')))?.get(N(props.v)));
    return nameOf(ctx, d?.get(N('Subtype')))?.decodeText() === 'Watermark';
  }
  return false;
}

interface PageScan {
  units: Unit[];
  /** Raw per-stream parsed operations, for removal. */
  note: string | null;
}

function scanPage(doc: PDFDocument, pageIndex: number, leaf: PDFDict, session: TextEditSession): PageScan {
  const ctx = doc.context;
  const units: Unit[] = [];
  let resources = dictOf(ctx, leaf.get(N('Resources')));
  for (let node: PDFDict | undefined = leaf, i = 0; !resources && node && i < 40; i++) {
    node = dictOf(ctx, node.get(N('Parent')));
    resources = dictOf(ctx, node?.get(N('Resources')));
  }
  const { crop } = visibleBox(ctx, leaf);
  const pageArea = Math.max(1, (crop.x1 - crop.x0) * (crop.y1 - crop.y0));

  session.streams.forEach((stream, streamIndex) => {
    let ops: Op[];
    try {
      ops = parseContent(stream.bytes);
    } catch {
      return;
    }
    if (ops.length > MAX_OPS) return;
    const runsHere = session.page.runs.filter((r) => r.streamIndex === streamIndex);
    let ctm: Matrix = IDENTITY;
    let alpha = 1;
    const gstack: Array<{ ctm: Matrix; alpha: number; start: number; paints: number[] }> = [];
    const paints: Paint[] = [];
    const frames: Array<{ start: number; end: number; paints: number[] }> = [];
    const marks: Array<{ start: number; evidence: WatermarkEvidence | null; paintsAtStart: number; layer: boolean }> = [];
    const markedUnits: Array<{ s: number; e: number; evidence: WatermarkEvidence; first: number; last: number }> = [];
    let balanced = true;
    let btStart = -1;

    const addPaint = (p: Paint): void => {
      paints.push(p);
      for (const f of gstack) f.paints.push(paints.length - 1);
    };

    ops.forEach((op, i) => {
      switch (op.op) {
        case 'q':
          gstack.push({ ctm, alpha, start: i, paints: [] });
          break;
        case 'Q': {
          const top = gstack.pop();
          if (!top) {
            balanced = false;
            break;
          }
          frames.push({ start: top.start, end: i, paints: top.paints });
          ctm = top.ctm;
          alpha = top.alpha;
          break;
        }
        case 'cm':
          if (op.args.length === 6) ctm = multiply([num(op.args[0]), num(op.args[1]), num(op.args[2]), num(op.args[3]), num(op.args[4]), num(op.args[5])], ctm);
          break;
        case 'gs': {
          const name = op.args[0];
          if (name?.t === 'name') {
            const a = alphaOf(ctx, resources, name.v);
            if (a !== null) alpha = a;
          }
          break;
        }
        case 'BDC':
        case 'BMC': {
          let evidence: WatermarkEvidence | null = null;
          let layer = false;
          if (isWatermarkArtifact(ctx, resources, op)) evidence = 'marked';
          else if (op.op === 'BDC' && op.args[0]?.t === 'name' && op.args[0].v === 'OC') {
            const name = layerName(ctx, resources, op.args[1]);
            if (name && /water\s*mark/i.test(name)) {
              evidence = 'layer';
              layer = true;
            }
          }
          marks.push({ start: i, evidence, paintsAtStart: paints.length, layer });
          break;
        }
        case 'EMC': {
          const m = marks.pop();
          if (!m) {
            balanced = false;
            break;
          }
          if (m.evidence && paints.length > m.paintsAtStart) markedUnits.push({ s: ops[m.start]!.s, e: op.e, evidence: m.evidence, first: m.paintsAtStart, last: paints.length - 1 });
          break;
        }
        case 'BT':
          btStart = i;
          break;
        case 'ET': {
          if (btStart >= 0) {
            const inside = runsHere.filter((r) => r.s >= ops[btStart]!.s && r.e <= op.e);
            if (inside.length > 0) addPaint({ kind: 'text', op: btStart, last: i, ctm, alpha, name: null, runs: inside.map((r) => ({ text: r.text, matrix: r.matrix, box: r.box })) });
          }
          btStart = -1;
          break;
        }
        case 'Do': {
          const name = op.args[0];
          if (name?.t !== 'name') break;
          const info = xobjectInfo(ctx, resources, name.v);
          if (info.subtype === 'Image') addPaint({ kind: 'image', op: i, last: i, ctm, alpha, name: name.v, runs: [] });
          else if (info.subtype === 'Form') addPaint({ kind: 'form', op: i, last: i, ctm, alpha, name: name.v, runs: [] });
          break;
        }
        case 'BI':
          addPaint({ kind: 'inline-image', op: i, last: i, ctm, alpha, name: null, runs: [] });
          break;
        default:
          if (PATH_PAINT.has(op.op)) addPaint({ kind: 'path', op: i, last: i, ctm, alpha, name: null, runs: [] });
      }
    });
    if (gstack.length > 0 || marks.length > 0) balanced = false;

    const describe = (ps: Paint[]): { kind: WatermarkKind; signature: string; label: string; box: Unit['box']; alpha: number; slanted: boolean } | null => {
      const text = ps.filter((p) => p.kind === 'text');
      const pics = ps.filter((p) => p.kind === 'image' || p.kind === 'inline-image');
      const forms = ps.filter((p) => p.kind === 'form');
      const paths = ps.filter((p) => p.kind === 'path');
      // a group counts as translucent only if every part is: a faint mark together with ordinary text is not a watermark
      const alphaMin = Math.max(...ps.map((p) => p.alpha));
      if (text.length > 0 && pics.length + forms.length + paths.length === 0) {
        const words = text.flatMap((p) => p.runs.map((r) => r.text)).join(' ').replace(/\s+/g, ' ').trim();
        const all = text.flatMap((p) => p.runs);
        const box = boxOfPoints(all.flatMap((r) => [[r.box.x0, r.box.y0], [r.box.x1, r.box.y1]] as Array<[number, number]>));
        return { kind: 'text', signature: `text:${words.toLowerCase()}`, label: words || '(text)', box, alpha: alphaMin, slanted: all.length > 0 && all.every((r) => slantedMatrix(r.matrix)) };
      }
      if (ps.length === 1 && (pics.length === 1 || forms.length === 1)) {
        const p = ps[0]!;
        if (p.kind === 'form' && p.name) {
          const info = xobjectInfo(ctx, resources, p.name);
          const matrix = multiply(info.matrix, p.ctm);
          const box = info.box ? boxOfPoints([apply(p.ctm, info.box.x0, info.box.y0), apply(p.ctm, info.box.x1, info.box.y0), apply(p.ctm, info.box.x0, info.box.y1), apply(p.ctm, info.box.x1, info.box.y1)]) : unitSquare(p.ctm);
          return { kind: 'form', signature: info.signature, label: info.label, box, alpha: p.alpha, slanted: slantedMatrix(matrix) };
        }
        if (p.kind === 'image' && p.name) {
          const info = xobjectInfo(ctx, resources, p.name);
          return { kind: 'image', signature: info.signature, label: info.label, box: unitSquare(p.ctm), alpha: p.alpha, slanted: slantedMatrix(p.ctm) };
        }
        return { kind: 'image', signature: `inline:${p.ctm.map((v) => v.toFixed(1)).join(',')}`, label: 'inline picture', box: unitSquare(p.ctm), alpha: p.alpha, slanted: slantedMatrix(p.ctm) };
      }
      if (paths.length > 0 && text.length + pics.length + forms.length === 0) {
        return { kind: 'shape', signature: `shape:${paths.length}:${paths.map((p) => p.ctm.map((v) => v.toFixed(1)).join(',')).join('|')}`, label: 'drawn shapes', box: boxOfPoints(paths.map((p) => [p.ctm[4], p.ctm[5]] as [number, number])), alpha: alphaMin, slanted: false };
      }
      // a mix: described as text if there is any text, so the reader can see what it is
      const first = text[0];
      if (first) return { kind: 'text', signature: `mixed:${ps.length}:${text.flatMap((p) => p.runs.map((r) => r.text)).join(' ')}`, label: text.flatMap((p) => p.runs.map((r) => r.text)).join(' ').trim() || '(text and drawing)', box: boxOfPoints(text.flatMap((p) => p.runs).flatMap((r) => [[r.box.x0, r.box.y0], [r.box.x1, r.box.y1]] as Array<[number, number]>)), alpha: alphaMin, slanted: false };
      return null;
    };

    const namesIn = (from: number, to: number): string[] => {
      const out = new Set<string>();
      for (let i = from; i <= to; i++) for (const a of ops[i]!.args) if (a.t === 'name') out.add(a.v);
      return [...out];
    };
    const neutral = (from: number, to: number): boolean => {
      // state set inside carries on only if it is not closed by a Q inside the unit
      let depth = 0;
      let leaks = false;
      for (let i = from; i <= to; i++) {
        const o = ops[i]!.op;
        if (o === 'q') depth++;
        else if (o === 'Q') depth = Math.max(0, depth - 1);
        else if (depth === 0 && STATE_OPS.has(o)) leaks = true;
      }
      return !leaks;
    };

    const claimed = new Set<number>();
    for (const m of markedUnits) {
      const ps = paints.slice(m.first, m.last + 1);
      const d = describe(ps);
      const firstOp = ops.findIndex((o) => o.s === m.s);
      const lastOp = ops.findIndex((o) => o.e === m.e);
      for (let k = m.first; k <= m.last; k++) claimed.add(k);
      if (!d || firstOp < 0 || lastOp < 0) continue;
      units.push({
        page: pageIndex,
        streamIndex,
        s: m.s,
        e: m.e,
        kind: d.kind,
        signature: d.signature,
        label: d.label,
        evidence: m.evidence,
        box: d.box,
        alpha: d.alpha,
        slanted: d.slanted,
        areaFraction: ((d.box.x1 - d.box.x0) * (d.box.y1 - d.box.y0)) / pageArea,
        names: namesIn(firstOp, lastOp),
        stateNeutral: neutral(firstOp, lastOp),
      });
    }

    if (balanced) {
      // outermost q..Q block holding exactly one painted thing, for drawings that are not marked
      const sorted = [...frames].sort((a, b) => a.start - b.start || b.end - a.end);
      let coveredUntil = -1;
      for (const f of sorted) {
        if (f.start <= coveredUntil) continue;
        const ps = f.paints.filter((k) => !claimed.has(k)).map((k) => paints[k]!);
        const some = f.paints.length;
        if (some === 0 || ps.length !== some) continue;
        const group = ps;
        const single = group.length === 1;
        // several text blocks only when each is itself set at an angle or translucent: ordinary text next to a mark must never be swept up
        const textOnly = group.every((p) => p.kind === 'text' && (p.alpha < 0.95 || (p.runs.length > 0 && p.runs.every((r) => slantedMatrix(r.matrix)))));
        if (!(textOnly || single)) continue;
        const d = describe(group);
        if (!d) continue;
        coveredUntil = f.end;
        units.push({
          page: pageIndex,
          streamIndex,
          s: ops[f.start]!.s,
          e: ops[f.end]!.e,
          kind: d.kind,
          signature: d.signature,
          label: d.label,
          evidence: null,
          box: d.box,
          alpha: d.alpha,
          slanted: d.slanted,
          areaFraction: ((d.box.x1 - d.box.x0) * (d.box.y1 - d.box.y0)) / pageArea,
          names: namesIn(f.start, f.end),
          stateNeutral: true,
        });
      }
    }
  });
  return { units, note: null };
}

function watermarkAnnotations(doc: PDFDocument): Array<{ page: number; box: Unit['box']; signature: string }> {
  const ctx = doc.context;
  const out: Array<{ page: number; box: Unit['box']; signature: string }> = [];
  doc.getPages().forEach((page, index) => {
    for (const entry of items(arrayOf(ctx, page.node.get(N('Annots'))))) {
      const annot = dictOf(ctx, entry);
      if (!annot || nameOf(ctx, annot.get(N('Subtype')))?.decodeText() !== 'Watermark') continue;
      const rect = items(arrayOf(ctx, annot.get(N('Rect')))).map((v) => numberOf(ctx, v) ?? 0);
      const box = rect.length === 4 ? { x0: Math.min(rect[0]!, rect[2]!), y0: Math.min(rect[1]!, rect[3]!), x1: Math.max(rect[0]!, rect[2]!), y1: Math.max(rect[1]!, rect[3]!) } : { x0: 0, y0: 0, x1: 0, y1: 0 };
      const ap = dictOf(ctx, annot.get(N('AP')));
      const normal = resolve(ctx, ap?.get(N('N')));
      let sig = 'annotation';
      if (normal instanceof PDFRawStream) {
        try {
          sig = `annotation:${fnv(decodePDFRawStream(normal).decode())}`;
        } catch {
          /* keep the generic signature */
        }
      }
      out.push({ page: index, box, signature: sig });
    }
  });
  return out;
}

const idOf = (kind: WatermarkKind, signature: string): string => `${kind}-${fnv(new TextEncoder().encode(signature)).split('-')[0]}`;

function listUnits(doc: PDFDocument): { units: Unit[]; annotations: ReturnType<typeof watermarkAnnotations>; notes: string[]; sessions: Map<number, TextEditSession> } {
  const notes: string[] = [];
  const units: Unit[] = [];
  const sessions = new Map<number, TextEditSession>();
  doc.getPages().forEach((page, i) => {
    try {
      const session = new TextEditSession(doc, page.node);
      sessions.set(i, session);
      units.push(...scanPage(doc, i, page.node, session).units);
    } catch {
      notes.push(`Page ${i + 1} could not be read safely and was not searched.`);
    }
  });
  return { units, annotations: watermarkAnnotations(doc), notes, sessions };
}

/** Finds watermark candidates in the whole document. Nothing is changed. */
export function findWatermarks(doc: PDFDocument): WatermarkListing {
  const { units, annotations, notes } = listUnits(doc);
  const pageCount = doc.getPageCount();
  const groups = new Map<string, Unit[]>();
  for (const u of units) {
    const key = `${u.kind}|${u.signature}`;
    groups.set(key, [...(groups.get(key) ?? []), u]);
  }
  const candidates: WatermarkCandidate[] = [];
  for (const [, group] of groups) {
    const first = group[0]!;
    const pages = [...new Set(group.map((u) => u.page))].sort((a, b) => a - b);
    const marked = group.some((u) => u.evidence === 'marked');
    const layer = group.some((u) => u.evidence === 'layer');
    const opacity = Math.min(...group.map((u) => u.alpha));
    const slanted = group.some((u) => u.slanted);
    const translucent = opacity < 0.95;
    const large = group.some((u) => u.areaFraction > 0.25);
    const feature = translucent || slanted || large;
    const repeatedPages = pages.length >= Math.max(2, Math.ceil(0.6 * pageCount));
    const tiled = group.length >= 3 && pages.length <= Math.max(1, pages.length) && group.length / pages.length >= 3;
    let evidence: WatermarkEvidence | null = null;
    let confidence: WatermarkConfidence = 'ambiguous';
    if (marked) ((evidence = 'marked'), (confidence = 'certain'));
    else if (layer) ((evidence = 'layer'), (confidence = 'likely'));
    else if ((repeatedPages || tiled) && feature) ((evidence = 'repeated'), (confidence = 'likely'));
    else if ((translucent && (slanted || large)) || (slanted && first.kind === 'text' && translucent)) ((evidence = 'translucent-diagonal'), (confidence = 'ambiguous'));
    if (!evidence) continue;
    const removable = group.every((u) => u.stateNeutral);
    candidates.push({
      id: idOf(first.kind, first.signature),
      kind: first.kind,
      evidence,
      confidence,
      label: first.label,
      pages,
      occurrences: group.length,
      boxes: group.map((u) => ({ page: u.page, ...u.box })),
      opacity,
      slanted,
      removable,
      reason: removable ? null : 'its drawing instructions change settings (colour, font, transform) that later content may depend on, so it cannot be cut out with certainty',
    });
  }
  const bySig = new Map<string, typeof annotations>();
  for (const a of annotations) bySig.set(a.signature, [...(bySig.get(a.signature) ?? []), a]);
  for (const [sig, group] of bySig) {
    candidates.push({
      id: idOf('form', sig),
      kind: 'form',
      evidence: 'annotation',
      confidence: 'certain',
      label: 'watermark annotation',
      pages: [...new Set(group.map((a) => a.page))],
      occurrences: group.length,
      boxes: group.map((a) => ({ page: a.page, ...a.box })),
      opacity: 1,
      slanted: false,
      removable: true,
      reason: null,
    });
  }
  const order = { certain: 0, likely: 1, ambiguous: 2 } as const;
  candidates.sort((a, b) => order[a.confidence] - order[b.confidence] || b.occurrences - a.occurrences || a.id.localeCompare(b.id));
  notes.push('Only drawings made directly by a page\'s own content, and watermark annotations, are searched. A watermark built into a form or picture that also holds real page content cannot be separated and is not listed.');
  return { candidates, notes };
}

const refuse = (detail: string): PaperwrightError => new PaperwrightError('edit-invalid-selection', `The watermark cannot be removed: ${detail}.`);

/** A description of everything a page shows, in order, for checking that removal left the rest alone. */
function shown(doc: PDFDocument, leaf: PDFDict): { text: Array<{ at: string; key: string }>; objects: Array<{ at: string; key: string }> } {
  const session = new TextEditSession(doc, leaf);
  const r = (n: number): string => (Math.round(n * 100) / 100).toString();
  const text = session.page.runs.map((run) => ({ at: `${run.streamIndex}:${run.s}`, key: `${run.text}|${run.fontResource}|${r(run.fontSize)}|${run.quad.map((p) => `${r(p[0])},${r(p[1])}`).join(';')}` }));
  const objects = readPageObjects(doc.context, leaf, session.streams).objects.map((o) => ({ at: `${o.streamIndex}:${o.s}`, key: `${o.kind}|${o.resource}|${o.ctm.map(r).join(',')}|${r(o.box.x0)},${r(o.box.y0)},${r(o.box.x1)},${r(o.box.y1)}` }));
  return { text, objects };
}

export interface WatermarkRemoval {
  removed: number;
  pages: number[];
}

/** Removes the chosen candidates (by id) from the whole document, or throws and changes nothing it has not already undone. */
export function removeWatermarks(doc: PDFDocument, ids: readonly string[]): WatermarkRemoval {
  if (ids.length === 0) throw refuse('none was chosen');
  const ctx = doc.context;
  const listing = findWatermarks(doc);
  const chosen = new Set(ids);
  const known = new Set(listing.candidates.map((c) => c.id));
  for (const id of chosen) if (!known.has(id)) throw refuse('it is no longer in the document');
  for (const c of listing.candidates) if (chosen.has(c.id) && !c.removable) throw refuse(c.reason ?? 'it is not safe to remove');
  const { units, annotations, sessions } = listUnits(doc);
  const wanted = units.filter((u) => chosen.has(idOf(u.kind, u.signature)));
  const touchedPages = new Set<number>();
  let removed = 0;

  const byPage = new Map<number, Unit[]>();
  for (const u of wanted) byPage.set(u.page, [...(byPage.get(u.page) ?? []), u]);
  for (const [pageIndex, list] of byPage) {
    const leaf = doc.getPage(pageIndex).node;
    const session = sessions.get(pageIndex);
    if (!session) throw refuse(`page ${pageIndex + 1} could not be read safely`);
    const before = shown(doc, leaf);
    // drop ranges inside bigger ones
    const ranges = list.filter((u, i) => !list.some((v, j) => j !== i && v.streamIndex === u.streamIndex && v.s <= u.s && v.e >= u.e && (v.s < u.s || v.e > u.e || j < i)));
    const inRange = (at: string): boolean => {
      const [si, s] = at.split(':').map(Number) as [number, number];
      return ranges.some((u) => u.streamIndex === si && s >= u.s && s < u.e);
    };
    const expectText = before.text.filter((t) => !inRange(t.at)).map((t) => t.key);
    const expectObjects = before.objects.filter((t) => !inRange(t.at)).map((t) => t.key);
    const changed = new Map<number, Uint8Array>();
    const streams = session.streams;
    const perStream = new Map<number, Unit[]>();
    for (const u of ranges) perStream.set(u.streamIndex, [...(perStream.get(u.streamIndex) ?? []), u]);
    for (const [si, us] of perStream) changed.set(si, replaceRanges(streams[si]!.bytes, us.map((u) => ({ s: u.s, e: u.e, text: '\n' }))));
    const originalContents = leaf.get(N('Contents'));
    const originalResources = leaf.get(N('Resources'));
    writeContentStreams(ctx, leaf, streams, changed);
    const after = shown(doc, leaf);
    const same = (a: string[], b: string[]): boolean => a.length === b.length && a.every((v, i) => v === b[i]);
    if (!same(expectText, after.text.map((t) => t.key)) || !same(expectObjects, after.objects.map((t) => t.key))) {
      if (originalContents) leaf.set(N('Contents'), originalContents);
      throw refuse(`on page ${pageIndex + 1}, taking it out would also change other content, so nothing was changed`);
    }
    // resources only the removed drawings used
    const names = new Set(ranges.flatMap((u) => u.names));
    const rest = pageContentStreams(session, changed);
    const resources = dictOf(ctx, leaf.get(N('Resources')));
    if (resources && !pageHasInheritingForm(ctx, resources)) {
      const own = privatePageResources(ctx, leaf);
      for (const category of ['XObject', 'ExtGState', 'Font', 'Properties', 'Pattern', 'Shading', 'ColorSpace']) {
        const sub = dictOf(ctx, own.get(N(category)));
        if (!sub) continue;
        const gone = [...sub.keys()].filter((k) => names.has(k.decodeText()) && !resourceNameStillUsed(rest, k.decodeText()));
        if (gone.length === 0) continue;
        const copy = privateSubDict(ctx, own, category);
        for (const k of gone) copy.delete(k);
      }
    } else if (originalResources) leaf.set(N('Resources'), originalResources);
    removed += ranges.length;
    touchedPages.add(pageIndex);
  }

  // watermark annotations
  for (const c of listing.candidates) {
    if (!chosen.has(c.id) || c.evidence !== 'annotation') continue;
    const sigs = new Set(annotations.filter((a) => idOf('form', a.signature) === c.id).map((a) => a.signature));
    doc.getPages().forEach((page, index) => {
      const list = arrayOf(ctx, page.node.get(N('Annots')));
      if (!list) return;
      const keep = items(list).filter((entry) => {
        const annot = dictOf(ctx, entry);
        if (!annot || nameOf(ctx, annot.get(N('Subtype')))?.decodeText() !== 'Watermark') return true;
        const normal = resolve(ctx, dictOf(ctx, annot.get(N('AP')))?.get(N('N')));
        let sig = 'annotation';
        if (normal instanceof PDFRawStream) {
          try {
            sig = `annotation:${fnv(decodePDFRawStream(normal).decode())}`;
          } catch {
            /* generic */
          }
        }
        if (!sigs.has(sig)) return true;
        removed++;
        touchedPages.add(index);
        return false;
      });
      if (keep.length !== list.size()) {
        if (keep.length > 0) page.node.set(N('Annots'), ctx.obj(keep));
        else page.node.delete(N('Annots'));
      }
    });
  }
  if (removed === 0) throw refuse('nothing was found to remove');
  dropUnusedLayers(doc);
  pruneUnreachable(doc);
  return { removed, pages: [...touchedPages].sort((a, b) => a - b) };
}

function pageContentStreams(session: TextEditSession, changed: ReadonlyMap<number, Uint8Array>): Array<{ bytes: Uint8Array }> {
  return session.streams.map((s, i) => ({ bytes: changed.get(i) ?? s.bytes }));
}

/** A form without resources of its own draws with the page's, so names on this page cannot be judged unused. */
function pageHasInheritingForm(ctx: PDFContext, resources: PDFDict): boolean {
  const xo = dictOf(ctx, resources.get(N('XObject')));
  if (!xo) return false;
  for (const [, v] of xo.entries()) {
    const t = resolve(ctx, v);
    if (t instanceof PDFRawStream && nameOf(ctx, t.dict.get(N('Subtype')))?.decodeText() === 'Form' && !t.dict.has(N('Resources'))) return true;
  }
  return false;
}

/** Optional-content groups named "watermark" that no page's property list refers to any more are taken out of the layer list. */
function dropUnusedLayers(doc: PDFDocument): void {
  const ctx = doc.context;
  const props = dictOf(ctx, doc.catalog.get(N('OCProperties')));
  const groups = arrayOf(ctx, props?.get(N('OCGs')));
  if (!props || !groups) return;
  const referenced = new Set<string>();
  for (const page of doc.getPages()) {
    const p = dictOf(ctx, dictOf(ctx, page.node.get(N('Resources')))?.get(N('Properties')));
    if (p) for (const [, v] of p.entries()) if (v instanceof PDFRef) referenced.add(v.tag);
  }
  const doomed = new Set<string>();
  for (const g of items(groups)) {
    if (!(g instanceof PDFRef) || referenced.has(g.tag)) continue;
    const dict = dictOf(ctx, g);
    const name = resolve(ctx, dict?.get(N('Name')));
    const text = name && 'decodeText' in name ? (name as unknown as { decodeText(): string }).decodeText() : '';
    if (/water\s*mark/i.test(text)) doomed.add(g.tag);
  }
  if (doomed.size === 0) return;
  const filterArray = (arr: PDFArray | undefined): PDFArray | undefined => (arr ? (ctx.obj(items(arr).filter((v) => !(v instanceof PDFRef && doomed.has(v.tag)))) as PDFArray) : undefined);
  props.set(N('OCGs'), filterArray(groups) as PDFArray);
  const d = dictOf(ctx, props.get(N('D')));
  if (d) for (const key of ['Order', 'ON', 'OFF']) {
    const a = arrayOf(ctx, d.get(N(key)));
    if (a) d.set(N(key), filterArray(a) as PDFArray);
  }
}
void PDFName;
void (null as unknown as PDFObject);
