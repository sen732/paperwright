/**
 * Compression and optimization (MASTER-VISION section 10).
 *
 * What it does, in this order:
 *  1. merges pictures that are byte for byte the same (the same dictionary and the same data), so each is stored once;
 *  2. optionally downsamples pictures whose raw samples it can read (Flate or uncompressed, 8 bits, DeviceGray/RGB/CMYK) when they are
 *     placed at a resolution above what the preset wants. This is the only step that changes what a picture looks like;
 *  3. recompresses Flate and uncompressed streams when that makes them smaller (decoded data identical).
 * What it never does: touch JPEG (DCT), JPEG 2000, JBIG2 or CCITT pictures (re-encoding them needs an image encoder this build does
 * not have; they are kept and counted), change text, fonts, annotations, forms, metadata or structure, or run without saying exactly
 * what changed. The caller refuses a result that is not smaller.
 */

import { PDFArray, PDFDict, PDFName, PDFNumber, PDFRawStream, PDFRef, decodePDFRawStream, type PDFContext, type PDFDocument, type PDFObject } from 'pdf-lib';
import { parseContent } from '../content/tokenizer';
import { multiply, type Matrix } from '../content/text-runs';
import { N, arrayOf, dictOf, items, nameOf, numberOf, refKey, resolve } from './pdf-objects';

export type OptimizePreset = 'lossless' | 'standard' | 'small' | 'custom';

export interface OptimizeOptions {
  preset: OptimizePreset;
  /** For `custom`: the resolution (dots per inch) pictures above 1.5 times this are reduced to. */
  imageDpi?: number;
}

export interface OptimizeReport {
  merged: number;
  recompressed: number;
  downsampled: number;
  /** Pictures kept exactly as they are, by reason (for example JPEG pictures, which cannot be recompressed here). */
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

function colourComponents(ctx: PDFContext, dict: PDFDict): number | null {
  const cs = resolve(ctx, dict.get(N('ColorSpace')));
  const name = cs instanceof PDFName ? cs.decodeText() : undefined;
  return name === 'DeviceGray' ? 1 : name === 'DeviceRGB' ? 3 : name === 'DeviceCMYK' ? 4 : null;
}

/** Why a picture cannot be downsampled here, or null when it can. */
function whyNot(ctx: PDFContext, s: PDFRawStream): string | null {
  const d = s.dict;
  const filter = resolve(ctx, d.get(N('Filter')));
  const names = filter instanceof PDFName ? [filter.decodeText()] : filter instanceof PDFArray ? items(filter).map((f) => nameOf(ctx, f)?.decodeText() ?? '?') : [];
  if (names.length > 1) return 'pictures with several filters';
  if (names[0] === 'DCTDecode') return 'JPEG pictures (recompressing needs an image encoder this build does not have)';
  if (names[0] === 'JPXDecode') return 'JPEG 2000 pictures';
  if (names[0] === 'CCITTFaxDecode' || names[0] === 'JBIG2Decode') return 'black-and-white scan pictures';
  if (names.length === 1 && names[0] !== 'FlateDecode') return 'pictures with an unusual filter';
  const parms = resolve(ctx, d.get(N('DecodeParms')));
  const parmDict = parms instanceof PDFArray ? dictOf(ctx, parms.get(0)) : dictOf(ctx, parms);
  if (parmDict && (numberOf(ctx, parmDict.get(N('Predictor'))) ?? 1) > 1) return 'pictures stored with a predictor';
  if (d.get(N('ImageMask')) !== undefined && String(resolve(ctx, d.get(N('ImageMask')))) === 'true') return 'stencil masks';
  if (d.has(N('Mask'))) return 'pictures with a colour-key or stencil mask';
  if (d.has(N('Decode'))) return 'pictures with an inverted or remapped range';
  if ((numberOf(ctx, d.get(N('BitsPerComponent'))) ?? 8) !== 8) return 'pictures that are not 8 bits per colour';
  if (colourComponents(ctx, d) === null) return 'pictures in a colour space other than DeviceGray, DeviceRGB or DeviceCMYK';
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

async function downsample(ctx: PDFContext, ref: PDFRef, s: PDFRawStream, factor: number): Promise<boolean> {
  const w = numberOf(ctx, s.dict.get(N('Width'))) ?? 0;
  const h = numberOf(ctx, s.dict.get(N('Height'))) ?? 0;
  const comps = colourComponents(ctx, s.dict);
  if (!comps || w < 2 || h < 2) return false;
  let raw: Uint8Array;
  try {
    raw = decodePDFRawStream(s).decode();
  } catch {
    return false;
  }
  if (raw.length !== w * h * comps) return false;
  const nw = Math.max(1, Math.round(w * factor));
  const nh = Math.max(1, Math.round(h * factor));
  if (nw >= w && nh >= h) return false;
  const small = reduce(raw, w, h, comps, nw, nh);
  const packed = await deflate(small);
  if (packed.length >= s.contents.length) return false;
  const entries: Record<string, PDFObject> = {};
  for (const [k, v] of s.dict.entries()) {
    const key = k.decodeText();
    if (!['Length', 'Filter', 'DecodeParms', 'DL', 'Width', 'Height'].includes(key)) entries[key] = v;
  }
  const next = PDFRawStream.of(ctx.obj({ ...entries, Width: nw, Height: nh, Filter: 'FlateDecode', Length: packed.length }) as PDFDict, packed);
  ctx.assign(ref, next);
  return true;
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

export async function optimizeDocument(doc: PDFDocument, options: OptimizeOptions): Promise<OptimizeReport> {
  const ctx = doc.context;
  const report: OptimizeReport = { merged: 0, recompressed: 0, downsampled: 0, kept: {}, targetDpi: presetDpi(options) };
  const keep = (why: string): void => {
    report.kept[why] = (report.kept[why] ?? 0) + 1;
  };
  report.merged = mergeDuplicatePictures(ctx);

  if (report.targetDpi !== null) {
    const target = report.targetDpi;
    const { demand, looked } = placedPictures(doc);
    const unknown = unknownlyListed(ctx, looked);
    const smasks = new Map<string, number>(); // soft-mask picture -> factor of the picture that owns it
    const plan: Array<{ ref: PDFRef; stream: PDFRawStream; factor: number }> = [];
    for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
      if (!isStream(obj) || subtypeOf(ctx, obj) !== 'Image') continue;
      const key = refKey(ref);
      const d = demand.get(key);
      const why = whyNot(ctx, obj);
      if (why) {
        keep(why);
        continue;
      }
      if (!d) continue; // never drawn directly: either a soft mask (handled with its owner) or unused
      if (unknown.has(key)) {
        keep('pictures that are also listed where their use cannot be followed');
        continue;
      }
      if (!Number.isFinite(d.dpi) || d.dpi <= target * 1.5) continue;
      const factor = target / d.dpi;
      plan.push({ ref, stream: obj, factor });
      const sm = obj.dict.get(N('SMask'));
      if (sm instanceof PDFRef) smasks.set(refKey(sm), Math.min(smasks.get(refKey(sm)) ?? 1, factor));
    }
    for (const p of plan) if (await downsample(ctx, p.ref, p.stream, p.factor)) report.downsampled++;
    for (const [key, factor] of smasks) {
      const [num, gen] = key.split(' ').map(Number);
      const ref = PDFRef.of(num!, gen ?? 0);
      const s = ctx.lookup(ref);
      if (isStream(s) && !whyNot(ctx, s) && !unknown.has(key) && !demand.has(key) && (await downsample(ctx, ref, s, factor))) report.downsampled++;
    }
  }
  report.recompressed = await recompress(ctx);
  void PDFNumber;
  return report;
}
