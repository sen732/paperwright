/**
 * A baseline JPEG encoder: 8-bit samples of 1, 3 or 4 components, quality 1 to 100 on the usual (IJG) scale, and Huffman tables made
 * for the picture itself, which makes the file 5 to 10 % smaller than the standard tables do. Three components are stored as YCbCr with colour
 * at half resolution below quality 90 (4:2:0) and full resolution from there on; one and four components are stored as they are.
 */

const ZIGZAG = Uint8Array.from([0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63]);
const LUMA = [16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62, 18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99];
const CHROMA = [17, 18, 24, 47, 99, 99, 99, 99, 18, 21, 26, 66, 99, 99, 99, 99, 24, 26, 56, 99, 99, 99, 99, 99, 47, 66, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99];

function quantTable(base: readonly number[], quality: number): Uint8Array {
  const q = Math.min(100, Math.max(1, Math.round(quality)));
  const scale = q < 50 ? 5000 / q : 200 - 2 * q;
  return Uint8Array.from(base, (v) => Math.min(255, Math.max(1, Math.floor((v * scale + 50) / 100))));
}

/** The quality a JPEG was stored at, judged by its first (brightness) quantization table; null when it cannot be told. */
export function estimateJpegQuality(jpeg: Uint8Array): number | null {
  for (let p = 2; p + 4 < jpeg.length && jpeg[p] === 0xff; ) {
    const marker = jpeg[p + 1]!;
    const length = (jpeg[p + 2]! << 8) | jpeg[p + 3]!;
    if (marker === 0xda || length < 2) return null;
    if (marker === 0xdb && jpeg[p + 4] === 0 && p + 5 + 64 <= jpeg.length) {
      let sum = 0;
      for (let i = 0; i < 64; i++) sum += jpeg[p + 5 + i]!;
      const scale = (sum / LUMA.reduce((a, b) => a + b, 0)) * 100;
      return Math.round(scale <= 100 ? (200 - scale) / 2 : 5000 / scale);
    }
    p += 2 + length;
  }
  return null;
}

// scale factors of the AAN transform, folded into the division by the quantization table
const AAN = [1, 1.387039845, 1.306562965, 1.175875602, 1, 0.785694958, 0.5411961, 0.275899379];

/** One pass of the AAN forward DCT over eight values `step` apart. */
function dct8(d: Float32Array, p: number, step: number): void {
  const [a, b, c, e, f, g, h, i] = [d[p]!, d[p + step]!, d[p + 2 * step]!, d[p + 3 * step]!, d[p + 4 * step]!, d[p + 5 * step]!, d[p + 6 * step]!, d[p + 7 * step]!];
  const t0 = a + i;
  const t7 = a - i;
  const t1 = b + h;
  const t6 = b - h;
  const t2 = c + g;
  const t5 = c - g;
  const t3 = e + f;
  const t4 = e - f;
  const t10 = t0 + t3;
  const t13 = t0 - t3;
  const t11 = t1 + t2;
  const t12 = t1 - t2;
  d[p] = t10 + t11;
  d[p + 4 * step] = t10 - t11;
  const z1 = (t12 + t13) * 0.707106781;
  d[p + 2 * step] = t13 + z1;
  d[p + 6 * step] = t13 - z1;
  const u10 = t4 + t5;
  const u11 = t5 + t6;
  const u12 = t6 + t7;
  const z5 = (u10 - u12) * 0.382683433;
  const z2 = 0.5411961 * u10 + z5;
  const z4 = 1.306562965 * u12 + z5;
  const z3 = u11 * 0.707106781;
  const z11 = t7 + z3;
  const z13 = t7 - z3;
  d[p + 5 * step] = z13 + z2;
  d[p + 3 * step] = z13 - z2;
  d[p + step] = z11 + z4;
  d[p + 7 * step] = z11 - z4;
}

interface Plane {
  h: number;
  v: number;
  /** Quantized coefficients in zigzag order, block after block, `perLine` blocks in a row (padded to whole units). */
  coefficients: Int16Array;
  perLine: number;
  table: 0 | 1;
}

function transform(samples: Uint8Array, width: number, height: number, bw: number, bh: number, quant: Uint8Array): Int16Array {
  const out = new Int16Array(bw * bh * 64);
  const block = new Float32Array(64);
  const divide = new Float32Array(64);
  for (let i = 0; i < 64; i++) divide[i] = 1 / (quant[i]! * AAN[i >> 3]! * AAN[i & 7]! * 8);
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      for (let y = 0; y < 8; y++) {
        const row = Math.min(height - 1, by * 8 + y) * width;
        for (let x = 0; x < 8; x++) block[y * 8 + x] = samples[row + Math.min(width - 1, bx * 8 + x)]! - 128;
      }
      for (let y = 0; y < 8; y++) dct8(block, y * 8, 1);
      for (let x = 0; x < 8; x++) dct8(block, x, 8);
      const at = (by * bw + bx) * 64;
      for (let i = 0; i < 64; i++) {
        const from = ZIGZAG[i]!;
        out[at + i] = Math.round(block[from]! * divide[from]!);
      }
    }
  }
  return out;
}

/** Averages 2 x 2 samples into one. */
function halve(samples: Uint8Array, width: number, height: number): Uint8Array {
  const w = (width + 1) >> 1;
  const h = (height + 1) >> 1;
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const a = 2 * y * width;
    const b = Math.min(height - 1, 2 * y + 1) * width;
    for (let x = 0; x < w; x++) {
      const l = 2 * x;
      const r = Math.min(width - 1, l + 1);
      out[y * w + x] = (samples[a + l]! + samples[a + r]! + samples[b + l]! + samples[b + r]! + 2) >> 2;
    }
  }
  return out;
}

interface HuffmanTable {
  counts: Uint8Array;
  values: number[];
  code: Uint16Array;
  size: Uint8Array;
}

/** The best code of at most 16 bits for these symbol frequencies (ITU T.81, Annex K.2). */
function huffman(frequencies: Uint32Array): HuffmanTable {
  const freq = new Float64Array(257);
  for (let i = 0; i < 256; i++) freq[i] = frequencies[i]!;
  freq[256] = 1; // reserves the code of all ones, which is not allowed
  const length = new Uint8Array(257);
  const next = new Int16Array(257).fill(-1);
  for (;;) {
    let a = -1;
    let b = -1;
    for (let i = 0; i <= 256; i++) if (freq[i]! > 0 && (a < 0 || freq[i]! <= freq[a]!)) a = i;
    for (let i = 0; i <= 256; i++) if (freq[i]! > 0 && i !== a && (b < 0 || freq[i]! <= freq[b]!)) b = i;
    if (b < 0) break;
    freq[a] = freq[a]! + freq[b]!;
    freq[b] = 0;
    let n = a;
    for (length[n]!++; next[n]! >= 0; length[n]!++) n = next[n]!;
    next[n] = b;
    for (n = b, length[n]!++; next[n]! >= 0; length[n]!++) n = next[n]!;
  }
  const bits = new Int32Array(258);
  for (const l of length) if (l > 0) bits[l]!++;
  for (let i = 257; i > 16; i--) {
    while (bits[i]! > 0) {
      let j = i - 2;
      while (bits[j] === 0) j--;
      bits[i]! -= 2;
      bits[i - 1]!++;
      bits[j + 1]! += 2;
      bits[j]!--;
    }
  }
  let last = 16;
  while (last > 0 && bits[last] === 0) last--;
  bits[last]!--; // the reserved code
  const counts = Uint8Array.from({ length: 16 }, (_, i) => bits[i + 1]!);
  const values: number[] = [];
  for (let l = 1; l <= 256; l++) for (let v = 0; v < 256; v++) if (length[v] === l) values.push(v);
  const code = new Uint16Array(256);
  const size = new Uint8Array(256);
  let c = 0;
  let k = 0;
  for (let l = 1; l <= 16; l++) {
    for (let i = 0; i < counts[l - 1]!; i++) {
      const v = values[k++]!;
      code[v] = c++;
      size[v] = l;
    }
    c <<= 1;
  }
  return { counts, values, code, size };
}

const bitLength = (v: number): number => 32 - Math.clz32(v < 0 ? -v : v);

/** Calls `dc` and `ac` for every symbol of a block, in file order. */
function symbols(c: Int16Array, at: number, difference: number, dc: (size: number, value: number) => void, ac: (symbol: number, size: number, value: number) => void): void {
  dc(bitLength(difference), difference);
  let run = 0;
  for (let i = 1; i < 64; i++) {
    const v = c[at + i]!;
    if (v === 0) {
      run++;
      continue;
    }
    for (; run > 15; run -= 16) ac(0xf0, 0, 0);
    const size = bitLength(v);
    ac((run << 4) | size, size, v);
    run = 0;
  }
  if (run > 0) ac(0, 0, 0);
}

class Bytes {
  private data = new Uint8Array(65536);
  length = 0;
  private bits = 0;
  private count = 0;

  byte(v: number): void {
    if (this.length === this.data.length) {
      const larger = new Uint8Array(this.data.length * 2);
      larger.set(this.data);
      this.data = larger;
    }
    this.data[this.length++] = v;
  }

  marker(code: number, body: readonly number[]): void {
    const n = body.length + 2;
    for (const v of [0xff, code, n >> 8, n & 255, ...body]) this.byte(v);
  }

  put(value: number, size: number): void {
    // at most 7 bits wait and at most 16 are added, so this stays within 32
    this.bits = (this.bits << size) | (value & ((1 << size) - 1));
    this.count += size;
    while (this.count >= 8) {
      const v = (this.bits >>> (this.count - 8)) & 255;
      this.byte(v);
      if (v === 255) this.byte(0);
      this.count -= 8;
    }
    this.bits &= (1 << this.count) - 1;
  }

  flush(): void {
    if (this.count > 0) this.put(127, 8 - this.count);
  }

  result(): Uint8Array {
    return this.data.slice(0, this.length);
  }
}

/** `data` holds interleaved samples. Three components are taken as RGB (or anything RGB-like). */
export function encodeJpeg(data: Uint8Array, width: number, height: number, components: 1 | 3 | 4, quality: number, adobe = false): Uint8Array {
  if (width < 1 || height < 1 || width > 65535 || height > 65535 || data.length < width * height * components) throw new RangeError('The picture cannot be stored as JPEG.');
  const pixels = width * height;
  const planes = Array.from({ length: components }, () => new Uint8Array(pixels));
  const tables = [quantTable(LUMA, quality), quantTable(CHROMA, quality)] as const;
  const half = components === 3 && quality < 90;
  if (components === 3) {
    const [y, cb, cr] = planes as [Uint8Array, Uint8Array, Uint8Array];
    for (let i = 0, p = 0; i < pixels; i++, p += 3) {
      const r = data[p]!;
      const g = data[p + 1]!;
      const b = data[p + 2]!;
      y[i] = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
      cb[i] = Math.min(255, Math.round(128 - 0.168735892 * r - 0.331264108 * g + 0.5 * b));
      cr[i] = Math.min(255, Math.round(128 + 0.5 * r - 0.418687589 * g - 0.081312411 * b));
    }
  } else {
    planes.forEach((plane, c) => {
      for (let i = 0, p = c; i < pixels; i++, p += components) plane[i] = data[p]!;
    });
  }
  const unit = half ? 16 : 8;
  const across = Math.ceil(width / unit);
  const down = Math.ceil(height / unit);
  const parts = planes.map((samples, c): Plane => {
    const f = half && c === 0 ? 2 : 1;
    const small = half && c > 0;
    const table = components === 3 && c > 0 ? 1 : 0;
    const plane = small ? halve(samples, width, height) : samples;
    const w = small ? (width + 1) >> 1 : width;
    const h = small ? (height + 1) >> 1 : height;
    return { h: f, v: f, perLine: across * f, table, coefficients: transform(plane, w, h, across * f, down * f, tables[table]) };
  });

  const scan = (visit: (plane: Plane, at: number, difference: number) => void): void => {
    const before = parts.map(() => 0);
    for (let my = 0; my < down; my++)
      for (let mx = 0; mx < across; mx++)
        parts.forEach((plane, c) => {
          for (let v = 0; v < plane.v; v++)
            for (let h = 0; h < plane.h; h++) {
              const at = ((my * plane.v + v) * plane.perLine + mx * plane.h + h) * 64;
              const dc = plane.coefficients[at]!;
              visit(plane, at, dc - before[c]!);
              before[c] = dc;
            }
        });
  };

  const frequencies = [0, 1].map(() => ({ dc: new Uint32Array(256), ac: new Uint32Array(256) }));
  scan((plane, at, difference) => {
    const f = frequencies[plane.table]!;
    symbols(plane.coefficients, at, difference, (size) => f.dc[size]!++, (symbol) => f.ac[symbol]!++);
  });
  const used = components === 3 ? 2 : 1;
  const codes = frequencies.slice(0, used).map((f) => ({ dc: huffman(f.dc), ac: huffman(f.ac) }));

  const out = new Bytes();
  out.byte(0xff);
  out.byte(0xd8);
  if (components === 4) {
    // the marker of Adobe's four-colour files, kept when the picture came with one: transform 0, stored as they are
    if (adobe) out.marker(0xee, [0x41, 0x64, 0x6f, 0x62, 0x65, 0, 100, 0, 0, 0, 0, 0]);
  } else out.marker(0xe0, [0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]);
  tables.slice(0, used).forEach((t, i) => out.marker(0xdb, [i, ...Array.from(ZIGZAG, (z) => t[z]!)]));
  out.marker(0xc0, [8, height >> 8, height & 255, width >> 8, width & 255, components, ...parts.flatMap((p, c) => [c + 1, (p.h << 4) | p.v, p.table])]);
  codes.forEach((t, i) => {
    out.marker(0xc4, [i, ...t.dc.counts, ...t.dc.values]);
    out.marker(0xc4, [0x10 | i, ...t.ac.counts, ...t.ac.values]);
  });
  out.marker(0xda, [components, ...parts.flatMap((p, c) => [c + 1, (p.table << 4) | p.table]), 0, 63, 0]);
  const extra = (value: number, size: number): void => {
    if (size > 0) out.put(value < 0 ? value - 1 : value, size);
  };
  scan((plane, at, difference) => {
    const t = codes[plane.table]!;
    symbols(
      plane.coefficients,
      at,
      difference,
      (size, value) => {
        out.put(t.dc.code[size]!, t.dc.size[size]!);
        extra(value, size);
      },
      (symbol, size, value) => {
        out.put(t.ac.code[symbol]!, t.ac.size[symbol]!);
        extra(value, size);
      },
    );
  });
  out.flush();
  out.byte(0xff);
  out.byte(0xd9);
  return out.result();
}
