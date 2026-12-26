/**
 * Compression and optimization (MASTER-VISION section 10).
 *
 * What it does, in this order:
 *  1. merges pictures that are byte for byte the same (the same dictionary and the same data), so each is stored once;
 *  2. optionally makes photos and scans smaller: 8-bit pictures (JPEG, Flate or uncompressed) placed at a resolution above what the
 *     preset wants are reduced to it, and photos are stored as JPEG at the preset's quality when that saves a good part of their size.
 *     This is the only step that changes what a picture looks like;
 *  3. recompresses Flate and uncompressed streams when that makes them smaller (decoded data identical).
 * What it never does: touch JPEG 2000, JBIG2 or CCITT pictures (they are kept and counted), turn drawings and screenshots into JPEG,
 * change text, fonts, annotations, forms, metadata or structure, or run without saying exactly
 * what changed. The caller refuses a result that is not smaller.
 */

import { PDFArray, PDFDict, PDFName, PDFRawStream, PDFRef, decodePDFRawStream, type PDFContext, type PDFDocument, type PDFObject } from 'pdf-lib';
import { decodeJpeg } from '../colour/jpeg';
import { encodeJpeg, estimateJpegQuality } from '../image/jpeg-encode';
import { parseContent } from '../content/tokenizer';
import { multiply, type Matrix } from '../content/text-runs';
import { N, arrayOf, dictOf, items, nameOf, numberOf, refKey, resolve } from './pdf-objects';

export type OptimizePreset = 'lossless' | 'standard' | 'small' | 'custom';

export interface OptimizeOptions {
  preset: OptimizePreset;
  /** For `custom`: the resolution (dots per inch) pictures above 1.5 times this are reduced to. */
  imageDpi?: number;
  /** For `custom`: the JPEG quality (1 to 100) photos are stored at. */
  quality?: number;
}

export interface OptimizeReport {
  merged: number;
  recompressed: number;
  downsampled: number;
  /** Pictures stored as JPEG anew (also counted in `downsampled` when they were reduced too). */
  jpeg: number;
  /** Pictures kept exactly as they are, by reason. */
  kept: Record<string, number>;
  /** The resolution pictures were reduced to, or null when none were. */
  targetDpi: number | null;
}

/** Resolution a preset reduces to; pictures are touched only above 1.5 times it (as Acrobat does), and never enlarged. */
export function presetDpi(options: OptimizeOptions): number | null {
  if (options.preset === 'lossless') return null;
  if (options.preset === 'standard') return 150;
  if (options.preset === 'small') return 96;
  const dpi = options.imageDpi;
  return dpi !== undefined && Number.isFinite(dpi) && dpi >= 36 && dpi <= 1200 ? Math.round(dpi) : null;
}

/** The JPEG quality a preset stores photos at. */
export function presetQuality(options: OptimizeOptions): number | null {
  if (options.preset === 'lossless') return null;
  if (options.preset === 'standard') return 80;
  if (options.preset === 'small') return 60;
  const q = options.quality ?? 80;
  return Number.isFinite(q) && q >= 1 && q <= 100 ? Math.round(q) : null;
}

async function deflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function hashBytes(bytes: Uint8Array): string {
  let h = 0x811c9dc5;
  let g = 0x01000193;
  for (let i = 0; i < bytes.length; i++) {
    h = Math.imul(h ^ bytes[i]!, 0x01000193) >>> 0;
    g = (Math.imul(g ^ bytes[i]!, 0x85ebca6b) + i) >>> 0;
  }
  return `${h.toString(16)}.${g.toString(16)}.${bytes.length}`;
}

const isStream = (o: PDFObject | undefined): o is PDFRawStream => o instanceof PDFRawStream;
const subtypeOf = (ctx: PDFContext, s: PDFRawStream): string | undefined => nameOf(ctx, s.dict.get(N('Subtype')))?.decodeText();

/** The dictionary of a stream written out without its length, for comparing two streams. */
function dictKey(s: PDFRawStream): string {
  const parts: string[] = [];
  for (const [k, v] of s.dict.entries()) if (k.decodeText() !== 'Length') parts.push(`${k.decodeText()}=${v.toString()}`);
  return parts.sort().join(';');
}

function rewriteRefs(ctx: PDFContext, map: Map<string, PDFRef>): void {
  const visit = (o: PDFObject | undefined, depth: number): void => {
    if (!o || depth > 64) return;
    if (o instanceof PDFDict) {
      for (const [k, v] of o.entries()) {
        if (v instanceof PDFRef) {
          const to = map.get(refKey(v));
          if (to) o.set(k, to);
        } else visit(v, depth + 1);
      }
    } else if (o instanceof PDFArray) {
      for (let i = 0; i < o.size(); i++) {
        const v = o.get(i);
        if (v instanceof PDFRef) {
          const to = map.get(refKey(v));
          if (to) o.set(i, to);
        } else visit(v, depth + 1);
      }
    } else if (o instanceof PDFRawStream) visit(o.dict, depth + 1);
  };
  for (const [, obj] of ctx.enumerateIndirectObjects()) visit(obj, 0);
  visit(ctx.trailerInfo.Root, 0);
}

/** Step 1. Pictures that are exactly the same become one. */
function mergeDuplicatePictures(ctx: PDFContext): number {
  let merged = 0;
  for (let pass = 0; pass < 4; pass++) {
    const buckets = new Map<string, Array<{ ref: PDFRef; stream: PDFRawStream }>>();
    for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
      if (!isStream(obj) || subtypeOf(ctx, obj) !== 'Image') continue;
      const key = `${dictKey(obj)}|${hashBytes(obj.contents)}`;
      buckets.set(key, [...(buckets.get(key) ?? []), { ref, stream: obj }]);
    }
    const map = new Map<string, PDFRef>();
    for (const group of buckets.values()) {
      if (group.length < 2) continue;
      const keep = group[0]!;
      for (const other of group.slice(1)) {
        if (other.stream.contents.length === keep.stream.contents.length && other.stream.contents.every((b, i) => b === keep.stream.contents[i])) map.set(refKey(other.ref), keep.ref);
      }
    }
    if (map.size === 0) break;
    rewriteRefs(ctx, map);
    merged += map.size;
    // the copies are now unreachable and the caller prunes them; take them out here so the next pass sees the merged dictionaries
    for (const key of map.keys()) {
      const [num, gen] = key.split(' ').map(Number);
      ctx.delete(PDFRef.of(num!, gen ?? 0));
    }
  }
  return merged;
}

// ---------------------------------------------------------------------------------------------------------------------
// Resolution of pictures as they are placed on pages
// ---------------------------------------------------------------------------------------------------------------------

interface Demand {
  /** Highest resolution any use of the picture needs, in dpi. */
  dpi: number;
}

/** Where every picture is drawn and at what size; also which XObject dictionaries were looked into. */
function placedPictures(doc: PDFDocument): { demand: Map<string, Demand>; looked: Set<PDFDict> } {
  const ctx = doc.context;
  const demand = new Map<string, Demand>();
  const looked = new Set<PDFDict>();
  const seenForms = new Set<string>();

  const scan = (bytes: Uint8Array, resources: PDFDict | undefined, base: Matrix, depth: number): void => {
    if (depth > 8) return;
    let ops;
    try {
      ops = parseContent(bytes);
    } catch {
      return;
    }
    const xo = dictOf(ctx, resources?.get(N('XObject')));
    if (xo) looked.add(xo);
    let ctm = base;
    const stack: Matrix[] = [];
    for (const op of ops) {
      if (op.op === 'q') stack.push(ctm);
      else if (op.op === 'Q') ctm = stack.pop() ?? ctm;
      else if (op.op === 'cm' && op.args.length === 6) ctm = multiply(op.args.map((a) => (a.t === 'num' ? a.v : 0)) as Matrix, ctm);
      else if (op.op === 'Do' && op.args[0]?.t === 'name' && xo) {
        const raw = xo.get(N(op.args[0].v));
        const target = resolve(ctx, raw);
        if (!isStream(target)) continue;
        const sub = subtypeOf(ctx, target);
        if (sub === 'Image' && raw instanceof PDFRef) {
          const w = numberOf(ctx, target.dict.get(N('Width'))) ?? 0;
          const h = numberOf(ctx, target.dict.get(N('Height'))) ?? 0;
          const wPt = Math.hypot(ctm[0], ctm[1]);
          const hPt = Math.hypot(ctm[2], ctm[3]);
          if (w > 0 && h > 0 && wPt > 0.01 && hPt > 0.01) {
            const dpi = Math.max(w / (wPt / 72), h / (hPt / 72));
            const key = refKey(raw);
            demand.set(key, { dpi: Math.max(demand.get(key)?.dpi ?? 0, dpi) });
          } else demand.set(refKey(raw), { dpi: Infinity });
        } else if (sub === 'Form' && raw instanceof PDFRef) {
          // a picture can be drawn inside a form drawn more than once: every use is looked at
          const key = `${refKey(raw)}@${ctm.map((v) => v.toFixed(3)).join(',')}`;
          if (seenForms.has(key)) continue;
          seenForms.add(key);
          let data: Uint8Array;
          try {
            data = decodePDFRawStream(target).decode();
          } catch {
            continue;
          }
          const m = items(arrayOf(ctx, target.dict.get(N('Matrix')))).map((v) => numberOf(ctx, v) ?? 0);
          const matrix: Matrix = m.length === 6 ? (m as Matrix) : [1, 0, 0, 1, 0, 0];
          scan(data, dictOf(ctx, target.dict.get(N('Resources'))) ?? resources, multiply(matrix, ctm), depth + 1);
        }
      }
    }
  };

  for (const page of doc.getPages()) {
    const contents = resolve(ctx, page.node.get(N('Contents')));
    const parts: Uint8Array[] = [];
    const add = (o: PDFObject | undefined): void => {
      const s = resolve(ctx, o);
      if (isStream(s)) {
        try {
          parts.push(decodePDFRawStream(s).decode());
        } catch {
          /* unreadable: the pictures it draws stay untouched */
        }
      }
    };
    if (contents instanceof PDFArray) for (const c of items(contents)) add(c);
    else add(contents);
    const total = parts.reduce((n, p) => n + p.length + 1, 0);
    const joined = new Uint8Array(total);
    let at = 0;
    for (const p of parts) {
      joined.set(p, at);
      at += p.length + 1;
      joined[at - 1] = 10;
    }
    scan(joined, dictOf(ctx, page.node.get(N('Resources'))), [1, 0, 0, 1, 0, 0], 0);
  }
  return { demand, looked };
}

/** Every picture listed in an XObject dictionary no scan looked into (annotation appearances, patterns, ...): its use is unknown. */
function unknownlyListed(ctx: PDFContext, looked: Set<PDFDict>): Set<string> {
  const out = new Set<string>();
  const check = (xo: PDFDict | undefined): void => {
    if (!xo || looked.has(xo)) return;
    for (const [, v] of xo.entries()) if (v instanceof PDFRef) out.add(refKey(v));
  };
  const fromResources = (o: PDFObject | undefined): void => {
    const d = o instanceof PDFRawStream ? o.dict : o instanceof PDFDict ? o : undefined;
    if (!d) return;
    check(dictOf(ctx, d.get(N('XObject'))));
    check(dictOf(ctx, dictOf(ctx, d.get(N('Resources')))?.get(N('XObject'))));
  };
  for (const [, obj] of ctx.enumerateIndirectObjects()) fromResources(obj);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Downsampling
// ---------------------------------------------------------------------------------------------------------------------

/** Components per pixel, for colour spaces whose numbers can be averaged and stored as JPEG as they are. */
function colourComponents(ctx: PDFContext, dict: PDFDict): 1 | 3 | 4 | null {
  const cs = resolve(ctx, dict.get(N('ColorSpace')));
  const family = cs instanceof PDFName ? cs.decodeText() : cs instanceof PDFArray ? nameOf(ctx, cs.get(0))?.decodeText() : undefined;
  if (family === 'DeviceGray' || family === 'CalGray') return 1;
  if (family === 'DeviceRGB' || family === 'CalRGB') return 3;
  if (family === 'DeviceCMYK') return 4;
  if (family !== 'ICCBased' || !(cs instanceof PDFArray)) return null;
  const profile = resolve(ctx, cs.get(1));
  const n = isStream(profile) ? numberOf(ctx, profile.dict.get(N('N'))) : undefined;
  return n === 1 || n === 3 || n === 4 ? n : null;
}

const isJpeg = (ctx: PDFContext, s: PDFRawStream): boolean => {
  const f = resolve(ctx, s.dict.get(N('Filter')));
  return nameOf(ctx, f instanceof PDFArray ? f.get(0) : f)?.decodeText() === 'DCTDecode';
};

/** Why a picture cannot be made smaller here, or null when it can. */
function whyNot(ctx: PDFContext, s: PDFRawStream): string | null {
  const d = s.dict;
  const filter = resolve(ctx, d.get(N('Filter')));
  const names = filter instanceof PDFName ? [filter.decodeText()] : filter instanceof PDFArray ? items(filter).map((f) => nameOf(ctx, f)?.decodeText() ?? '?') : [];
  if (names.length > 1) return 'pictures with several filters';
  if (names[0] === 'JPXDecode') return 'JPEG 2000 pictures';
  if (names[0] === 'CCITTFaxDecode' || names[0] === 'JBIG2Decode') return 'black-and-white scan pictures';
  const jpeg = names[0] === 'DCTDecode';
  if (names.length === 1 && names[0] !== 'FlateDecode' && !jpeg) return 'pictures with an unusual filter';
  const parms = resolve(ctx, d.get(N('DecodeParms')));
  const parmDict = parms instanceof PDFArray ? dictOf(ctx, parms.get(0)) : dictOf(ctx, parms);
  if (jpeg && parmDict?.has(N('ColorTransform'))) return 'JPEG pictures with their own colour instructions';
  if (parmDict && (numberOf(ctx, parmDict.get(N('Predictor'))) ?? 1) > 1) return 'pictures stored with a predictor';
  if (d.get(N('ImageMask')) !== undefined && String(resolve(ctx, d.get(N('ImageMask')))) === 'true') return 'stencil masks';
  if (d.has(N('Mask'))) return 'pictures with a colour-key or stencil mask';
  // a JPEG keeps its samples in the range they had, so what /Decode says stays true
  if (d.has(N('Decode')) && !jpeg) return 'pictures with an inverted or remapped range';
  if ((numberOf(ctx, d.get(N('BitsPerComponent'))) ?? 8) !== 8) return 'pictures that are not 8 bits per colour';
  if (colourComponents(ctx, d) === null) return 'pictures in a special colour space (indexed, spot colours, Lab)';
  return null;
}

/** Area-average reduction of 8-bit interleaved samples. */
function reduce(src: Uint8Array, w: number, h: number, comps: number, nw: number, nh: number): Uint8Array {
  const out = new Uint8Array(nw * nh * comps);
  for (let y = 0; y < nh; y++) {
    const y0 = Math.floor((y * h) / nh);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * h) / nh));
    for (let x = 0; x < nw; x++) {
      const x0 = Math.floor((x * w) / nw);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * w) / nw));
      const count = (y1 - y0) * (x1 - x0);
      for (let c = 0; c < comps; c++) {
        let sum = 0;
        for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) sum += src[(yy * w + xx) * comps + c]!;
        out[(y * nw + x) * comps + c] = Math.round(sum / count);
      }
    }
  }
  return out;
}

/** Photos and scans have very many colours; drawings and screenshots few, and JPEG would blur their edges for little gain. */
function looksLikePhoto(samples: Uint8Array, comps: number): boolean {
  const pixels = samples.length / comps;
  const step = Math.max(1, Math.floor(pixels / 20000));
  const seen = new Set<number>();
  let looked = 0;
  for (let i = 0; i < pixels; i += step, looked++) {
    let v = 0;
    for (let c = 0; c < comps; c++) v = v * 256 + samples[i * comps + c]!;
    seen.add(v);
  }
  return comps === 1 ? seen.size > 100 : seen.size > Math.min(1000, looked / 4);
}

/** Only a saving worth the loss: stored anew at the same size in pixels, a photo must become at least this much smaller. */
const WORTH = 0.8;

type Shrunk = { stream: PDFRawStream; reduced: boolean; jpeg: boolean };

/**
 * A smaller copy of a picture, or why there is none. `factor` below 1 reduces its pixels; `quality` allows storing photos as JPEG
 * (null: never, as for soft masks).
 */
async function shrink(ctx: PDFContext, s: PDFRawStream, factor: number, quality: number | null): Promise<Shrunk | string> {
  const unreadable = 'pictures that could not be read';
  const w = numberOf(ctx, s.dict.get(N('Width'))) ?? 0;
  const h = numberOf(ctx, s.dict.get(N('Height'))) ?? 0;
  const comps = colourComponents(ctx, s.dict);
  if (!comps || w < 2 || h < 2) return unreadable;
  const wasJpeg = isJpeg(ctx, s);
  const nw = Math.min(w, Math.max(1, Math.round(w * factor)));
  const nh = Math.min(h, Math.max(1, Math.round(h * factor)));
  const reduced = nw < w || nh < h;
  const small = 'JPEG pictures that are already this small';
  if (wasJpeg && quality === null) return 'soft masks stored as JPEG';
  // storing a photo again at a quality it does not exceed only makes it worse
  if (wasJpeg && !reduced && (estimateJpegQuality(s.contents) ?? 100) <= quality! + 5) return small;
  let raw: Uint8Array;
  let adobe = -1;
  if (wasJpeg) {
    const decoded = decodeJpeg(s.contents);
    if (!decoded || decoded.width !== w || decoded.height !== h || decoded.components !== comps) return 'JPEG pictures of a kind that cannot be read here';
    if (comps === 4 && decoded.adobe === 2) return 'JPEG pictures of a kind that cannot be read here';
    raw = decoded.data;
    adobe = decoded.adobe;
  } else {
    try {
      raw = decodePDFRawStream(s).decode();
    } catch {
      return unreadable;
    }
    if (raw.length !== w * h * comps) return unreadable;
  }
  const next = reduced ? reduce(raw, w, h, comps, nw, nh) : raw;
  // when nothing is reduced, plain streams are recompressed without loss later on
  let best: { data: Uint8Array; filter: string } | null = reduced && !wasJpeg ? { data: await deflate(next), filter: 'FlateDecode' } : null;
  if (quality !== null && (wasJpeg || looksLikePhoto(raw, comps))) {
    const data = encodeJpeg(next, nw, nh, comps, quality, adobe >= 0);
    const against = best?.data.length ?? s.contents.length;
    if (data.length < against * (wasJpeg && reduced ? 1 : WORTH)) best = { data, filter: 'DCTDecode' };
  }
  if (!best || best.data.length >= s.contents.length) return wasJpeg ? small : '';
  const entries: Record<string, PDFObject> = {};
  for (const [k, v] of s.dict.entries()) {
    const key = k.decodeText();
    if (!['Length', 'Filter', 'DecodeParms', 'DL', 'Width', 'Height'].includes(key)) entries[key] = v;
  }
  const dict = ctx.obj({ ...entries, Width: nw, Height: nh, Filter: best.filter, Length: best.data.length }) as PDFDict;
  return { stream: PDFRawStream.of(dict, best.data), reduced, jpeg: best.filter === 'DCTDecode' };
}

// ---------------------------------------------------------------------------------------------------------------------
// Recompression
// ---------------------------------------------------------------------------------------------------------------------

async function recompress(ctx: PDFContext): Promise<number> {
  let count = 0;
  for (const [ref, obj] of [...ctx.enumerateIndirectObjects()]) {
    if (!isStream(obj)) continue;
    const type = nameOf(ctx, obj.dict.get(N('Type')))?.decodeText();
    if (type === 'XRef' || type === 'ObjStm' || type === 'Metadata') continue;
    if (subtypeOf(ctx, obj) === 'XML') continue;
    const filter = resolve(ctx, obj.dict.get(N('Filter')));
    const names = filter === undefined ? [] : filter instanceof PDFName ? [filter.decodeText()] : filter instanceof PDFArray ? items(filter).map((f) => nameOf(ctx, f)?.decodeText() ?? '?') : ['?'];
    if (names.length > 1 || (names.length === 1 && names[0] !== 'FlateDecode')) continue;
    if (obj.dict.has(N('DecodeParms')) || obj.dict.has(N('DL'))) continue;
    let plain: Uint8Array;
    try {
      plain = names.length === 0 ? obj.contents : decodePDFRawStream(obj).decode();
    } catch {
      continue;
    }
    if (plain.length < 64) continue;
    const packed = await deflate(plain);
    if (packed.length >= obj.contents.length) continue;
    const entries: Record<string, PDFObject> = {};
    for (const [k, v] of obj.dict.entries()) {
      const key = k.decodeText();
      if (!['Length', 'Filter'].includes(key)) entries[key] = v;
    }
    ctx.assign(ref, PDFRawStream.of(ctx.obj({ ...entries, Filter: 'FlateDecode', Length: packed.length }) as PDFDict, packed));
    count++;
  }
  return count;
}

/** A soft mask that says its picture was blended against a colour beforehand must keep the picture's size. */
const isPreblended = (ctx: PDFContext, image: PDFDict): boolean => {
  const mask = resolve(ctx, image.get(N('SMask')));
  return isStream(mask) && mask.dict.has(N('Matte'));
};

export async function optimizeDocument(doc: PDFDocument, options: OptimizeOptions): Promise<OptimizeReport> {
  const ctx = doc.context;
  const report: OptimizeReport = { merged: 0, recompressed: 0, downsampled: 0, jpeg: 0, kept: {}, targetDpi: presetDpi(options) };
  const keep = (why: string): void => {
    report.kept[why] = (report.kept[why] ?? 0) + 1;
  };
  report.merged = mergeDuplicatePictures(ctx);

  const quality = presetQuality(options);
  if (report.targetDpi !== null && quality !== null) {
    const target = report.targetDpi;
    const { demand, looked } = placedPictures(doc);
    const unknown = unknownlyListed(ctx, looked);
    const masks = new Set<string>();
    for (const [, obj] of ctx.enumerateIndirectObjects()) {
      const sm = isStream(obj) ? obj.dict.get(N('SMask')) : undefined;
      if (sm instanceof PDFRef) masks.add(refKey(sm));
    }
    const maskFactors = new Map<string, { ref: PDFRef; factor: number }>(); // a soft mask is reduced together with its picture
    for (const [ref, obj] of [...ctx.enumerateIndirectObjects()]) {
      if (!isStream(obj) || subtypeOf(ctx, obj) !== 'Image') continue;
      const key = refKey(ref);
      const d = demand.get(key);
      if (masks.has(key) && !d) continue; // looked at with its owner
      const why = whyNot(ctx, obj);
      if (why) {
        keep(why);
        continue;
      }
      // how large it is drawn must be known to reduce it; storing it anew at its own size is always possible
      const known = d !== undefined && Number.isFinite(d.dpi) && !unknown.has(key);
      const factor = known && d.dpi > target * 1.5 && !isPreblended(ctx, obj.dict) ? target / d.dpi : 1;
      const result = await shrink(ctx, obj, factor, quality);
      if (typeof result === 'string') {
        if (result) keep(result);
        else if (unknown.has(key)) keep('pictures that are also listed where their use cannot be followed');
        continue;
      }
      ctx.assign(ref, result.stream);
      if (result.jpeg) report.jpeg++;
      if (!result.reduced) continue;
      report.downsampled++;
      const sm = obj.dict.get(N('SMask'));
      if (sm instanceof PDFRef) maskFactors.set(refKey(sm), { ref: sm, factor: Math.max(maskFactors.get(refKey(sm))?.factor ?? 0, factor) });
    }
    for (const [key, { ref, factor }] of maskFactors) {
      const s = ctx.lookup(ref);
      if (!isStream(s) || whyNot(ctx, s) || unknown.has(key) || demand.has(key)) continue;
      const result = await shrink(ctx, s, factor, null);
      if (typeof result === 'string') continue;
      ctx.assign(ref, result.stream);
      report.downsampled++;
    }
  }
  report.recompressed = await recompress(ctx);
  return report;
}
