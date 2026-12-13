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
import { multiply, pageContentStreams, readPageText, type ContentStream, type Matrix, type TextRun } from '../content/text-runs';
import { parseContent, replaceRanges, type Op, type Token } from '../content/tokenizer';
import { privatePageResources, privateSubDict, resourceNameStillUsed, writeContentStreams } from './content-write';
import { visibleBox } from './page-boxes';
import { N, arrayOf, dictOf, items, nameOf, numberOf, resolve } from './pdf-objects';
import { TextEditSession } from './text-edit';
import { pruneUnreachable } from './structure';

export type WatermarkKind = 'text' | 'image' | 'form' | 'shape';
export type WatermarkEvidence = 'marked' | 'layer' | 'repeated' | 'translucent-diagonal' | 'stencil-picture' | 'annotation';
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

type ScopeId = { kind: 'page' } | { kind: 'form'; ref: PDFRef };

interface Unit {
  page: number;
  scope: ScopeId;
  /** Identifies the place the instructions are in (one per form, however many pages draw it), for removing once. */
  target: string;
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
  /** Painted through a soft mask or a blend mode other than Normal (not plain transparency, but not fully opaque either). */
  soft: boolean;
  /** A picture that is only a shape: a flat-coloured image whose outline comes from its soft mask. */
  stencil: boolean;
}

interface Paint {
  kind: 'text' | 'image' | 'form' | 'inline-image' | 'path';
  op: number; // first operation index
  last: number;
  ctm: Matrix;
  alpha: number;
  name: string | null;
  runs: Array<{ text: string; matrix: Matrix; box: Unit['box'] }>;
  /** For a form drawn here: whether everything inside it looks like a mark (translucent or slanted), as opposed to real content. */
  innerMarkLike?: boolean;
  /** The words drawn inside a form drawn here. */
  innerWords?: string;
  soft?: boolean;
  stencil?: boolean;
}

interface ScopeInput {
  pageIndex: number;
  owner: PDFDict;
  streams: ContentStream[];
  runs: TextRun[];
  /** Maps this scope's coordinates to the page's. */
  base: Matrix;
  alpha0: number;
  scope: ScopeId;
  pageArea: number;
  depth: number;
  stack: string[];
  cache: Map<string, PageScan>;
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

export function fnv(bytes: Uint8Array): string {
  let h = 0x811c9dc5;
  const n = Math.min(bytes.length, 1 << 20);
  for (let i = 0; i < n; i++) h = Math.imul(h ^ bytes[i]!, 0x01000193) >>> 0;
  return `${(h >>> 0).toString(16)}-${bytes.length}`;
}

function xobjectInfo(ctx: PDFContext, resources: PDFDict | undefined, name: string): { subtype: 'Image' | 'Form' | null; signature: string; label: string; box: Unit['box'] | null; matrix: Matrix; shaped?: boolean; uniform?: boolean } {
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
    const shaped = dict.has(N('SMask')) || dict.has(N('Mask'));
    const filter = dict.get(N('Filter'));
    const flat = filter === undefined || /Flate|LZW|RunLength|ASCII/.test(String(filter));
    const uniform = shaped && flat && data.length > 0 && data.length <= 4_000_000 && data.every((b) => b === data[0]);
    return { subtype, signature: `image:${w}x${h}:${fnv(data)}`, label: `picture ${w}×${h}`, box: null, matrix: IDENTITY, shaped, uniform };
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
export function isWatermarkArtifact(ctx: PDFContext, resources: PDFDict | undefined, op: Op): boolean {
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
  /** True when every painted thing in the scope is translucent or slanted (and there is something): the scope looks like a mark, not content. */
  markLike: boolean;
  /** The words the scope draws, for describing it. */
  words: string;
  /** An opaque picture covering at least half of the page is drawn directly here. */
  bigPicture?: boolean;
}

function scanScope(doc: PDFDocument, input: ScopeInput): PageScan {
  const ctx = doc.context;
  const units: Unit[] = [];
  const { pageIndex, owner, base, pageArea } = input;
  let resources = dictOf(ctx, owner.get(N('Resources')));
  for (let node: PDFDict | undefined = owner, i = 0; !resources && node && i < 40; i++) {
    node = dictOf(ctx, node.get(N('Parent')));
    resources = dictOf(ctx, node?.get(N('Resources')));
  }
  const allPaints: Paint[] = [];
  // marks found inside a form are offered only when the form itself is not offered whole (the whole form is the cleaner removal)
  const innerOf = new Map<Paint, Unit[]>();
  const consumed = new Set<Paint>();
  const toPage = (r: TextRun): { text: string; matrix: Matrix; box: Unit['box'] } => ({
    text: r.text,
    matrix: multiply(r.matrix, base),
    box: boxOfPoints([apply(base, r.box.x0, r.box.y0), apply(base, r.box.x1, r.box.y0), apply(base, r.box.x0, r.box.y1), apply(base, r.box.x1, r.box.y1)]),
  });
  const targetOf = (streamIndex: number, s: number, e: number): string => `${input.scope.kind === 'page' ? `p${pageIndex}` : `f${input.scope.ref.tag}`}:${streamIndex}:${s}:${e}`;

  input.streams.forEach((stream, streamIndex) => {
    let ops: Op[];
    try {
      ops = parseContent(stream.bytes);
    } catch {
      return;
    }
    if (ops.length > MAX_OPS) return;
    const runsHere = input.runs.filter((r) => r.streamIndex === streamIndex);
    let ctm: Matrix = base;
    let alpha = input.alpha0;
    let smask = false;
    let blend = false;
    const gstack: Array<{ ctm: Matrix; alpha: number; smask: boolean; blend: boolean; start: number; paints: number[] }> = [];
    const paints: Paint[] = [];
    const frames: Array<{ start: number; end: number; paints: number[] }> = [];
    const marks: Array<{ start: number; evidence: WatermarkEvidence | null; paintsAtStart: number; layer: boolean }> = [];
    const markedUnits: Array<{ s: number; e: number; evidence: WatermarkEvidence; first: number; last: number }> = [];
    let balanced = true;
    let btStart = -1;

    const addPaint = (p: Paint): void => {
      p.soft = (p.soft ?? false) || smask || blend;
      paints.push(p);
      allPaints.push(p);
      for (const f of gstack) f.paints.push(paints.length - 1);
    };

    ops.forEach((op, i) => {
      switch (op.op) {
        case 'q':
          gstack.push({ ctm, alpha, smask, blend, start: i, paints: [] });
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
          smask = top.smask;
          blend = top.blend;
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
            const gsd = dictOf(ctx, dictOf(ctx, resources?.get(N('ExtGState')))?.get(N(name.v)));
            const sm = gsd ? resolve(ctx, gsd.get(N('SMask'))) : undefined;
            if (sm !== undefined) smask = sm instanceof PDFDict;
            const bm = gsd ? resolve(ctx, gsd.get(N('BM'))) : undefined;
            if (bm !== undefined) blend = bm instanceof PDFName ? !['Normal', 'Compatible'].includes(bm.decodeText()) : true;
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
            if (inside.length > 0) addPaint({ kind: 'text', op: btStart, last: i, ctm, alpha, name: null, runs: inside.map(toPage) });
          }
          btStart = -1;
          break;
        }
        case 'Do': {
          const name = op.args[0];
          if (name?.t !== 'name') break;
          const info = xobjectInfo(ctx, resources, name.v);
          if (info.subtype === 'Image') addPaint({ kind: 'image', op: i, last: i, ctm, alpha, name: name.v, runs: [], stencil: info.uniform === true });
          else if (info.subtype === 'Form') {
            const paint: Paint = { kind: 'form', op: i, last: i, ctm, alpha, name: name.v, runs: [] };
            const inner = scanForm(doc, input, resources, name.v, info.matrix, ctm, alpha);
            if (inner) {
              innerOf.set(paint, inner.units);
              paint.innerMarkLike = inner.markLike;
              paint.innerWords = inner.words;
            }
            addPaint(paint);
          }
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

    // the same words or picture drawn upright and opaque (real content) must never share a candidate with a faint slanted copy
    const styled = (d: { signature: string; alpha: number; slanted: boolean; box: Unit['box'] }, explicit = false): string =>
      `${d.signature}|${d.slanted ? 's' : 'u'}${d.alpha < 0.95 ? 't' : 'o'}${explicit || ((d.box.x1 - d.box.x0) * (d.box.y1 - d.box.y0)) / pageArea <= 0.25 ? 'S' : 'L'}`;
    const describe = (ps: Paint[], explicit: boolean): { kind: WatermarkKind; signature: string; label: string; box: Unit['box']; alpha: number; slanted: boolean } | null => {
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
          // a form that also holds ordinary content is not one watermark: only the marks inside it can be offered
          if (!explicit && p.innerMarkLike === false) return null;
          const info = xobjectInfo(ctx, resources, p.name);
          const matrix = multiply(info.matrix, p.ctm);
          const box = info.box ? boxOfPoints([apply(p.ctm, info.box.x0, info.box.y0), apply(p.ctm, info.box.x1, info.box.y0), apply(p.ctm, info.box.x0, info.box.y1), apply(p.ctm, info.box.x1, info.box.y1)]) : unitSquare(p.ctm);
          return { kind: 'form', signature: info.signature, label: p.innerWords ? `drawing (form object) with “${p.innerWords}”` : info.label, box, alpha: p.alpha, slanted: slantedMatrix(matrix) };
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
      const d = describe(ps, true);
      const firstOp = ops.findIndex((o) => o.s === m.s);
      const lastOp = ops.findIndex((o) => o.e === m.e);
      for (let k = m.first; k <= m.last; k++) {
        claimed.add(k);
        consumed.add(paints[k]!);
      }
      if (!d || firstOp < 0 || lastOp < 0) continue;
      units.push({
        page: pageIndex,
        scope: input.scope,
        target: targetOf(streamIndex, m.s, m.e),
        streamIndex,
        s: m.s,
        e: m.e,
        kind: d.kind,
        signature: styled(d, true),
        label: d.label,
        evidence: m.evidence,
        box: d.box,
        alpha: d.alpha,
        slanted: d.slanted,
        areaFraction: ((d.box.x1 - d.box.x0) * (d.box.y1 - d.box.y0)) / pageArea,
        names: namesIn(firstOp, lastOp),
        stateNeutral: neutral(firstOp, lastOp),
        soft: ps.some((p) => p.soft === true),
        stencil: ps.some((p) => p.stencil === true),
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
        const d = describe(group, false);
        if (!d) continue;
        coveredUntil = f.end;
        for (const g of group) consumed.add(g);
        units.push({
          page: pageIndex,
          scope: input.scope,
          target: targetOf(streamIndex, ops[f.start]!.s, ops[f.end]!.e),
          streamIndex,
          s: ops[f.start]!.s,
          e: ops[f.end]!.e,
          kind: d.kind,
          signature: styled(d, group.some((g) => innerOf.get(g)?.some((u) => u.evidence === 'marked'))),
          label: d.label,
          // a form that is offered whole and holds a block the file itself marks as a watermark is marked too
          evidence: group.some((g) => innerOf.get(g)?.some((u) => u.evidence === 'marked')) ? 'marked' : null,
          box: d.box,
          alpha: d.alpha,
          slanted: d.slanted,
          areaFraction: ((d.box.x1 - d.box.x0) * (d.box.y1 - d.box.y0)) / pageArea,
          names: namesIn(f.start, f.end),
          stateNeutral: true,
          soft: group.some((p) => p.soft === true),
          stencil: group.some((p) => p.stencil === true),
        });
      }
    }
  });
  for (const [paint, inner] of innerOf) if (!consumed.has(paint)) units.push(...inner);
  const painted = allPaints.filter((p) => p.kind !== 'path');
  const markLike =
    painted.length > 0 &&
    painted.every((p) => {
      if (p.kind === 'text') return p.alpha < 0.95 || (p.runs.length > 0 && p.runs.every((r) => slantedMatrix(r.matrix)));
      if (p.kind === 'form') return p.innerMarkLike === true;
      return p.alpha < 0.95 || slantedMatrix(p.ctm);
    });
  const words = allPaints.flatMap((p) => (p.kind === 'text' ? p.runs.map((r) => r.text) : p.kind === 'form' && p.innerWords ? [p.innerWords] : [])).join(' ').replace(/\s+/g, ' ').trim().slice(0, 120);
  const bigPicture = allPaints.some((p) => {
    if ((p.kind !== 'image' && p.kind !== 'inline-image') || p.alpha < 0.95 || p.soft === true) return false;
    const b = unitSquare(p.ctm);
    return ((b.x1 - b.x0) * (b.y1 - b.y0)) / input.pageArea >= 0.5;
  });
  return { units, markLike, words, bigPicture };
}

/** Scans a form drawn from a scope (once per form object; later uses reuse the result). Null when the form cannot be searched. */
function scanForm(doc: PDFDocument, from: ScopeInput, resources: PDFDict | undefined, name: string, formMatrix: Matrix, ctm: Matrix, alpha: number): PageScan | null {
  const ctx = doc.context;
  const raw = dictOf(ctx, resources?.get(N('XObject')))?.get(N(name));
  const form = resolve(ctx, raw);
  if (!(raw instanceof PDFRef) || !(form instanceof PDFRawStream) || from.depth >= 6 || from.stack.includes(raw.tag)) return null;
  if (!form.dict.has(N('Resources'))) return null; // would draw with the page's resources: not searched
  const cached = from.cache.get(raw.tag);
  if (cached) return { markLike: cached.markLike, words: cached.words, bigPicture: cached.bigPicture, units: cached.units.map((u) => ({ ...u, page: from.pageIndex })) };
  let bytes: Uint8Array;
  try {
    bytes = decodePDFRawStream(form).decode();
  } catch {
    return null;
  }
  const streams: ContentStream[] = [{ ref: raw, bytes }];
  let runs: TextRun[] = [];
  try {
    runs = readPageText(ctx, form.dict as unknown as PDFDict, streams).runs;
  } catch {
    runs = [];
  }
  const scanned = scanScope(doc, {
    ...from,
    owner: form.dict as unknown as PDFDict,
    streams,
    runs,
    base: multiply(formMatrix, ctm),
    alpha0: alpha,
    scope: { kind: 'form', ref: raw },
    depth: from.depth + 1,
    stack: [...from.stack, raw.tag],
  });
  from.cache.set(raw.tag, scanned);
  return scanned;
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
  const cache = new Map<string, PageScan>();
  const bigPictures: number[] = [];
  doc.getPages().forEach((page, i) => {
    try {
      const session = new TextEditSession(doc, page.node);
      sessions.set(i, session);
      const { crop } = visibleBox(doc.context, page.node);
      const pageArea = Math.max(1, (crop.x1 - crop.x0) * (crop.y1 - crop.y0));
      const scan = scanScope(doc, { pageIndex: i, owner: page.node, streams: session.streams, runs: session.page.runs, base: IDENTITY, alpha0: 1, scope: { kind: 'page' }, pageArea, depth: 0, stack: [], cache });
      units.push(...scan.units);
      if (scan.bigPicture) bigPictures.push(i + 1);
    } catch {
      notes.push(`Page ${i + 1} could not be read safely and was not searched.`);
    }
  });
  if (bigPictures.length > 0) {
    const where = bigPictures.length === 1 ? `Page ${bigPictures[0]} is` : bigPictures.length <= 6 ? `Pages ${bigPictures.join(', ')} are` : `${bigPictures.length} pages are`;
    notes.push(`${where} mostly one picture (a scan or photo). A mark that is part of that picture's own pixels cannot be removed: doing so would mean guessing the picture beneath it, which Paperwright does not do, and a picture is never altered by watermark removal. Only marks stored apart from it (a separate picture, text or drawing laid over it) are listed.`);
  }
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
    const translucent = opacity < 0.95 || group.some((u) => u.soft);
    const stencil = group.some((u) => u.stencil);
    const large = group.some((u) => u.areaFraction > 0.25);
    const feature = translucent || slanted || large || stencil;
    const repeatedPages = pages.length >= Math.max(2, Math.ceil(0.6 * pageCount));
    const tiled = group.length >= 3 && pages.length <= Math.max(1, pages.length) && group.length / pages.length >= 3;
    let evidence: WatermarkEvidence | null = null;
    let confidence: WatermarkConfidence = 'ambiguous';
    if (marked) ((evidence = 'marked'), (confidence = 'certain'));
    else if (layer) ((evidence = 'layer'), (confidence = 'likely'));
    else if ((repeatedPages || tiled) && feature) ((evidence = 'repeated'), (confidence = 'likely'));
    else if (stencil && (repeatedPages || tiled || slanted || large || translucent)) ((evidence = 'stencil-picture'), (confidence = repeatedPages || tiled ? 'likely' : 'ambiguous'));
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
function shown(ctx: PDFContext, owner: PDFDict, streams: ContentStream[]): { text: Array<{ at: string; key: string }>; objects: Array<{ at: string; key: string }> } {
  const r = (n: number): string => (Math.round(n * 100) / 100).toString();
  const text = readPageText(ctx, owner, streams).runs.map((run) => ({ at: `${run.streamIndex}:${run.s}`, key: `${run.text}|${run.fontResource}|${r(run.fontSize)}|${run.quad.map((p) => `${r(p[0])},${r(p[1])}`).join(';')}` }));
  const objects = readPageObjects(ctx, owner, streams).objects.map((o) => ({ at: `${o.streamIndex}:${o.s}`, key: `${o.kind}|${o.resource}|${o.ctm.map(r).join(',')}|${r(o.box.x0)},${r(o.box.y0)},${r(o.box.x1)},${r(o.box.y1)}` }));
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
  const wantedAll = units.filter((u) => chosen.has(idOf(u.kind, u.signature)));
  const wanted = wantedAll.filter((u) => u.scope.kind === 'page');
  const touchedPages = new Set<number>();
  let removed = 0;
  /** Picture and drawing objects whose last use on an edited page was removed (other pages may still list them without drawing them). */
  const droppedXObjects = new Set<string>();

  const byPage = new Map<number, Unit[]>();
  for (const u of wanted) byPage.set(u.page, [...(byPage.get(u.page) ?? []), u]);
  for (const [pageIndex, list] of byPage) {
    const leaf = doc.getPage(pageIndex).node;
    const session = sessions.get(pageIndex);
    if (!session) throw refuse(`page ${pageIndex + 1} could not be read safely`);
    const before = shown(ctx, leaf, session.streams);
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
    const after = shown(ctx, leaf, pageContentStreams(ctx, leaf));
    const same = (a: string[], b: string[]): boolean => a.length === b.length && a.every((v, i) => v === b[i]);
    if (!same(expectText, after.text.map((t) => t.key)) || !same(expectObjects, after.objects.map((t) => t.key))) {
      if (originalContents) leaf.set(N('Contents'), originalContents);
      throw refuse(`on page ${pageIndex + 1}, taking it out would also change other content, so nothing was changed`);
    }
    // resources only the removed drawings used
    const names = new Set(ranges.flatMap((u) => u.names));
    const rest = withChanges(session, changed);
    const resources = dictOf(ctx, leaf.get(N('Resources')));
    if (resources && !pageHasInheritingForm(ctx, resources)) {
      const own = privatePageResources(ctx, leaf);
      for (const category of ['XObject', 'ExtGState', 'Font', 'Properties', 'Pattern', 'Shading', 'ColorSpace']) {
        const sub = dictOf(ctx, own.get(N(category)));
        if (!sub) continue;
        const gone = [...sub.keys()].filter((k) => names.has(k.decodeText()) && !resourceNameStillUsed(rest, k.decodeText()));
        if (gone.length === 0) continue;
        const copy = privateSubDict(ctx, own, category);
        for (const k of gone) {
          const target = copy.get(k);
          if (category === 'XObject' && target instanceof PDFRef) droppedXObjects.add(target.tag);
          copy.delete(k);
        }
      }
    } else if (originalResources) leaf.set(N('Resources'), originalResources);
    removed += ranges.length;
    touchedPages.add(pageIndex);
  }

  // marks inside form objects: each form is edited once, however many pages draw it
  const byForm = new Map<string, { ref: PDFRef; list: Unit[]; pages: Set<number> }>();
  for (const u of wantedAll) {
    if (u.scope.kind !== 'form') continue;
    const entry = byForm.get(u.scope.ref.tag) ?? { ref: u.scope.ref, list: [], pages: new Set<number>() };
    if (!entry.list.some((v) => v.target === u.target)) entry.list.push(u);
    entry.pages.add(u.page);
    byForm.set(u.scope.ref.tag, entry);
  }
  for (const { ref, list, pages } of byForm.values()) {
    removed += removeFromForm(ctx, ref, list);
    for (const pg of pages) touchedPages.add(pg);
  }

  // the same objects listed (never drawn) in the resources of other pages would keep the removed picture in the file
  if (droppedXObjects.size > 0) {
    doc.getPages().forEach((page, index) => {
      const resources = dictOf(ctx, page.node.get(N('Resources')));
      const xo = dictOf(ctx, resources?.get(N('XObject')));
      if (!resources || !xo || pageHasInheritingForm(ctx, resources)) return;
      const listed = [...xo.keys()].filter((k) => {
        const v = xo.get(k);
        return v instanceof PDFRef && droppedXObjects.has(v.tag);
      });
      if (listed.length === 0) return;
      let streams: ContentStream[];
      try {
        streams = pageContentStreams(ctx, page.node);
      } catch {
        return;
      }
      const gone = listed.filter((k) => !resourceNameStillUsed(streams, k.decodeText()));
      if (gone.length === 0) return;
      const own = privatePageResources(ctx, page.node);
      const copy = privateSubDict(ctx, own, 'XObject');
      for (const k of gone) copy.delete(k);
    });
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

function withChanges(session: TextEditSession, changed: ReadonlyMap<number, Uint8Array>): Array<{ bytes: Uint8Array }> {
  return session.streams.map((s, i) => ({ bytes: changed.get(i) ?? s.bytes }));
}

/** A form without resources of its own draws with the page's, so names on this page cannot be judged unused. */
export function pageHasInheritingForm(ctx: PDFContext, resources: PDFDict): boolean {
  const xo = dictOf(ctx, resources.get(N('XObject')));
  if (!xo) return false;
  for (const [, v] of xo.entries()) {
    const t = resolve(ctx, v);
    if (t instanceof PDFRawStream && nameOf(ctx, t.dict.get(N('Subtype')))?.decodeText() === 'Form' && !t.dict.has(N('Resources'))) return true;
  }
  return false;
}

/** Optional-content groups named "watermark" that no page's property list refers to any more are taken out of the layer list. */
export function dropUnusedLayers(doc: PDFDocument): void {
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

/** Takes the chosen drawings out of one form object's content, checks that nothing else it shows changed, and tidies its resources. */
function removeFromForm(ctx: PDFContext, ref: PDFRef, list: Unit[]): number {
  const form = ctx.lookup(ref);
  if (!(form instanceof PDFRawStream)) throw refuse('a form object could not be read safely');
  const bytes = decodePDFRawStream(form).decode();
  const streams: ContentStream[] = [{ ref, bytes }];
  const before = shown(ctx, form.dict as unknown as PDFDict, streams);
  const ranges = list.filter((u, i) => !list.some((v, j) => j !== i && v.s <= u.s && v.e >= u.e && (v.s < u.s || v.e > u.e || j < i)));
  const inRange = (at: string): boolean => {
    const s = Number(at.split(':')[1]);
    return ranges.some((u) => s >= u.s && s < u.e);
  };
  const next = replaceRanges(bytes, ranges.map((u) => ({ s: u.s, e: u.e, text: '\n' })));
  const entries: Record<string, PDFObject> = {};
  for (const [k, v] of form.dict.entries()) {
    const key = k.decodeText();
    if (key === 'Length' || key === 'Filter' || key === 'DecodeParms' || key === 'DL') continue;
    entries[key] = v;
  }
  const replacement = ctx.flateStream(next, entries as never);
  ctx.assign(ref, replacement);
  const after = shown(ctx, replacement.dict as unknown as PDFDict, [{ ref, bytes: next }]);
  const same = (a: string[], b: string[]): boolean => a.length === b.length && a.every((v, i) => v === b[i]);
  if (!same(before.text.filter((t) => !inRange(t.at)).map((t) => t.key), after.text.map((t) => t.key)) || !same(before.objects.filter((t) => !inRange(t.at)).map((t) => t.key), after.objects.map((t) => t.key))) {
    ctx.assign(ref, form);
    throw refuse('taking it out of a form object would also change other content in that form, so nothing was changed');
  }
  const names = new Set(ranges.flatMap((u) => u.names));
  const resources = dictOf(ctx, replacement.dict.get(N('Resources')));
  if (resources && !pageHasInheritingForm(ctx, resources)) {
    const own = privatePageResources(ctx, replacement.dict as unknown as PDFDict);
    for (const category of ['XObject', 'ExtGState', 'Font', 'Properties', 'Pattern', 'Shading', 'ColorSpace']) {
      const sub = dictOf(ctx, own.get(N(category)));
      if (!sub) continue;
      const gone = [...sub.keys()].filter((k) => names.has(k.decodeText()) && !resourceNameStillUsed([{ bytes: next }], k.decodeText()));
      if (gone.length === 0) continue;
      const copy = privateSubDict(ctx, own, category);
      for (const k of gone) copy.delete(k);
    }
  }
  return ranges.length;
}
