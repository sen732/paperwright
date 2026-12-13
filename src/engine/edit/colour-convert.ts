/**
 * RGB to CMYK conversion of a document's content, through an ICC output profile (MASTER-VISION section 13).
 *
 * What is converted: DeviceRGB and ICC-based RGB colours set with rg / RG / cs+sc / CS+SC (and the same inside form XObjects, tiling
 * patterns, Type 3 glyph procedures and annotation appearances); 8-bit RGB images and Indexed-RGB palettes that are stored without
 * a lossy filter (the soft mask, if any, is kept as it is); the blending colour space of transparency groups.
 * What is never changed: the geometry, text (and so searchability), fonts, transparency settings, structure and every other object:
 * only colour operators, image samples and the named colour spaces are rewritten.
 * Also converted: CalRGB colours (as a generated matrix/TRC profile), unfiltered inline RGB pictures, axial and radial shadings (the
 * colour ramp is sampled and stored as a sampled function), annotation /C /IC /MK colours and default appearance strings.
 * What is reported and left RGB: JPEG 2000 images, other shadings, uncoloured patterns, compressed inline images, soft-mask
 * groups and anything the converter could not read. `complete` is true only when none of that is left.
 */

import { PDFArray, PDFDict, PDFHexString, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFStream, PDFString, decodePDFRawStream, type PDFContext, type PDFDocument, type PDFObject } from 'pdf-lib';
import { PaperwrightError } from '../../shared/errors';
import { parseContent, replaceRanges, type Op, type Token } from '../content/tokenizer';
import { pageContentStreams } from '../content/text-runs';
import { calRgbProfile } from '../colour/calrgb';
import { decodeJpeg } from '../colour/jpeg';
import { decodeJpx } from '../colour/jpx';
import { pngPredict } from '../colour/png-predictor';
import { compileFunction } from '../colour/pdf-function';
import { ColourProfileError, rgbToCmyk, type Intent, type RgbToCmyk } from '../colour/icc';
import { writeContentStreams } from './content-write';
import { N, arrayOf, currentPages, dictOf, items, nameOf, numberOf, resolve } from './pdf-objects';
import { parseIcc } from './preflight';

export interface ColourConvertOptions {
  /** The CMYK output profile (ICC bytes). */
  profile: Uint8Array;
  intent: Intent;
  blackPointCompensation: boolean;
  /** Exact RGB black becomes K only and exact white no ink. */
  preserveBlackAndWhite: boolean;
  /** Describe what would happen and change nothing. */
  dryRun?: boolean;
  /** Decoded samples of JPEG 2000 pictures by object number (see `decodeJpxPictures`). */
  jpx?: ReadonlyMap<number, Uint8Array>;
}

export interface ColourAction {
  type: 'rgb-to-cmyk';
  profile: Uint8Array;
  intent: Intent;
  blackPointCompensation: boolean;
  preserveBlackAndWhite: boolean;
  /** Also record the profile as the document's output intent (not PDF/X identification). */
  setOutputIntent: boolean;
  identifier?: string;
}

export interface RemainingRgb {
  kind: string;
  count: number;
  detail: string;
}

export interface ColourConvertReport {
  vectorColours: number;
  images: number;
  imagePixels: number;
  palettes: number;
  forms: number;
  patterns: number;
  jpegs: number;
  jpegPixels: number;
  shadings: number;
  groups: number;
  remaining: RemainingRgb[];
  complete: boolean;
  messages: string[];
}

const refuse = (why: string): PaperwrightError => new PaperwrightError('edit-refused-unsupported', why);
const MAX_DEPTH = 14;
const MAX_PIXELS = 120_000_000;
const SAFE_FILTERS = new Set(['FlateDecode', 'Fl', 'LZWDecode', 'LZW', 'ASCII85Decode', 'A85', 'ASCIIHexDecode', 'AHx', 'RunLengthDecode', 'RL']);

type Cs = { kind: 'other' } | { kind: 'rgb'; key: string; inherited: boolean; pattern?: PDFArray };
interface GState {
  fill: Cs;
  stroke: Cs;
}
const OTHER: Cs = { kind: 'other' };

const fmt = (v: number): string => {
  const r = Math.round(Math.min(Math.max(v, 0), 1) * 1e4) / 1e4;
  return String(r);
};
const numArgs = (op: Op, n: number): number[] | null => {
  if (op.args.length !== n) return null;
  const out: number[] = [];
  for (const a of op.args) {
    if (a.t !== 'num' || !Number.isFinite(a.v)) return null;
    out.push(a.v);
  }
  return out;
};
const clamp = (v: number): number => Math.min(Math.max(v, 0), 1);

class Converter {
  readonly report: ColourConvertReport = { vectorColours: 0, images: 0, imagePixels: 0, palettes: 0, forms: 0, patterns: 0, jpegs: 0, jpegPixels: 0, shadings: 0, groups: 0, remaining: [], complete: false, messages: [] };
  private readonly sources = new Map<string, RgbToCmyk | null>();
  private readonly doneImages = new Set<string>();
  private readonly doneForms = new Map<string, { inherit: string; dependsOnInherit: boolean }>();
  private readonly dryRun: boolean;
  private readonly jpx: ReadonlyMap<number, Uint8Array> | undefined;

  constructor(
    private readonly doc: PDFDocument,
    private readonly o: ColourConvertOptions,
  ) {
    this.dryRun = o.dryRun === true;
    this.jpx = o.jpx;
  }
  private get ctx(): PDFContext {
    return this.doc.context;
  }

  note(kind: string, detail: string, count = 1): void {
    const hit = this.report.remaining.find((r) => r.kind === kind && r.detail === detail);
    if (hit) hit.count += count;
    else this.report.remaining.push({ kind, count, detail });
  }

  /** The converter for one RGB source ('device' = DeviceRGB / the generated sRGB, or the key of an ICC profile stream). */
  private source(key: string, profile: Uint8Array | null): RgbToCmyk | null {
    if (this.sources.has(key)) return this.sources.get(key) ?? null;
    let conv: RgbToCmyk | null = null;
    try {
      conv = rgbToCmyk({ destination: this.o.profile, source: profile, intent: this.o.intent, blackPointCompensation: this.o.blackPointCompensation, preserveBlackAndWhite: this.o.preserveBlackAndWhite });
    } catch (e) {
      if (!(e instanceof ColourProfileError)) throw e;
      this.note('icc-source', `an RGB profile that cannot be used as a source (${e.message})`);
    }
    this.sources.set(key, conv);
    return conv;
  }

  private iccStream(ref: PDFObject | undefined): { key: string; bytes: Uint8Array; n: number } | null {
    const s = resolve(this.ctx, ref);
    if (!(s instanceof PDFRawStream)) return null;
    const n = numberOf(this.ctx, s.dict.get(N('N'))) ?? 0;
    let bytes: Uint8Array;
    try {
      bytes = decodePDFRawStream(s).decode();
    } catch {
      return null;
    }
    return { key: ref instanceof PDFRef ? `icc ${ref.objectNumber}` : 'icc-direct', bytes, n };
  }

  /** What a colour space (as the cs operator or an image names it) is, for this purpose. */
  private classify(cs: PDFObject | undefined, resources: PDFDict | undefined, forImage: boolean): Cs | { kind: 'unsupported'; why: string } {
    const r = resolve(this.ctx, cs);
    if (r instanceof PDFName) {
      const n = r.decodeText();
      if (n === 'DeviceRGB' || n === 'RGB') return this.deviceRgb(resources);
      if (n === 'DeviceGray' || n === 'DeviceCMYK' || n === 'G' || n === 'CMYK' || n === 'Pattern') return OTHER;
      const table = dictOf(this.ctx, resources?.get(N('ColorSpace')));
      const entry = table?.get(N(n));
      if (entry === undefined || forImage) return forImage ? { kind: 'unsupported', why: `an image uses the colour space resource ${n}` } : OTHER;
      return this.classify(entry, resources, false);
    }
    if (r instanceof PDFArray) {
      const head = nameOf(this.ctx, r.get(0))?.decodeText();
      if (head === 'ICCBased') {
        const icc = this.iccStream(r.get(1));
        if (!icc) return { kind: 'unsupported', why: 'an ICC colour space that cannot be read' };
        if (icc.n !== 3) return OTHER;
        return { kind: 'rgb', key: icc.key, inherited: false };
      }
      if (head === 'CalRGB') {
        const d = dictOf(this.ctx, r.get(1));
        const nums = (k: string): number[] | undefined => {
          const a = arrayOf(this.ctx, d?.get(N(k)));
          return a ? items(a).map((v) => numberOf(this.ctx, v) ?? Number.NaN) : undefined;
        };
        const bytes = calRgbProfile({ whitePoint: nums('WhitePoint') ?? [], gamma: nums('Gamma'), matrix: nums('Matrix') });
        if (!bytes) return { kind: 'unsupported', why: 'a CalRGB colour space that cannot be described (white point, gamma or matrix unusable)' };
        const mine = `cal:${[...(nums('WhitePoint') ?? []), ...(nums('Gamma') ?? []), ...(nums('Matrix') ?? [])].join(',')}`;
        this.profileByKey.set(mine, bytes);
        return { kind: 'rgb', key: mine, inherited: false };
      }
      if (head === 'Indexed' || head === 'I') {
        const base = this.classify(r.get(1), resources, false);
        if (base.kind === 'rgb') return { kind: 'unsupported', why: 'an Indexed-RGB colour space used for vector colours' };
        return OTHER;
      }
      if (head === 'Pattern') {
        const under = r.size() > 1 ? this.classify(r.get(1), resources, false) : OTHER;
        if (under.kind === 'unsupported') return under;
        return under.kind === 'rgb' ? { ...under, pattern: r } : OTHER;
      }
      if (head === 'Separation' || head === 'DeviceN') return OTHER;
    }
    return OTHER;
  }

  private deviceRgb(resources: PDFDict | undefined): Cs {
    const def = dictOf(this.ctx, resources?.get(N('ColorSpace')))?.get(N('DefaultRGB'));
    if (def !== undefined) {
      const arr = arrayOf(this.ctx, def);
      if (arr && nameOf(this.ctx, arr.get(0))?.decodeText() === 'ICCBased') {
        const icc = this.iccStream(arr.get(1));
        if (icc && icc.n === 3) return { kind: 'rgb', key: icc.key, inherited: false };
      }
    }
    return { kind: 'rgb', key: 'device', inherited: false };
  }

  private convertor(cs: Cs & { kind: 'rgb' }, resources: PDFDict | undefined): RgbToCmyk | null {
    if (cs.key === 'device') return this.source('device', null);
    // find the profile again by key: it is in the resources' colour-space table or the DefaultRGB entry
    const table = dictOf(this.ctx, resources?.get(N('ColorSpace')));
    if (table) {
      for (const [, v] of table.entries()) {
        const arr = arrayOf(this.ctx, v);
        if (arr && nameOf(this.ctx, arr.get(0))?.decodeText() === 'ICCBased') {
          const icc = this.iccStream(arr.get(1));
          if (icc && icc.key === cs.key) return this.source(cs.key, icc.bytes);
        }
      }
    }
    const cached = this.profileByKey.get(cs.key);
    return cached ? this.source(cs.key, cached) : null;
  }
  private readonly profileByKey = new Map<string, Uint8Array>();

  // ---------------------------------------------------------------------------------------------------------------
  // Content streams
  // ---------------------------------------------------------------------------------------------------------------

  /** Converts one content stream's bytes. `state` carries the colour spaces across streams of one page. */
  private convertBytes(bytes: Uint8Array, resources: PDFDict | undefined, state: { cur: GState; stack: GState[]; usedInherited: boolean }, depth: number): Uint8Array | null {
    let ops: Op[];
    try {
      ops = parseContent(bytes);
    } catch (e) {
      this.note('unreadable-content', `a content stream that could not be read exactly (${(e as Error).message})`);
      return null;
    }
    const edits: Array<{ s: number; e: number; text: string; bytes?: Uint8Array }> = [];
    const xobjects = dictOf(this.ctx, resources?.get(N('XObject')));
    for (const op of ops) {
      switch (op.op) {
        case 'q':
          state.stack.push({ ...state.cur });
          break;
        case 'Q': {
          const back = state.stack.pop();
          if (back) state.cur = back;
          break;
        }
        case 'g':
        case 'k':
          state.cur.fill = OTHER;
          break;
        case 'G':
        case 'K':
          state.cur.stroke = OTHER;
          break;
        case 'rg':
        case 'RG': {
          const v = numArgs(op, 3);
          const rgbCs = this.deviceRgb(resources);
          const conv = v && rgbCs.kind === 'rgb' ? this.convertor(rgbCs, resources) : null;
          const stroke = op.op === 'RG';
          if (v && conv) {
            const [c, m, y, k] = conv.convert(clamp(v[0] as number), clamp(v[1] as number), clamp(v[2] as number));
            edits.push({ s: op.s, e: op.e, text: `${fmt(c)} ${fmt(m)} ${fmt(y)} ${fmt(k)} ${stroke ? 'K' : 'k'}` });
            this.report.vectorColours++;
            if (stroke) state.cur.stroke = OTHER;
            else state.cur.fill = OTHER;
          } else {
            this.note('rgb-colour', 'an RGB colour that could not be converted');
          }
          break;
        }
        case 'cs':
        case 'CS': {
          const stroke = op.op === 'CS';
          const arg = op.args[0];
          const c = arg && arg.t === 'name' ? this.classify(N(arg.v), resources, false) : OTHER;
          if (c.kind === 'unsupported') {
            this.note('colour-space', c.why);
            if (stroke) state.cur.stroke = OTHER;
            else state.cur.fill = OTHER;
          } else if (c.kind === 'rgb') {
            const conv = this.convertor(c, resources);
            if (conv && c.pattern) {
              // an uncoloured pattern space: the colour space entry itself becomes [/Pattern /DeviceCMYK] once everything is read
              this.patternSpaces.add(c.pattern);
              if (stroke) state.cur.stroke = c;
              else state.cur.fill = c;
            } else if (conv) {
              edits.push({ s: op.s, e: op.e, text: `/DeviceCMYK ${stroke ? 'CS' : 'cs'}` });
              if (stroke) state.cur.stroke = c;
              else state.cur.fill = c;
            } else {
              if (stroke) state.cur.stroke = OTHER;
              else state.cur.fill = OTHER;
              this.note('colour-space', 'an RGB colour space whose profile cannot be used');
            }
          } else if (stroke) state.cur.stroke = OTHER;
          else state.cur.fill = OTHER;
          break;
        }
        case 'sc':
        case 'scn':
        case 'SC':
        case 'SCN': {
          const stroke = op.op === 'SC' || op.op === 'SCN';
          const cs = stroke ? state.cur.stroke : state.cur.fill;
          if (cs.kind !== 'rgb') break;
          if (cs.inherited) state.usedInherited = true;
          const conv = this.convertor(cs, resources);
          if (cs.pattern) {
            const nums3 = op.args.slice(0, 3).map((a) => (a.t === 'num' ? a.v : NaN));
            const last = op.args[3];
            if (conv && op.args.length === 4 && nums3.every(Number.isFinite) && last?.t === 'name') {
              const [c, m, y, k] = conv.convert(clamp(nums3[0] as number), clamp(nums3[1] as number), clamp(nums3[2] as number));
              edits.push({ s: op.s, e: op.e, text: `${fmt(c)} ${fmt(m)} ${fmt(y)} ${fmt(k)} /${last.v} ${op.op}` });
              this.report.vectorColours++;
            } else this.note('rgb-colour', 'an uncoloured pattern colour that could not be converted');
            break;
          }
          const v = numArgs(op, 3);
          if (v && conv) {
            const [c, m, y, k] = conv.convert(clamp(v[0] as number), clamp(v[1] as number), clamp(v[2] as number));
            edits.push({ s: op.s, e: op.e, text: `${fmt(c)} ${fmt(m)} ${fmt(y)} ${fmt(k)} ${op.op}` });
            this.report.vectorColours++;
          } else {
            this.note('rgb-colour', 'an RGB colour that could not be converted');
          }
          break;
        }
        case 'Do': {
          const arg = op.args[0];
          if (arg?.t !== 'name') break;
          const entry = xobjects?.get(N(arg.v));
          const target = resolve(this.ctx, entry);
          if (!(target instanceof PDFStream)) break;
          const sub = nameOf(this.ctx, target.dict.get(N('Subtype')))?.decodeText();
          const ref = entry instanceof PDFRef ? entry : null;
          if (sub === 'Image') this.image(ref, target, resources);
          else if (sub === 'Form') this.form(ref, target, resources, state.cur, depth + 1);
          break;
        }
        case 'sh': {
          const arg = op.args[0];
          if (arg?.t !== 'name') break;
          this.shadingCheck(dictOf(this.ctx, resources?.get(N('Shading')))?.get(N(arg.v)), resources, 'a shading painted with sh');
          break;
        }
        case 'BI': {
          const done = this.inlineImage(bytes, op, resources);
          if (done) edits.push({ s: op.s, e: op.e, text: '', bytes: done });
          break;
        }
        default:
          break;
      }
      if ((op.op === 'scn' || op.op === 'SCN') && op.args.length > 0 && op.args[op.args.length - 1]?.t === 'name') {
        const pat = (op.args[op.args.length - 1] as Token & { t: 'name' }).v;
        this.pattern(pat, resources, depth + 1);
      }
    }
    if (edits.length === 0) return null;
    return replaceRanges(bytes, edits);
  }

  /** An inline RGB picture (unfiltered, 8 bits) as an inline CMYK picture; null when it is not RGB or cannot be converted (and then noted). */
  private inlineImage(bytes: Uint8Array, op: Op, resources: PDFDict | undefined): Uint8Array | null {
    const raw = bytes.subarray(op.s, op.e);
    const text = new TextDecoder('latin1').decode(raw);
    const id = /\sID(\r\n|[\s])/.exec(text);
    if (!id) return null;
    const head = text.slice(0, id.index);
    const get = (short: string, long: string): string | null => {
      const m = new RegExp(`/(?:${short}|${long})\\s*(/[A-Za-z0-9]+|\\[[^\\]]*\\]|[-\\d.]+)`).exec(head);
      return m ? (m[1] as string) : null;
    };
    const csv = get('CS', 'ColorSpace');
    if (csv === null) return null;
    let rgb = csv === '/RGB' || csv === '/DeviceRGB';
    if (!rgb && csv.startsWith('/')) {
      // a named colour space of the page resources: only DefaultRGB-like names that are RGB count
      const c = this.classify(N(csv.slice(1)), resources, false);
      if (c.kind === 'rgb') {
        this.note('inline-image', 'an inline RGB image that names a colour space resource');
        return null;
      }
    } else if (!rgb && csv.startsWith('[') && /RGB|ICCBased|Cal/.test(csv)) {
      this.note('inline-image', 'an inline image with a calibrated or ICC-based RGB colour space');
      return null;
    }
    if (!rgb) return null;
    const w = Number(get('W', 'Width'));
    const h = Number(get('H', 'Height'));
    const bpc = Number(get('BPC', 'BitsPerComponent'));
    const filter = get('F', 'Filter');
    const decode = get('D', 'Decode');
    const dataStart = op.s + id.index + id[0].length;
    if (filter !== null || decode !== null || bpc !== 8 || !(w > 0 && h > 0) || w * h > MAX_PIXELS) {
      this.note('inline-image', `an inline RGB image that is ${filter !== null ? 'compressed' : decode !== null ? 'decoded with a Decode array' : 'not 8 bits per sample'}`);
      return null;
    }
    const length = w * h * 3;
    if (dataStart + length > op.e) {
      this.note('inline-image', 'an inline RGB image whose data is short');
      return null;
    }
    const conv = this.source('device', null);
    if (!conv) {
      this.note('inline-image', 'an inline RGB image whose profile cannot be used');
      return null;
    }
    this.report.images++;
    this.report.imagePixels += w * h;
    if (this.dryRun) return null;
    const cmyk = conv.convertBuffer(bytes.subarray(dataStart, dataStart + length));
    const dict = head.replace(/\/(?:CS|ColorSpace)\s*\/[A-Za-z]+/, '/CS /CMYK');
    const pre = new TextEncoder().encode(`${dict} ID\n`);
    const post = new TextEncoder().encode('\nEI');
    const out = new Uint8Array(pre.length + cmyk.length + post.length);
    out.set(pre, 0);
    out.set(cmyk, pre.length);
    out.set(post, pre.length + cmyk.length);
    return out;
  }

  /**
   * A mesh shading (types 4 to 7) without a function: every vertex colour is converted and the stream written again with four colour
   * components per vertex (the coordinates and flags are copied bit for bit). Null when the data does not parse cleanly.
   */
  private meshColours(stream: PDFRawStream, type: number, conv: RgbToCmyk): PDFRawStream | null {
    const d = stream.dict;
    const bpCoord = numberOf(this.ctx, d.get(N('BitsPerCoordinate'))) ?? 0;
    const bpComp = numberOf(this.ctx, d.get(N('BitsPerComponent'))) ?? 0;
    const bpFlag = type === 5 ? 0 : (numberOf(this.ctx, d.get(N('BitsPerFlag'))) ?? 0);
    const decode = arrayOf(this.ctx, d.get(N('Decode')));
    const dv = decode ? items(decode).map((x) => numberOf(this.ctx, x)) : [];
    if (![1, 2, 4, 8, 12, 16, 24, 32].includes(bpCoord) || ![1, 2, 4, 8, 12, 16].includes(bpComp) || (type !== 5 && ![2, 4, 8].includes(bpFlag))) return null;
    if (dv.length !== 10 || dv.some((x) => x === undefined)) return null;
    let data: Uint8Array;
    try {
      data = decodePDFRawStream(stream).decode();
    } catch {
      return null;
    }
    if (data.length > 64_000_000) return null;
    const nb = bpComp <= 8 ? 8 : 16;
    const maxIn = 2 ** bpComp - 1;
    const maxOut = 2 ** nb - 1;
    const bits = data.length * 8;
    let at = 0;
    const read = (n: number): number => {
      let v = 0;
      for (let i = 0; i < n; i++, at++) v = v * 2 + (((data[at >> 3] as number) >> (7 - (at & 7))) & 1);
      return v;
    };
    const out: number[] = [];
    let outBits = 0;
    const write = (v: number, n: number): void => {
      for (let i = n - 1; i >= 0; i--) {
        const bit = Math.floor(v / 2 ** i) % 2;
        if ((outBits & 7) === 0) out.push(0);
        if (bit) out[out.length - 1] = (out[out.length - 1] as number) | (1 << (7 - (outBits & 7)));
        outBits++;
      }
    };
    const align = (): void => {
      outBits = Math.ceil(outBits / 8) * 8;
      at = Math.ceil(at / 8) * 8;
    };
    const colour = (): void => {
      const c = [0, 1, 2].map((i) => {
        const lo = dv[4 + 2 * i] as number;
        const hi = dv[5 + 2 * i] as number;
        return clamp(lo + (read(bpComp) / maxIn) * (hi - lo));
      });
      const k = conv.convert(c[0] as number, c[1] as number, c[2] as number);
      for (let i = 0; i < 4; i++) write(Math.round(clamp(k[i] as number) * maxOut), nb);
    };
    const copy = (n: number): void => {
      for (let left = n; left > 0; ) {
        const take = Math.min(left, 24);
        write(read(take), take);
        left -= take;
      }
    };
    const vpr = numberOf(this.ctx, d.get(N('VerticesPerRow'))) ?? 0;
    if (type === 5 && vpr < 2) return null;
    let units = 0;
    for (;;) {
      if (type === 4) {
        if (at + bpFlag + 2 * bpCoord + 3 * bpComp > bits) break;
        const flag = read(bpFlag);
        if (flag > 2) return null;
        at -= bpFlag;
        copy(bpFlag);
        copy(2 * bpCoord);
        colour();
      } else if (type === 5) {
        if (at + 2 * bpCoord + 3 * bpComp > bits) break;
        copy(2 * bpCoord);
        colour();
      } else {
        if (at + bpFlag > bits) break;
        const flag = read(bpFlag);
        if (flag > 3) return null;
        const points = (type === 6 ? 12 : 16) - (flag === 0 ? 0 : 4);
        const colours = flag === 0 ? 4 : 2;
        if (at + points * 2 * bpCoord + colours * 3 * bpComp > bits) {
          at -= bpFlag;
          break;
        }
        at -= bpFlag;
        copy(bpFlag);
        copy(points * 2 * bpCoord);
        for (let i = 0; i < colours; i++) colour();
      }
      align();
      if (++units > 5_000_000) return null;
    }
    if (units === 0 || bits - at >= 8 * 2) return null; // nothing read, or a lot of data that did not parse
    const entries: Record<string, PDFObject> = {};
    for (const [k, v] of d.entries()) {
      const key = k.decodeText();
      if (!['Length', 'Filter', 'DecodeParms', 'DL', 'ColorSpace', 'Decode', 'BitsPerComponent'].includes(key)) entries[key] = v;
    }
    const newDecode = this.ctx.obj([...(dv.slice(0, 4) as number[]), 0, 1, 0, 1, 0, 1, 0, 1]);
    return this.ctx.flateStream(Uint8Array.from(out), { ...entries, ColorSpace: N('DeviceCMYK'), BitsPerComponent: nb, Decode: newDecode }) as unknown as PDFRawStream;
  }

  private shadingsDone = new Set<PDFDict>();
  /**
   * An axial or radial shading in RGB becomes one in CMYK: its colour ramp (any function of type 0, 2 or 3) is sampled 1024 times,
   * each sample converted, and stored as a sampled function. Other kinds (function-based, mesh shadings, functions of type 4) are noted.
   */
  private shadingCheck(entry: PDFObject | undefined, resources: PDFDict | undefined, what: string): void {
    const target = resolve(this.ctx, entry);
    const sh = target instanceof PDFStream ? target.dict : target instanceof PDFDict ? target : undefined;
    if (!sh || this.shadingsDone.has(sh)) return;
    const c = this.classify(sh.get(N('ColorSpace')), resources, false);
    if (c.kind !== 'rgb' && c.kind !== 'unsupported') return;
    this.shadingsDone.add(sh);
    const type = numberOf(this.ctx, sh.get(N('ShadingType')));
    const conv = c.kind === 'rgb' ? this.convertor(c, resources) : null;
    if (c.kind === 'unsupported' || !conv) return this.note('shading', `${what} in a colour space that cannot be converted`);
    const hasFunction = sh.get(N('Function')) !== undefined;
    if (type !== undefined && type >= 4 && type <= 7 && !hasFunction) {
      if (!(target instanceof PDFRawStream) || !(entry instanceof PDFRef)) return this.note('shading', `${what} of type ${type} stored in a way that cannot be rewritten`);
      const next = this.meshColours(target, type, conv);
      if (!next) return this.note('shading', `${what} of type ${type} whose vertex data could not be read (left RGB)`);
      this.report.shadings++;
      if (!this.dryRun) this.ctx.assign(entry, next);
      return;
    }
    if (type !== 2 && type !== 3 && !(type !== undefined && type >= 4 && type <= 7)) return this.note('shading', `${what} of type ${type ?? '?'} (function-based shadings are not converted)`);
    const fn = compileFunction(this.ctx, sh.get(N('Function')));
    if (!fn || fn.outputs !== 3) return this.note('shading', `${what} whose function is not one of types 0, 2, 3 or 4 with three outputs`);
    const n = 1024;
    const [t0, t1] = fn.domain;
    const data = new Uint8Array(n * 4);
    try {
      for (let i = 0; i < n; i++) {
        const rgb = fn.fn(t0 + ((t1 - t0) * i) / (n - 1));
        if (rgb.length !== 3 || !rgb.every(Number.isFinite)) throw new Error('not a colour');
        const out = conv.convert(clamp(rgb[0] as number), clamp(rgb[1] as number), clamp(rgb[2] as number));
        for (let k = 0; k < 4; k++) data[i * 4 + k] = Math.round(clamp(out[k] as number) * 255);
      }
    } catch {
      return this.note('shading', `${what} whose function could not be evaluated`);
    }
    this.report.shadings++;
    if (this.dryRun) return;
    const stream = this.ctx.register(this.ctx.flateStream(data, { FunctionType: 0, Domain: [t0, t1], Range: [0, 1, 0, 1, 0, 1, 0, 1], Size: [n], BitsPerSample: 8 }));
    sh.set(N('ColorSpace'), N('DeviceCMYK'));
    sh.set(N('Function'), stream);
    const bg = arrayOf(this.ctx, sh.get(N('Background')));
    if (bg && bg.size() === 3) {
      const v = items(bg).map((x) => numberOf(this.ctx, x) ?? 0);
      const o = conv.convert(clamp(v[0] as number), clamp(v[1] as number), clamp(v[2] as number));
      sh.set(N('Background'), this.ctx.obj(o.map((x) => Math.round(x * 1e4) / 1e4)));
    }
  }

  private patternSpaces = new Set<PDFArray>();
  private patterns = new Set<string>();
  private pattern(name: string, resources: PDFDict | undefined, depth: number): void {
    if (depth > MAX_DEPTH) return;
    const table = dictOf(this.ctx, resources?.get(N('Pattern')));
    const entry = table?.get(N(name));
    const p = resolve(this.ctx, entry);
    const d = p instanceof PDFStream ? p.dict : p instanceof PDFDict ? p : undefined;
    if (!d) return;
    const type = numberOf(this.ctx, d.get(N('PatternType')));
    if (type === 2) {
      this.shadingCheck(d.get(N('Shading')), resources, 'a shading pattern');
      return;
    }
    if (!(p instanceof PDFRawStream)) return;
    const key = entry instanceof PDFRef ? `${entry.objectNumber}` : '';
    if (key && this.patterns.has(key)) return;
    if (key) this.patterns.add(key);
    const paint = numberOf(this.ctx, d.get(N('PaintType'))) ?? 1;
    if (paint === 2) return; // an uncoloured pattern has no colours of its own; the colour comes from the scn that selects it
    this.report.patterns++;
    this.rewriteStreamObject(entry instanceof PDFRef ? entry : null, p, dictOf(this.ctx, d.get(N('Resources'))) ?? resources, OTHER_STATE(), depth);
  }

  /** Converts the content of a stream object (a form, a pattern, a glyph procedure) and replaces it. Returns whether it changed. */
  private rewriteStreamObject(ref: PDFRef | null, stream: PDFRawStream, resources: PDFDict | undefined, state: { cur: GState; stack: GState[]; usedInherited: boolean }, depth: number): boolean {
    if (depth > MAX_DEPTH) {
      this.note('too-deep', 'forms nested too deeply to follow');
      return false;
    }
    let bytes: Uint8Array;
    try {
      bytes = decodePDFRawStream(stream).decode();
    } catch {
      this.note('unreadable-content', 'a stream whose data cannot be decoded');
      return false;
    }
    const next = this.convertBytes(bytes, resources, state, depth);
    if (!next || this.dryRun || !ref) return next !== null;
    const entries: Record<string, PDFObject> = {};
    for (const [k, v] of stream.dict.entries()) {
      const key = k.decodeText();
      if (!['Length', 'Filter', 'DecodeParms', 'DL'].includes(key)) entries[key] = v;
    }
    this.ctx.assign(ref, this.ctx.flateStream(next, entries));
    return true;
  }

  private form(ref: PDFRef | null, stream: PDFStream, parentResources: PDFDict | undefined, inherited: GState, depth: number): void {
    if (!(stream instanceof PDFRawStream)) return;
    const key = ref ? `${ref.objectNumber}` : '';
    const inheritSig = `${inherited.fill.kind === 'rgb' ? inherited.fill.key : '-'}|${inherited.stroke.kind === 'rgb' ? inherited.stroke.key : '-'}`;
    const seen = key ? this.doneForms.get(key) : undefined;
    if (seen) {
      if (seen.dependsOnInherit && seen.inherit !== inheritSig) {
        throw refuse('A form in this file draws with the colour space it inherits and is used with different colour spaces; converting it would be ambiguous, so nothing was changed.');
      }
      return;
    }
    const resources = dictOf(this.ctx, stream.dict.get(N('Resources'))) ?? parentResources;
    const cur: GState = {
      fill: inherited.fill.kind === 'rgb' ? { ...inherited.fill, inherited: true } : OTHER,
      stroke: inherited.stroke.kind === 'rgb' ? { ...inherited.stroke, inherited: true } : OTHER,
    };
    const state = { cur, stack: [], usedInherited: false };
    if (key) this.doneForms.set(key, { inherit: inheritSig, dependsOnInherit: false });
    this.report.forms++;
    this.rewriteStreamObject(ref, stream, resources, state, depth);
    if (key) this.doneForms.set(key, { inherit: inheritSig, dependsOnInherit: state.usedInherited });
    this.group(stream.dict);
    this.fonts(resources, depth);
  }

  private fontsDone = new Set<string>();
  private fonts(resources: PDFDict | undefined, depth: number): void {
    const table = dictOf(this.ctx, resources?.get(N('Font')));
    if (!table) return;
    for (const [, v] of table.entries()) {
      const f = dictOf(this.ctx, v);
      if (!f || nameOf(this.ctx, f.get(N('Subtype')))?.decodeText() !== 'Type3') continue;
      const id = v instanceof PDFRef ? `${v.objectNumber}` : '';
      if (id && this.fontsDone.has(id)) continue;
      if (id) this.fontsDone.add(id);
      const fres = dictOf(this.ctx, f.get(N('Resources'))) ?? resources;
      const procs = dictOf(this.ctx, f.get(N('CharProcs')));
      if (!procs) continue;
      for (const [, pv] of procs.entries()) {
        const p = resolve(this.ctx, pv);
        if (p instanceof PDFRawStream && pv instanceof PDFRef) this.rewriteStreamObject(pv, p, fres, OTHER_STATE(), depth + 1);
      }
    }
  }

  /** The blending colour space of a transparency group becomes DeviceCMYK, so compositing happens in the colour space the content now has. */
  private group(d: PDFDict): void {
    const g = dictOf(this.ctx, d.get(N('Group')));
    if (!g || nameOf(this.ctx, g.get(N('S')))?.decodeText() !== 'Transparency') return;
    const cs = g.get(N('CS'));
    if (cs === undefined) return;
    const c = this.classify(cs, undefined, false);
    if (c.kind === 'rgb' && !this.dryRun) {
      g.set(N('CS'), N('DeviceCMYK'));
      this.report.groups++;
    } else if (c.kind === 'rgb') this.report.groups++;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Images
  // ---------------------------------------------------------------------------------------------------------------

  private image(ref: PDFRef | null, stream: PDFStream, resources: PDFDict | undefined): void {
    if (!(stream instanceof PDFRawStream) || !ref) return;
    const id = `${ref.objectNumber}`;
    if (this.doneImages.has(id)) return;
    this.doneImages.add(id);
    const d = stream.dict;
    if (d.get(N('ImageMask')) !== undefined && resolve(this.ctx, d.get(N('ImageMask'))) !== undefined && String(resolve(this.ctx, d.get(N('ImageMask')))) === 'true') return;
    const csObj = resolve(this.ctx, d.get(N('ColorSpace')));
    let indexed: PDFArray | null = null;
    let base: PDFObject | undefined = csObj;
    if (csObj instanceof PDFArray && ['Indexed', 'I'].includes(nameOf(this.ctx, csObj.get(0))?.decodeText() ?? '')) {
      indexed = csObj;
      base = csObj.get(1);
    }
    if (csObj === undefined) {
      const fl = resolve(this.ctx, d.get(N('Filter')));
      if (fl instanceof PDFName && fl.decodeText() === 'JPXDecode') {
        this.note('jpx-image', 'a JPEG 2000 image whose colour space is stored only inside the file (not checked, not converted)');
        return;
      }
    }
    const cls = this.classify(base, resources, true);
    if (cls.kind === 'other') return;
    const w = numberOf(this.ctx, d.get(N('Width'))) ?? 0;
    const h = numberOf(this.ctx, d.get(N('Height'))) ?? 0;
    const filter = resolve(this.ctx, d.get(N('Filter')));
    const names = filter === undefined ? [] : filter instanceof PDFName ? [filter.decodeText()] : filter instanceof PDFArray ? items(filter).map((f) => nameOf(this.ctx, f)?.decodeText() ?? '?') : ['?'];
    if (cls.kind === 'unsupported') {
      this.note('image', `an image that was left RGB: ${cls.why}`);
      return;
    }
    const last = names[names.length - 1];
    let jpeg: Uint8Array | null = null;
    let isJpx = false;
    if (last === 'DCTDecode' || last === 'DCT') {
      if (names.length !== 1 || indexed) {
        this.note('jpeg-image', 'a JPEG image in RGB that is also wrapped in another filter');
        return;
      }
      const parms = dictOf(this.ctx, d.get(N('DecodeParms')));
      if (parms && numberOf(this.ctx, parms.get(N('ColorTransform'))) !== undefined) {
        this.note('jpeg-image', 'a JPEG image in RGB with an explicit ColorTransform');
        return;
      }
      const dec = decodeJpeg(stream.contents, MAX_PIXELS);
      if (!dec || dec.components !== 3 || dec.width !== w || dec.height !== h) {
        this.note('jpeg-image', 'a JPEG image in RGB that is progressive, arithmetic-coded, 12-bit or otherwise outside what the built-in decoder reads');
        return;
      }
      jpeg = dec.data;
    }
    if (last === 'JPXDecode') {
      const decoded = this.jpx?.get(ref.objectNumber);
      const wh = w * h * 3;
      if (names.length !== 1 || indexed || !decoded || decoded.length !== wh || (d.has(N('SMaskInData')) && (numberOf(this.ctx, d.get(N('SMaskInData'))) ?? 0) !== 0)) {
        this.note('jpx-image', 'a JPEG 2000 image in RGB that could not be decoded here (or has its own transparency, an index or another filter)');
        return;
      }
      jpeg = decoded;
      isJpx = true;
    }
    if (!jpeg && names.some((n) => !SAFE_FILTERS.has(n))) {
      this.note('image', `an RGB image with the filter ${names.join(', ')}`);
      return;
    }
    if (d.has(N('Mask')) && resolve(this.ctx, d.get(N('Mask'))) instanceof PDFArray) {
      this.note('image', 'an RGB image with a colour-key mask');
      return;
    }
    const sm = dictOf(this.ctx, d.get(N('SMask')));
    if (sm?.has(N('Matte'))) {
      this.note('image', 'an RGB image whose soft mask has a Matte colour');
      return;
    }
    const conv = this.convertor(cls, resources) ?? (cls.kind === 'rgb' ? this.convertorForIcc(base) : null);
    if (!conv) {
      this.note('image', 'an RGB image whose profile cannot be used');
      return;
    }
    const decodeArr = arrayOf(this.ctx, d.get(N('Decode')));
    const bpc = numberOf(this.ctx, d.get(N('BitsPerComponent'))) ?? 0;
    let raw: Uint8Array;
    try {
      raw = jpeg ?? decodePDFRawStream(stream).decode();
    } catch {
      this.note('image', 'an RGB image whose data cannot be decoded');
      return;
    }
    const entries: Record<string, PDFObject> = {};
    for (const [k, v] of d.entries()) {
      const key = k.decodeText();
      if (!['Length', 'Filter', 'DecodeParms', 'DL', 'ColorSpace', 'Decode', 'BitsPerComponent'].includes(key)) entries[key] = v;
    }
    if (indexed) {
      if (decodeArr) {
        this.note('image', 'an Indexed-RGB image with a Decode array');
        return;
      }
      const hival = numberOf(this.ctx, indexed.get(2)) ?? -1;
      const lookup = resolve(this.ctx, indexed.get(3));
      let pal: Uint8Array | null = null;
      if (lookup instanceof PDFHexString || (lookup && 'asBytes' in lookup)) pal = (lookup as PDFHexString).asBytes();
      else if (lookup instanceof PDFRawStream) pal = decodePDFRawStream(lookup).decode();
      if (!pal || hival < 0 || hival > 255 || pal.length < (hival + 1) * 3) {
        this.note('image', 'an Indexed-RGB image whose palette cannot be read');
        return;
      }
      const cmyk = conv.convertBuffer(pal.subarray(0, (hival + 1) * 3));
      this.report.palettes++;
      this.report.images++;
      this.report.imagePixels += w * h;
      if (this.dryRun) return;
      const hex = PDFHexString.of(Array.from(cmyk, (b) => b.toString(16).padStart(2, '0')).join(''));
      const csNew = this.ctx.obj([N('Indexed'), N('DeviceCMYK'), hival, hex]);
      const next = PDFRawStream.of(this.ctx.obj({ ...entries, ColorSpace: csNew, BitsPerComponent: bpc, Filter: stream.dict.get(N('Filter')) ?? [], Length: stream.contents.length }) as PDFDict, stream.contents);
      if (stream.dict.get(N('Filter')) === undefined) next.dict.delete(N('Filter'));
      const dp = stream.dict.get(N('DecodeParms'));
      if (dp !== undefined) next.dict.set(N('DecodeParms'), dp);
      this.ctx.assign(ref, next);
      return;
    }
    if (bpc !== 8 && !isJpx) {
      this.note('image', `an RGB image with ${bpc} bits per sample`);
      return;
    }
    if (decodeArr && !items(decodeArr).every((v, i) => numberOf(this.ctx, v) === (i % 2 === 0 ? 0 : 1))) {
      this.note('image', 'an RGB image with a Decode array');
      return;
    }
    if (w * h > MAX_PIXELS || w < 1 || h < 1 || raw.length < w * h * 3) {
      this.note('image', 'an RGB image whose size is unusual or whose data is short');
      return;
    }
    this.report.images++;
    if (jpeg) {
      this.report.jpegs++;
      this.report.jpegPixels += w * h;
    }
    this.report.imagePixels += w * h;
    if (this.dryRun) return;
    const out = conv.convertBuffer(raw.subarray(0, w * h * 3));
    // PNG row prediction makes the lossless CMYK samples noticeably smaller (the reader undoes it exactly)
    const predicted = pngPredict(out, w, h, 4);
    this.ctx.assign(ref, this.ctx.flateStream(predicted, { ...entries, ColorSpace: N('DeviceCMYK'), BitsPerComponent: 8, DecodeParms: { Predictor: 15, Colors: 4, BitsPerComponent: 8, Columns: w } as never }));
  }

  private convertorForIcc(base: PDFObject | undefined): RgbToCmyk | null {
    const arr = arrayOf(this.ctx, base);
    if (!arr) return this.source('device', null);
    const icc = this.iccStream(arr.get(1));
    return icc ? this.source(icc.key, icc.bytes) : null;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Driver
  // ---------------------------------------------------------------------------------------------------------------

  run(): ColourConvertReport {
    const ctx = this.ctx;
    const pages = currentPages(ctx, this.doc.catalog);
    for (const [i, { node }] of pages.entries()) {
      void i;
      const streams = pageContentStreams(ctx, node);
      const resources = inheritedResources(ctx, node);
      this.cacheProfiles(resources);
      const state = { cur: { fill: OTHER, stroke: OTHER } as GState, stack: [] as GState[], usedInherited: false };
      const changed = new Map<number, Uint8Array>();
      streams.forEach((s, idx) => {
        const next = this.convertBytes(s.bytes, resources, state, 0);
        if (next) changed.set(idx, next);
      });
      if (changed.size > 0 && !this.dryRun) writeContentStreams(ctx, node, streams, changed);
      this.group(node);
      this.fonts(resources, 0);
      this.annotations(node, resources);
    }
    const acro = dictOf(ctx, this.doc.catalog.get(N('AcroForm')));
    if (acro) this.defaultAppearance(acro);
    this.finish();
    return this.report;
  }

  private cacheProfiles(resources: PDFDict | undefined): void {
    const table = dictOf(this.ctx, resources?.get(N('ColorSpace')));
    if (!table) return;
    for (const [, v] of table.entries()) {
      const arr = arrayOf(this.ctx, v);
      if (arr && nameOf(this.ctx, arr.get(0))?.decodeText() === 'ICCBased') {
        const icc = this.iccStream(arr.get(1));
        if (icc && icc.n === 3) this.profileByKey.set(icc.key, icc.bytes);
      }
    }
  }

  private annotations(page: PDFDict, resources: PDFDict | undefined): void {
    const annots = arrayOf(this.ctx, page.get(N('Annots')));
    if (!annots) return;
    for (const a of items(annots)) {
      const ad = dictOf(this.ctx, a);
      if (!ad) continue;
      const ap = dictOf(this.ctx, ad.get(N('AP')));
      const n = ap?.get(N('N'));
      const forms: Array<PDFObject | undefined> = [];
      const nr = resolve(this.ctx, n);
      if (nr instanceof PDFRawStream) forms.push(n);
      else if (nr instanceof PDFDict) for (const [, v] of nr.entries()) forms.push(v);
      for (const f of forms) {
        const s = resolve(this.ctx, f);
        if (s instanceof PDFRawStream) {
          const own = dictOf(this.ctx, s.dict.get(N('Resources')));
          this.cacheProfiles(own ?? resources);
          this.form(f instanceof PDFRef ? f : null, s, resources, { fill: OTHER, stroke: OTHER }, 1);
        }
      }
      this.annotationColours(ad);
    }
  }

  /** /C, /IC and the widget border and background colours (RGB triples become CMYK), and the default appearance string. */
  private annotationColours(ad: PDFDict): void {
    const conv = this.source('device', null);
    const triple = (d: PDFDict, key: string, label: string): void => {
      const arr = arrayOf(this.ctx, d.get(N(key)));
      if (!arr || arr.size() !== 3) return;
      const v = items(arr).map((x) => numberOf(this.ctx, x));
      if (v.some((x) => x === undefined) || !conv) return this.note('annotation-colour', `an annotation colour entry (/${label}) that could not be converted`);
      const [c, m, y, k] = conv.convert(clamp(v[0] as number), clamp(v[1] as number), clamp(v[2] as number));
      this.report.vectorColours++;
      if (!this.dryRun) d.set(N(key), this.ctx.obj([c, m, y, k].map((x) => Math.round(x * 1e4) / 1e4)));
    };
    triple(ad, 'C', 'C');
    triple(ad, 'IC', 'IC');
    const mk = dictOf(this.ctx, ad.get(N('MK')));
    if (mk) {
      triple(mk, 'BC', 'MK /BC');
      triple(mk, 'BG', 'MK /BG');
    }
    this.defaultAppearance(ad);
  }

  /** `r g b rg` / `RG` in a default appearance string become `c m y k k` / `K` (the font part is untouched). */
  private defaultAppearance(d: PDFDict): void {
    const da = resolve(this.ctx, d.get(N('DA')));
    const text = da && 'decodeText' in da ? String((da as { decodeText(): string }).decodeText()) : null;
    if (text === null || !/\b(rg|RG)\b/.test(text)) return;
    const conv = this.source('device', null);
    let failed = false;
    const next = text.replace(/(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(rg|RG)\b/g, (whole, r: string, g: string, b: string, op: string) => {
      const v = [r, g, b].map(Number);
      if (!conv || v.some((x) => !Number.isFinite(x))) {
        failed = true;
        return whole;
      }
      const [c, m, y, k] = conv.convert(clamp(v[0] as number), clamp(v[1] as number), clamp(v[2] as number));
      this.report.vectorColours++;
      return `${fmt(c)} ${fmt(m)} ${fmt(y)} ${fmt(k)} ${op === 'RG' ? 'K' : 'k'}`;
    });
    if (failed) this.note('annotation-colour', 'a default appearance string with an RGB colour that could not be converted');
    if (!this.dryRun && next !== text) d.set(N('DA'), PDFString.of(next));
  }

  private finish(): void {
    if (!this.dryRun) for (const a of this.patternSpaces) a.set(1, N('DeviceCMYK'));
    const r = this.report;
    const left = r.remaining.reduce((n, x) => n + x.count, 0);
    r.complete = left === 0;
    const m = r.messages;
    m.push(`${this.dryRun ? 'Would convert' : 'Converted'} ${r.vectorColours} colour setting${r.vectorColours === 1 ? '' : 's'}, ${r.images} image${r.images === 1 ? '' : 's'} (${r.imagePixels.toLocaleString('en-US')} pixels${r.palettes ? `, ${r.palettes} through their palette` : ''}), ${r.forms} form${r.forms === 1 ? '' : 's'}${r.patterns ? `, ${r.patterns} pattern${r.patterns === 1 ? '' : 's'}` : ''} and ${r.groups} transparency group${r.groups === 1 ? '' : 's'}${r.shadings ? `, and ${r.shadings} shading colour ramp${r.shadings === 1 ? '' : 's'}` : ''}.`);
    if (r.jpegs > 0) {
      const mp = r.jpegPixels / 1e6;
      m.push(`${r.jpegs} compressed picture${r.jpegs === 1 ? '' : 's'} (JPEG or JPEG 2000, ${mp.toFixed(2)} megapixels) ${this.dryRun ? 'would be' : 'were'} stored without loss as CMYK, so the file gets larger: measured here about 1 to 3 bytes per pixel, roughly ${Math.max(1, Math.round(mp * 1.3))} to ${Math.max(2, Math.round(mp * 3))} MB for these.`);
    }
    if (r.complete) m.push('No RGB content was found that this conversion could not handle.');
    else {
      m.push('NOT COMPLETE. Some RGB content remains and is shown as RGB:');
      for (const x of r.remaining) m.push(`  ${x.count} × ${x.detail}`);
    }
  }
}

const OTHER_STATE = (): { cur: GState; stack: GState[]; usedInherited: boolean } => ({ cur: { fill: OTHER, stroke: OTHER }, stack: [], usedInherited: false });

function inheritedResources(ctx: PDFContext, page: PDFDict): PDFDict | undefined {
  let d: PDFDict | undefined = page;
  for (let i = 0; d && i < 40; i++) {
    const r = dictOf(ctx, d.get(N('Resources')));
    if (r) return r;
    d = dictOf(ctx, d.get(N('Parent')));
  }
  return undefined;
}

/** Checks the output profile (a CMYK profile with Lab-based B2A tables) before anything is touched. */
export function checkCmykProfile(profile: Uint8Array): string {
  const info = parseIcc(profile, 'colour conversion', 4);
  if (info.space !== 'CMYK') throw refuse('The output profile is not a CMYK profile.');
  return info.description || 'the CMYK profile';
}

export function convertColours(doc: PDFDocument, options: ColourConvertOptions): ColourConvertReport {
  if (options.profile.length < 132) throw refuse('The output profile is missing.');
  checkCmykProfile(options.profile);
  // Fail on a profile this converter cannot use before any content is touched.
  try {
    rgbToCmyk({ destination: options.profile, intent: options.intent });
  } catch (e) {
    if (e instanceof ColourProfileError) throw refuse(e.message);
    throw e;
  }
  return new Converter(doc, options).run();
}

/**
 * Decodes the JPEG 2000 pictures that are RGB (OpenJPEG, bundled with pdf.js) so the synchronous conversion can use them.
 * Pictures that cannot be decoded are simply absent from the map; the conversion then reports them as left RGB.
 */
export async function decodeJpxPictures(doc: PDFDocument): Promise<Map<number, Uint8Array>> {
  const out = new Map<number, Uint8Array>();
  const ctx = doc.context;
  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFRawStream)) continue;
    const d = obj.dict;
    if (nameOf(ctx, d.get(N('Subtype')))?.decodeText() !== 'Image') continue;
    const f = resolve(ctx, d.get(N('Filter')));
    if (!(f instanceof PDFName && f.decodeText() === 'JPXDecode')) continue;
    const cs = resolve(ctx, d.get(N('ColorSpace')));
    if (cs === undefined) continue;
    const w = numberOf(ctx, d.get(N('Width'))) ?? 0;
    const h = numberOf(ctx, d.get(N('Height'))) ?? 0;
    if (!(w > 0 && h > 0) || w * h > MAX_PIXELS) continue;
    const rgb = cs instanceof PDFName ? cs.decodeText() === 'DeviceRGB' : cs instanceof PDFArray && nameOf(ctx, cs.get(0))?.decodeText() === 'ICCBased';
    if (!rgb) continue;
    const samples = await decodeJpx(obj.contents, 3);
    if (samples && samples.length === w * h * 3) out.set(ref.objectNumber, samples);
  }
  return out;
}
