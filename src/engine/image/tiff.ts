/**
 * TIFF files, read and written without any outside library.
 *
 * Reading: every page of files as scanners, fax programs and image editors write them: black and white, grey, palette, RGB and CMYK;
 * uncompressed, PackBits, LZW, Deflate, fax Group 3 and 4, and JPEG; strips or tiles, either byte order. What is not read (BigTIFF,
 * floating-point samples, the pre-1995 JPEG and LZW variants) is refused with a reason, never shown wrongly.
 * Writing: grey or RGB pages, Deflate with the horizontal predictor, which is lossless and read by all common programs.
 */

import { decodeJpeg } from '../colour/jpeg';
import { decodeFax } from './ccitt';
import { deflate, inflate } from './deflate';

/** Pixels as a PDF stores them: 1 bit (1 = white) or 8 bits a sample, rows padded to whole bytes. Four components are CMYK. */
export interface RawPicture {
  width: number;
  height: number;
  components: 1 | 3 | 4;
  bits: 1 | 8;
  data: Uint8Array;
  /** Dots per inch, null when the file does not say. */
  dpi: { x: number; y: number } | null;
  /** How the picture must be turned to look right, numbered as in EXIF. */
  orientation: number;
}

const MAX_SAMPLES = 400_000_000;
const MAX_PIXELS_1BIT = 500_000_000;

class TiffError extends Error {}
const refuse = (why: string): never => {
  throw new TiffError(why);
};

export const isTiff = (d: Uint8Array): boolean => d.length > 8 && ((d[0] === 0x49 && d[1] === 0x49 && (d[2] === 42 || d[2] === 43) && d[3] === 0) || (d[0] === 0x4d && d[1] === 0x4d && d[2] === 0 && (d[3] === 42 || d[3] === 43)));

type Tags = Map<number, number[]>;
const TYPE_SIZE = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8];

/** Reads every page. Pages that cannot be read are listed in `problems`; the others still come out. */
export async function decodeTiff(d: Uint8Array): Promise<{ pages: RawPicture[]; problems: string[] }> {
  if (!isTiff(d)) return { pages: [], problems: ['This is not a TIFF file.'] };
  const little = d[0] === 0x49;
  if ((little ? d[2] : d[3]) === 43) return { pages: [], problems: ['This is a BigTIFF file, which is not supported.'] };
  const view = new DataView(d.buffer, d.byteOffset, d.byteLength);
  const pages: RawPicture[] = [];
  const problems: string[] = [];
  const seen = new Set<number>();
  let at = view.getUint32(4, little);
  let number = 0;
  while (at !== 0 && !seen.has(at) && seen.size < 10_000) {
    seen.add(at);
    if (at + 2 > d.length) {
      problems.push('The file ends early; the remaining pages are missing.');
      break;
    }
    const count = view.getUint16(at, little);
    if (at + 2 + count * 12 + 4 > d.length) {
      problems.push('The file ends early; the remaining pages are missing.');
      break;
    }
    const tags: Tags = new Map();
    for (let i = 0; i < count; i++) {
      const e = at + 2 + i * 12;
      const type = view.getUint16(e + 2, little);
      const n = view.getUint32(e + 4, little);
      const size = TYPE_SIZE[type] ?? 0;
      if (size === 0 || n > d.length) continue;
      const from = size * n <= 4 ? e + 8 : view.getUint32(e + 8, little);
      if (from + size * n > d.length) continue;
      const values: number[] = [];
      for (let k = 0; k < n; k++) {
        const o = from + k * size;
        if (type === 3) values.push(view.getUint16(o, little));
        else if (type === 4) values.push(view.getUint32(o, little));
        else if (type === 5) values.push(view.getUint32(o, little) / (view.getUint32(o + 4, little) || 1));
        else if (size === 1) values.push(d[o] as number);
      }
      tags.set(view.getUint16(e, little), values);
    }
    at = view.getUint32(at + 2 + count * 12, little);
    // a reduced-size copy of another page (a preview) is not a page
    if (((tags.get(254)?.[0] ?? 0) & 1) === 1 || tags.get(255)?.[0] === 2) continue;
    number++;
    try {
      pages.push(await readPage(d, tags, little, (why) => problems.push(`Page ${number}: ${why}`)));
    } catch (e) {
      problems.push(`Page ${number} was left out: ${e instanceof TiffError ? e.message : 'its data is damaged.'}`);
    }
  }
  return { pages, problems };
}

async function readPage(d: Uint8Array, tags: Tags, little: boolean, warn: (why: string) => void): Promise<RawPicture> {
  const one = (tag: number, or: number): number => tags.get(tag)?.[0] ?? or;
  const width = one(256, 0);
  const height = one(257, 0);
  const spp = one(277, 1);
  const depths = tags.get(258) ?? [1];
  const depth = depths[0] ?? 1;
  const compression = one(259, 1);
  const fax = compression >= 2 && compression <= 4;
  const photometric = one(262, fax ? 0 : 1);
  const planar = one(284, 1) === 2 && spp > 1;
  const predictor = one(317, 1);
  if (width < 1 || height < 1 || width > 1_000_000 || height > 1_000_000 || spp < 1 || spp > 16) refuse('its size makes no sense.');
  if (depths.some((x) => x !== depth) || ![1, 2, 4, 8, 16].includes(depth)) refuse(`it uses ${depths.join('/')} bits for a colour, which is not supported.`);
  if ((tags.get(339) ?? [1]).some((f) => f !== 1 && f !== 4)) refuse('it uses signed or floating-point numbers, which is not supported.');
  if (width * height > MAX_PIXELS_1BIT || (depth > 1 && width * height * spp > MAX_SAMPLES)) refuse('it is too large.');
  const base = photometric === 2 || photometric === 6 ? 3 : photometric === 5 ? 4 : photometric === 0 || photometric === 1 || photometric === 3 ? 1 : refuse(`its colour model (${photometric}) is not supported.`);
  if (spp < base) refuse('its colours are incomplete.');
  if (photometric === 6 && compression !== 7) refuse('it uses a colour model (YCbCr) that is only supported with JPEG.');
  if (fax && (depth !== 1 || spp !== 1)) refuse('its fax data has more than one bit for a dot.');
  if (compression === 7 && depth !== 8) refuse('its JPEG data does not have 8 bits for a colour.');

  const tiled = tags.has(322);
  const bw = tiled ? one(322, 0) : width;
  const bh = tiled ? one(323, 0) : Math.min(height, one(278, height) || height);
  if (bw < 1 || bh < 1 || bw > 1_000_000 || bh > 1_000_000 || bw * bh > MAX_PIXELS_1BIT) refuse('its size makes no sense.');
  const offsets = tags.get(tiled ? 324 : 273) ?? [];
  const across = Math.ceil(width / bw);
  const down = Math.ceil(height / bh);
  const planes = planar ? spp : 1;
  const inBlock = planar ? 1 : spp;
  if (offsets.length < across * down * planes) refuse('parts of it are missing.');
  const rowBits = bw * inBlock * depth;
  const stride = (rowBits + 7) >> 3;
  const lengths = tags.get(tiled ? 325 : 279) ?? [];

  /** 1-bit pages stay packed; everything else becomes one byte a sample. */
  const packed = depth === 1 && spp === 1 && photometric !== 3;
  const outStride = packed ? (width + 7) >> 3 : width * spp;
  const samples = new Uint8Array(outStride * height);
  let damaged = false;
  for (let i = 0; i < across * down * planes; i++) {
    const plane = Math.floor(i / (across * down));
    const j = i % (across * down);
    const x0 = (j % across) * bw;
    const y0 = Math.floor(j / across) * bh;
    const rows = tiled ? bh : Math.min(bh, height - y0);
    const from = offsets[i] as number;
    let raw = d.subarray(from, from + (lengths[i] ?? d.length - from));
    if (raw.length === 0) {
      damaged = true;
      continue;
    }
    if (one(266, 1) === 2 && compression !== 7) raw = raw.map(reverseBits);
    const want = stride * rows;
    let block: Uint8Array;
    let got = want;
    if (compression === 1) {
      block = raw;
      got = raw.length;
    } else if (compression === 5) ({ data: block, got } = lzw(raw, want));
    else if (compression === 8 || compression === 32946) ({ data: block, got } = await inflate(raw, want));
    else if (compression === 32773) ({ data: block, got } = packBits(raw, want));
    else if (fax) {
      const r = decodeFax(raw, bw, rows, { kind: compression === 2 ? 'rows' : compression === 3 ? 'group3' : 'group4', twoDimensional: compression === 3 && (one(292, 0) & 1) === 1 });
      block = r.data;
      got = r.rows * stride;
    } else if (compression === 7) {
      const jpeg = decodeJpeg(wholeJpeg(raw, tags.get(347), photometric), MAX_SAMPLES);
      if (!jpeg || jpeg.components !== inBlock || jpeg.width !== bw || jpeg.height < rows) refuse('its JPEG data could not be read.');
      block = (jpeg as NonNullable<typeof jpeg>).data;
      if (photometric === 5 && (jpeg as NonNullable<typeof jpeg>).adobe >= 0) block = block.map((v) => 255 - v);
    } else block = refuse(`its compression (${compression === 6 ? 'old-style JPEG' : `number ${compression}`}) is not supported.`);
    if (got < want) damaged = true;
    if (predictor === 2 && compression !== 1 && !fax && compression !== 7 && depth >= 8) undoDifferences(block, stride, rows, inBlock, depth, little);
    else if (predictor > 1 && compression !== 1 && !fax && compression !== 7) refuse('it stores differences in a way that is not supported.');
    const w = Math.min(bw, width - x0);
    const h = Math.min(rows, height - y0);
    for (let y = 0; y < h; y++) {
      const src = y * stride;
      const dst = (y0 + y) * outStride;
      if (packed) {
        if (x0 % 8 !== 0) refuse('its tiles have an odd size.');
        samples.set(block.subarray(src, src + ((w + 7) >> 3)), dst + (x0 >> 3));
      } else if (planar) for (let x = 0; x < w; x++) samples[dst + (x0 + x) * spp + plane] = sampleAt(block, src, x, depth, little);
      else if (depth === 8) samples.set(block.subarray(src, src + w * spp), dst + x0 * spp);
      else for (let x = 0; x < w * spp; x++) samples[dst + x0 * spp + x] = sampleAt(block, src, x, depth, little);
    }
  }
  if (damaged) warn('some of its data is damaged or missing, so parts of the picture may be blank.');

  const unit = one(296, 2);
  const k = unit === 3 ? 2.54 : 1;
  const dx = one(282, 0) * k;
  const dy = one(283, 0) * k;
  const dpi = unit !== 1 && dx >= 20 && dy >= 20 && dx <= 10_000 && dy <= 10_000 ? { x: dx, y: dy } : null;
  const o = one(274, 1);
  const rest = { width, height, dpi, orientation: o >= 1 && o <= 8 ? o : 1 };
  if (packed) return { ...rest, components: 1, bits: 1, data: photometric === 0 ? samples.map((v) => ~v & 255) : samples };
  return { ...rest, bits: 8, ...toColours(samples, width * height, { spp, base, photometric, depth, palette: tags.get(320), alpha: spp > base ? (tags.get(338)?.[0] ?? 0) : 0 }) };
}

const reverseBits = (b: number): number => {
  let v = ((b & 0xf0) >> 4) | ((b & 0x0f) << 4);
  v = ((v & 0xcc) >> 2) | ((v & 0x33) << 2);
  return ((v & 0xaa) >> 1) | ((v & 0x55) << 1);
};

/** Sample number `i` of a row: the high byte of 16-bit samples, the bare value of 1-, 2- and 4-bit ones. */
function sampleAt(block: Uint8Array, row: number, i: number, depth: number, little: boolean): number {
  if (depth === 8) return block[row + i] ?? 0;
  if (depth === 16) return block[row + i * 2 + (little ? 1 : 0)] ?? 0;
  const bit = i * depth;
  return ((block[row + (bit >> 3)] ?? 0) >> (8 - depth - (bit & 7))) & ((1 << depth) - 1);
}

function toColours(s: Uint8Array, n: number, o: { spp: number; base: 1 | 3 | 4; photometric: number; depth: number; palette: number[] | undefined; alpha: number }): { components: 1 | 3 | 4; data: Uint8Array } {
  const { spp, base } = o;
  if (o.photometric === 3) {
    const size = 1 << o.depth;
    const p = o.palette;
    if (!p || p.length < size * 3 || o.depth === 16) return refuse('its colour table is missing.');
    // the table should hold 16-bit values; some programs wrote 8-bit ones
    const wide = p.some((v) => v > 255) ? 8 : 0;
    const out = new Uint8Array(n * 3);
    for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) out[i * 3 + c] = (p[(s[i * spp] as number) + c * size] as number) >> wide;
    return { components: 3, data: out };
  }
  const scale = o.depth < 8 ? 255 / ((1 << o.depth) - 1) : 1;
  const invert = o.photometric === 0;
  if (spp === base && scale === 1 && !invert) return { components: base, data: s };
  const out = new Uint8Array(n * base);
  const paper = base === 4 ? 0 : 255;
  for (let i = 0; i < n; i++) {
    const a = o.alpha === 1 || o.alpha === 2 ? ((s[i * spp + base] as number) * scale) / 255 : 1;
    for (let c = 0; c < base; c++) {
      let v = (s[i * spp + c] as number) * scale;
      if (invert) v = 255 - v;
      // see-through pictures lie on white paper; kind 1 has the colour already multiplied by its opacity
      out[i * base + c] = Math.max(0, Math.min(255, Math.round((o.alpha === 1 ? v : v * a) + paper * (1 - a))));
    }
  }
  return { components: base, data: out };
}

function undoDifferences(b: Uint8Array, stride: number, rows: number, spp: number, depth: number, little: boolean): void {
  for (let y = 0; y < rows; y++) {
    const s = y * stride;
    if (depth === 8) for (let i = s + spp; i < s + stride; i++) b[i] = (b[i] as number) + (b[i - spp] as number);
    else {
      const hi = little ? 1 : 0;
      for (let i = s + spp * 2; i + 1 < s + stride; i += 2) {
        const v = (((b[i + hi] as number) << 8) | (b[i + 1 - hi] as number)) + (((b[i - spp * 2 + hi] as number) << 8) | (b[i - spp * 2 + 1 - hi] as number));
        b[i + hi] = (v >> 8) & 255;
        b[i + 1 - hi] = v & 255;
      }
    }
  }
}

function packBits(d: Uint8Array, size: number): { data: Uint8Array; got: number } {
  const out = new Uint8Array(size);
  let o = 0;
  let i = 0;
  while (i < d.length && o < size) {
    const n = d[i++] as number;
    if (n < 128) {
      const part = d.subarray(i, i + Math.min(n + 1, size - o));
      out.set(part, o);
      o += part.length;
      i += n + 1;
    } else if (n > 128) {
      const len = Math.min(257 - n, size - o);
      out.fill(d[i++] ?? 0, o, o + len);
      o += len;
    }
  }
  return { data: out, got: o };
}

function lzw(d: Uint8Array, size: number): { data: Uint8Array; got: number } {
  if (d[0] === 0 && ((d[1] as number) & 1) === 1) refuse('it uses the old form of LZW compression, which is not supported.');
  const out = new Uint8Array(size);
  // each code is a stretch of what was already written
  const start = new Int32Array(4097);
  const len = new Int32Array(4097);
  let next = 258;
  let bits = 9;
  let hold = 0;
  let have = 0;
  let o = 0;
  let previous = -1;
  let prevAt = 0;
  let prevLen = 0;
  for (let i = 0; o < size; ) {
    while (have < bits && i < d.length) {
      hold = ((hold << 8) | (d[i++] as number)) & 0xffffff;
      have += 8;
    }
    if (have < bits) break;
    const code = (hold >> (have - bits)) & ((1 << bits) - 1);
    have -= bits;
    if (code === 257) break;
    if (code === 256) {
      next = 258;
      bits = 9;
      previous = -1;
      continue;
    }
    const at = o;
    let n: number;
    if (code < 256) {
      out[o] = code;
      n = 1;
    } else {
      let from: number;
      if (code < next) {
        from = start[code] as number;
        n = len[code] as number;
      } else if (code === next && previous >= 0) {
        from = prevAt;
        n = prevLen + 1;
      } else break;
      // the stretch may overlap what is being written (the "code not yet known" case)
      for (let k = 0; k < n && o + k < size; k++) out[o + k] = out[from + k] as number;
    }
    if (previous >= 0 && next < 4096) {
      start[next] = prevAt;
      len[next] = prevLen + 1;
      next++;
    }
    previous = code;
    prevAt = at;
    prevLen = n;
    o += n;
    if (next >= (1 << bits) - 1 && bits < 12) bits++;
  }
  return { data: out, got: Math.min(o, size) };
}

/** A strip's JPEG data with the shared tables put back, and a mark that says whether the colours are RGB. */
function wholeJpeg(d: Uint8Array, shared: number[] | undefined, photometric: number): Uint8Array {
  const tables = shared && shared.length > 4 ? Uint8Array.from(shared.slice(2, shared[shared.length - 1] === 0xd9 ? -2 : undefined)) : new Uint8Array(0);
  const rgb = photometric === 2 ? Uint8Array.from([0xff, 0xee, 0, 14, 0x41, 0x64, 0x6f, 0x62, 0x65, 0, 100, 0, 0, 0, 0, 0]) : new Uint8Array(0);
  const out = new Uint8Array(2 + tables.length + rgb.length + d.length - 2);
  out.set([0xff, 0xd8]);
  out.set(tables, 2);
  out.set(rgb, 2 + tables.length);
  out.set(d.subarray(2), 2 + tables.length + rgb.length);
  return out;
}

/** Writes a TIFF of one or more pages. Pages are compressed as they are added, so only one needs to be in memory at a time. */
export class TiffWriter {
  private parts: Uint8Array[] = [Uint8Array.from([0x49, 0x49, 42, 0, 0, 0, 0, 0])];
  private size = 8;
  /** Where the place of the next page is written: a part and an offset in it. */
  private link: [Uint8Array, number] = [this.parts[0] as Uint8Array, 4];
  pages = 0;

  private add(part: Uint8Array): number {
    const at = this.size;
    this.parts.push(part);
    this.size += part.length;
    if (this.size % 2 === 1) {
      this.parts.push(new Uint8Array(1));
      this.size++;
    }
    if (this.size > 0xf0000000) throw new Error('The TIFF file would be larger than TIFF allows (4 GB). Use fewer pages or a lower resolution.');
    return at;
  }

  /** Adds a page from RGBA samples that are not see-through. Pages without colour are stored in grey. */
  async addPage(rgba: Uint8Array | Uint8ClampedArray, width: number, height: number, dpi: number): Promise<void> {
    let grey = true;
    for (let i = 0; i < width * height * 4 && grey; i += 4) grey = rgba[i] === rgba[i + 1] && rgba[i] === rgba[i + 2];
    const spp = grey ? 1 : 3;
    const perStrip = Math.max(1, Math.min(height, Math.floor(1_000_000 / (width * spp))));
    const offsets: number[] = [];
    const lengths: number[] = [];
    for (let y0 = 0; y0 < height; y0 += perStrip) {
      const rows = Math.min(perStrip, height - y0);
      const strip = new Uint8Array(rows * width * spp);
      for (let y = 0, o = 0; y < rows; y++) {
        let i = (y0 + y) * width * 4;
        for (let x = 0; x < width; x++, i += 4) for (let c = 0; c < spp; c++, o++) strip[o] = (rgba[i + c] as number) - (x > 0 ? (rgba[i + c - 4] as number) : 0);
      }
      const data = await deflate(strip);
      offsets.push(this.add(data));
      lengths.push(data.length);
    }
    const u32s = (v: number[]): Uint8Array => {
      const b = new Uint8Array(v.length * 4);
      const w = new DataView(b.buffer);
      v.forEach((x, i) => w.setUint32(i * 4, x, true));
      return b;
    };
    const software = new TextEncoder().encode('Paperwright\0');
    const res = this.add(u32s([Math.round(dpi * 100), 100]));
    const tags: Array<[tag: number, type: 2 | 3 | 4 | 5, count: number, value: number]> = [
      [254, 4, 1, 2],
      [256, 4, 1, width],
      [257, 4, 1, height],
      [258, 3, spp, grey ? 8 : this.add(Uint8Array.from([8, 0, 8, 0, 8, 0]))],
      [259, 3, 1, 8],
      [262, 3, 1, grey ? 1 : 2],
      [273, 4, offsets.length, offsets.length === 1 ? (offsets[0] as number) : this.add(u32s(offsets))],
      [277, 3, 1, spp],
      [278, 4, 1, perStrip],
      [279, 4, lengths.length, lengths.length === 1 ? (lengths[0] as number) : this.add(u32s(lengths))],
      [282, 5, 1, res],
      [283, 5, 1, res],
      [284, 3, 1, 1],
      [296, 3, 1, 2],
      [305, 2, software.length, this.add(software)],
      [317, 3, 1, 2],
    ];
    const dir = new Uint8Array(2 + tags.length * 12 + 4);
    const w = new DataView(dir.buffer);
    w.setUint16(0, tags.length, true);
    tags.forEach(([tag, type, count, value], i) => {
      const e = 2 + i * 12;
      w.setUint16(e, tag, true);
      w.setUint16(e + 2, type, true);
      w.setUint32(e + 4, count, true);
      if (type === 3 && count === 1) w.setUint16(e + 8, value, true);
      else w.setUint32(e + 8, value, true);
    });
    const at = this.add(dir);
    new DataView(this.link[0].buffer).setUint32(this.link[1], at, true);
    this.link = [dir, dir.length - 4];
    this.pages++;
  }

  finish(): Uint8Array {
    if (this.pages === 0) throw new Error('A TIFF file needs at least one page.');
    const out = new Uint8Array(this.size);
    let o = 0;
    for (const p of this.parts) (out.set(p, o), (o += p.length));
    return out;
  }
}
