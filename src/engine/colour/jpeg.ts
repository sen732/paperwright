/**
 * A baseline / extended-sequential JPEG decoder (8-bit, Huffman, restart intervals, any sampling factors, 1 to 4 components).
 * Progressive, lossless, arithmetic-coded and 12-bit files are refused (null), never decoded wrongly. Chroma is upsampled by
 * bilinear interpolation at co-sited positions, the IDCT is a floating-point separable one.
 * Output is the file's samples as stored (after the YCbCr step where it applies), interleaved, `components` bytes per pixel.
 */

export interface DecodedJpeg {
  width: number;
  height: number;
  components: number;
  /** Interleaved samples. For 3 components in YCbCr this is already RGB. For 4 components Adobe inverted CMYK is NOT undone here. */
  data: Uint8Array;
  /** The Adobe APP14 transform flag, or -1 when the marker is absent. */
  adobe: number;
}

interface Huff {
  /** lookup by code length: maxcode / valptr / mincode */
  maxcode: Int32Array;
  mincode: Int32Array;
  valptr: Int32Array;
  values: Uint8Array;
}

const ZIGZAG = Uint8Array.from([0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63]);

function buildHuff(counts: Uint8Array, values: Uint8Array): Huff {
  const maxcode = new Int32Array(18).fill(-1);
  const mincode = new Int32Array(17);
  const valptr = new Int32Array(17);
  let code = 0;
  let k = 0;
  for (let l = 1; l <= 16; l++) {
    valptr[l] = k;
    mincode[l] = code;
    code += counts[l - 1] as number;
    k += counts[l - 1] as number;
    maxcode[l] = (counts[l - 1] as number) > 0 ? code - 1 : -1;
    code <<= 1;
  }
  return { maxcode, mincode, valptr, values };
}

// precomputed cosine table for the separable IDCT
const COS = new Float64Array(64);
for (let x = 0; x < 8; x++) for (let u = 0; u < 8; u++) COS[x * 8 + u] = (u === 0 ? Math.SQRT1_2 : 1) * Math.cos(((2 * x + 1) * u * Math.PI) / 16) * 0.5;

const TMP = new Float64Array(64);

function idct(block: Float64Array, out: Float64Array): void {
  // most high frequencies are zero: only the part of the block that holds something is added up
  const tmp = TMP.fill(0);
  let rows = 0;
  for (let y = 0; y < 8; y++) {
    let last = 7;
    while (last >= 0 && block[y * 8 + last] === 0) last--;
    if (last < 0) continue;
    rows = y + 1;
    for (let x = 0; x < 8; x++) {
      let s = 0;
      for (let u = 0; u <= last; u++) s += (COS[x * 8 + u] as number) * (block[y * 8 + u] as number);
      tmp[y * 8 + x] = s;
    }
  }
  for (let x = 0; x < 8; x++) {
    for (let y = 0; y < 8; y++) {
      let s = 0;
      for (let v = 0; v < rows; v++) s += (COS[y * 8 + v] as number) * (tmp[v * 8 + x] as number);
      out[y * 8 + x] = s + 128;
    }
  }
}

interface Comp {
  id: number;
  h: number;
  v: number;
  tq: number;
  dc: number;
  ac: number;
  /** blocks per line / column, padded to whole MCUs */
  bw: number;
  bh: number;
  plane: Uint8Array;
  coef: Int16Array;
  pw: number;
  ph: number;
  pred: number;
}

export function decodeJpeg(data: Uint8Array, maxPixels = 64_000_000): DecodedJpeg | null {
  try {
    return decode(data, maxPixels);
  } catch {
    return null;
  }
}

function decode(data: Uint8Array, maxPixels: number): DecodedJpeg | null {
  let pos = 0;
  if (data[0] !== 0xff || data[1] !== 0xd8) return null;
  pos = 2;
  const qt: Array<Uint16Array | undefined> = [];
  const dcTables: Array<Huff | undefined> = [];
  const acTables: Array<Huff | undefined> = [];
  let comps: Comp[] = [];
  let width = 0;
  let height = 0;
  let restart = 0;
  let adobe = -1;
  let hmax = 1;
  let vmax = 1;
  let scanned = false;
  let progressive = false;
  const u16 = (p: number): number => ((data[p] as number) << 8) | (data[p + 1] as number);
  while (pos < data.length) {
    if (data[pos] !== 0xff) {
      pos++;
      continue;
    }
    const marker = data[pos + 1] as number;
    pos += 2;
    if (marker === 0xff) {
      pos--;
      continue;
    }
    if (marker === 0xd9) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0) continue;
    const len = u16(pos);
    const end = pos + len;
    if (end > data.length) return null;
    const body = pos + 2;
    switch (marker) {
      case 0xdb: {
        let p = body;
        while (p < end) {
          const pq = (data[p] as number) >> 4;
          const tq = (data[p] as number) & 15;
          p++;
          const t = new Uint16Array(64);
          for (let i = 0; i < 64; i++) {
            t[ZIGZAG[i] as number] = pq ? u16(p) : (data[p] as number);
            p += pq ? 2 : 1;
          }
          qt[tq] = t;
        }
        break;
      }
      case 0xc4: {
        let p = body;
        while (p < end) {
          const tc = (data[p] as number) >> 4;
          const th = (data[p] as number) & 15;
          p++;
          const counts = data.subarray(p, p + 16);
          p += 16;
          const total = counts.reduce((a, b) => a + b, 0);
          const table = buildHuff(counts, data.subarray(p, p + total));
          p += total;
          (tc === 0 ? dcTables : acTables)[th] = table;
        }
        break;
      }
      case 0xdd:
        restart = u16(body);
        break;
      case 0xee:
        if (len >= 14 && String.fromCharCode(...data.subarray(body, body + 5)) === 'Adobe') adobe = data[body + 11] as number;
        break;
      case 0xc2:
      case 0xc0:
      case 0xc1: {
        if (marker === 0xc2) progressive = true;
        if (data[body] !== 8) return null;
        height = u16(body + 1);
        width = u16(body + 3);
        const n = data[body + 5] as number;
        if (width < 1 || height < 1 || width * height > maxPixels || n < 1 || n > 4) return null;
        comps = [];
        for (let i = 0; i < n; i++) {
          const p = body + 6 + i * 3;
          const hv = data[p + 1] as number;
          comps.push({ id: data[p] as number, h: hv >> 4, v: hv & 15, tq: data[p + 2] as number, dc: 0, ac: 0, bw: 0, bh: 0, plane: new Uint8Array(0), coef: new Int16Array(0), pw: 0, ph: 0, pred: 0 });
        }
        if (comps.some((c) => c.h < 1 || c.h > 4 || c.v < 1 || c.v > 4)) return null;
        hmax = Math.max(...comps.map((c) => c.h));
        vmax = Math.max(...comps.map((c) => c.v));
        break;
      }
      case 0xc3:
      case 0xc5:
      case 0xc6:
      case 0xc7:
      case 0xc9:
      case 0xca:
      case 0xcb:
      case 0xcd:
      case 0xce:
      case 0xcf:
        return null; // progressive, lossless, arithmetic, hierarchical
      case 0xda: {
        if (comps.length === 0) return null;
        const ns = data[body] as number;
        const mcuW = 8 * hmax;
        const mcuH = 8 * vmax;
        const mx = Math.ceil(width / mcuW);
        const my = Math.ceil(height / mcuH);
        const alloc = (): void => {
          for (const c of comps) {
            if (c.pw > 0) continue;
            c.bw = mx * c.h;
            c.bh = my * c.v;
            c.pw = c.bw * 8;
            c.ph = c.bh * 8;
            c.plane = new Uint8Array(c.pw * c.ph);
            if (progressive) c.coef = new Int16Array(c.bw * c.bh * 64);
          }
        };
        const inScan: Comp[] = [];
        for (let i = 0; i < ns; i++) {
          const cid = data[body + 1 + i * 2] as number;
          const c = comps.find((x) => x.id === cid);
          if (!c) return null;
          const t = data[body + 2 + i * 2] as number;
          c.dc = t >> 4;
          c.ac = t & 15;
          inScan.push(c);
        }
        alloc();
        pos = end;
        if (progressive) {
          const ss = data[body + 1 + ns * 2] as number;
          const se = data[body + 2 + ns * 2] as number;
          const ahal = data[body + 3 + ns * 2] as number;
          pos = progressiveScan(data, pos, inScan, comps, { width, height, hmax, vmax, mx, my, restart, ss, se, ah: ahal >> 4, al: ahal & 15 }, dcTables, acTables);
          scanned = true;
          continue;
        }
        if (scanned) return null; // a second scan of a sequential file means separate (non-interleaved) scans
        scanned = true;
        if (ns !== comps.length) return null;
        pos = scan(data, pos, comps, mx, my, restart, qt, dcTables, acTables);
        continue;
      }
      default:
        break;
    }
    pos = end;
  }
  if (!scanned) return null;
  if (progressive) {
    const block = new Float64Array(64);
    const px = new Float64Array(64);
    for (const c of comps) {
      const q = qt[c.tq];
      if (!q) return null;
      for (let by = 0; by < c.bh; by++) {
        for (let bx = 0; bx < c.bw; bx++) {
          const base = (by * c.bw + bx) * 64;
          for (let i = 0; i < 64; i++) block[i] = (c.coef[base + i] as number) * (q[i] as number);
          idct(block, px);
          for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) c.plane[(by * 8 + y) * c.pw + bx * 8 + x] = Math.min(255, Math.max(0, Math.round(px[y * 8 + x] as number)));
        }
      }
    }
  }
  const n = comps.length;
  const out = new Uint8Array(width * height * n);
  for (let ci = 0; ci < n; ci++) {
    const c = comps[ci] as Comp;
    const sx = c.h / hmax;
    const sy = c.v / vmax;
    const cw = Math.ceil(width * sx);
    const ch = Math.ceil(height * sy);
    for (let y = 0; y < height; y++) {
      // sample positions are the centres of the upsampled pixels, as libjpeg's fancy upsampling does
      const fy = Math.min(Math.max((y + 0.5) * sy - 0.5, 0), ch - 1);
      const y0 = Math.floor(fy);
      const y1 = Math.min(y0 + 1, ch - 1);
      const wy = fy - y0;
      for (let x = 0; x < width; x++) {
        let v: number;
        if (sx === 1 && sy === 1) v = c.plane[y * c.pw + x] as number;
        else {
          const fx = Math.min(Math.max((x + 0.5) * sx - 0.5, 0), cw - 1);
          const x0 = Math.floor(fx);
          const x1 = Math.min(x0 + 1, cw - 1);
          const wx = fx - x0;
          const a = (c.plane[y0 * c.pw + x0] as number) * (1 - wx) + (c.plane[y0 * c.pw + x1] as number) * wx;
          const b = (c.plane[y1 * c.pw + x0] as number) * (1 - wx) + (c.plane[y1 * c.pw + x1] as number) * wx;
          v = Math.round(a * (1 - wy) + b * wy);
        }
        out[(y * width + x) * n + ci] = v;
      }
    }
  }
  const ycc = n === 3 ? adobe !== 0 && !(comps[0]!.id === 0x52 && comps[1]!.id === 0x47 && comps[2]!.id === 0x42) : n === 4 ? adobe === 2 : false;
  if (ycc) {
    for (let i = 0; i < width * height; i++) {
      const o = i * n;
      const Y = out[o] as number;
      const cb = (out[o + 1] as number) - 128;
      const cr = (out[o + 2] as number) - 128;
      const r = Y + 1.402 * cr;
      const g = Y - 0.344136 * cb - 0.714136 * cr;
      const b = Y + 1.772 * cb;
      out[o] = Math.min(255, Math.max(0, Math.round(r)));
      out[o + 1] = Math.min(255, Math.max(0, Math.round(g)));
      out[o + 2] = Math.min(255, Math.max(0, Math.round(b)));
    }
  }
  return { width, height, components: n, data: out, adobe };
}

function scan(data: Uint8Array, start: number, comps: Comp[], mx: number, my: number, restart: number, qt: Array<Uint16Array | undefined>, dcT: Array<Huff | undefined>, acT: Array<Huff | undefined>): number {
  let pos = start;
  let bitBuf = 0;
  let bitCnt = 0;
  let hitMarker = false;
  const readBit = (): number => {
    if (bitCnt === 0) {
      let b = 0;
      if (pos >= data.length && !hitMarker) throw new Error('truncated');
      if (hitMarker) b = 0;
      else {
        b = data[pos++] as number;
        if (b === 0xff) {
          const nx = data[pos] as number;
          if (nx === 0) pos++;
          else {
            hitMarker = true;
            pos--; // leave the marker for the caller
            b = 0;
          }
        }
      }
      bitBuf = b;
      bitCnt = 8;
    }
    bitCnt--;
    return (bitBuf >> bitCnt) & 1;
  };
  const receive = (n: number): number => {
    let v = 0;
    for (let i = 0; i < n; i++) v = (v << 1) | readBit();
    return v;
  };
  const extend = (v: number, n: number): number => (n === 0 ? 0 : v < 1 << (n - 1) ? v - (1 << n) + 1 : v);
  const decodeHuff = (h: Huff): number => {
    let code = 0;
    for (let l = 1; l <= 16; l++) {
      code = (code << 1) | readBit();
      if ((h.maxcode[l] as number) >= 0 && code <= (h.maxcode[l] as number) && code >= (h.mincode[l] as number)) return h.values[(h.valptr[l] as number) + code - (h.mincode[l] as number)] as number;
    }
    throw new Error('bad huffman code');
  };
  const block = new Float64Array(64);
  const px = new Float64Array(64);
  let count = 0;
  const total = mx * my;
  for (let m = 0; m < total; m++) {
    if (restart && count === restart) {
      // align, then find RSTn
      bitCnt = 0;
      hitMarker = false;
      while (pos < data.length - 1 && !(data[pos] === 0xff && (data[pos + 1] as number) >= 0xd0 && (data[pos + 1] as number) <= 0xd7)) pos++;
      pos += 2;
      for (const c of comps) c.pred = 0;
      count = 0;
    }
    const mrow = Math.floor(m / mx);
    const mcol = m % mx;
    for (const c of comps) {
      const q = qt[c.tq];
      const dct = dcT[c.dc];
      const act = acT[c.ac];
      if (!q || !dct || !act) throw new Error('missing table');
      for (let by = 0; by < c.v; by++) {
        for (let bx = 0; bx < c.h; bx++) {
          block.fill(0);
          const t = decodeHuff(dct);
          c.pred += extend(receive(t), t);
          block[0] = c.pred * (q[0] as number);
          for (let k = 1; k < 64; ) {
            const rs = decodeHuff(act);
            const s = rs & 15;
            const r = rs >> 4;
            if (s === 0) {
              if (r === 15) {
                k += 16;
                continue;
              }
              break;
            }
            k += r;
            if (k > 63) break;
            const z = ZIGZAG[k] as number;
            block[z] = extend(receive(s), s) * (q[z] as number);
            k++;
          }
          idct(block, px);
          const x0 = (mcol * c.h + bx) * 8;
          const y0 = (mrow * c.v + by) * 8;
          for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) c.plane[(y0 + y) * c.pw + x0 + x] = Math.min(255, Math.max(0, Math.round(px[y * 8 + x] as number)));
        }
      }
    }
    count++;
  }
  // skip to the next marker
  while (pos < data.length - 1 && !(data[pos] === 0xff && data[pos + 1] !== 0 && !((data[pos + 1] as number) >= 0xd0 && (data[pos + 1] as number) <= 0xd7))) pos++;
  return pos;
}

interface ProgParams {
  width: number;
  height: number;
  hmax: number;
  vmax: number;
  mx: number;
  my: number;
  restart: number;
  ss: number;
  se: number;
  ah: number;
  al: number;
}

/** One scan of a progressive file: spectral selection and successive approximation, added into the components' coefficient arrays (natural order). */
function progressiveScan(data: Uint8Array, start: number, inScan: Comp[], all: Comp[], p: ProgParams, dcT: Array<Huff | undefined>, acT: Array<Huff | undefined>): number {
  void all;
  let pos = start;
  let bitBuf = 0;
  let bitCnt = 0;
  let hitMarker = false;
  let eobrun = 0;
  const readBit = (): number => {
    if (bitCnt === 0) {
      let b = 0;
      if (pos >= data.length && !hitMarker) throw new Error('truncated');
      if (!hitMarker) {
        b = data[pos++] as number;
        if (b === 0xff) {
          if (data[pos] === 0) pos++;
          else {
            hitMarker = true;
            pos--;
            b = 0;
          }
        }
      }
      bitBuf = b;
      bitCnt = 8;
    }
    bitCnt--;
    return (bitBuf >> bitCnt) & 1;
  };
  const receive = (n: number): number => {
    let v = 0;
    for (let i = 0; i < n; i++) v = (v << 1) | readBit();
    return v;
  };
  const extend = (v: number, n: number): number => (n === 0 ? 0 : v < 1 << (n - 1) ? v - (1 << n) + 1 : v);
  const decodeHuff = (h: Huff): number => {
    let code = 0;
    for (let l = 1; l <= 16; l++) {
      code = (code << 1) | readBit();
      if ((h.maxcode[l] as number) >= 0 && code <= (h.maxcode[l] as number) && code >= (h.mincode[l] as number)) return h.values[(h.valptr[l] as number) + code - (h.mincode[l] as number)] as number;
    }
    throw new Error('bad huffman code');
  };
  const { ss, se, ah, al } = p;
  const dcScan = ss === 0;
  if (dcScan ? se !== 0 : inScan.length !== 1 || se < ss || se > 63) throw new Error('bad scan parameters');
  const decodeBlock = (c: Comp, base: number): void => {
    const co = c.coef;
    if (dcScan) {
      if (ah === 0) {
        const dct = dcT[c.dc];
        if (!dct) throw new Error('missing table');
        const t = decodeHuff(dct);
        c.pred += extend(receive(t), t);
        co[base] = c.pred * (1 << al);
      } else if (readBit()) co[base] = (co[base] as number) | (1 << al);
      return;
    }
    const act = acT[c.ac];
    if (!act) throw new Error('missing table');
    if (ah === 0) {
      if (eobrun > 0) {
        eobrun--;
        return;
      }
      for (let k = ss; k <= se; ) {
        const rs = decodeHuff(act);
        const s = rs & 15;
        const r = rs >> 4;
        if (s === 0) {
          if (r < 15) {
            eobrun = (1 << r) - 1 + (r ? receive(r) : 0);
            break;
          }
          k += 16;
          continue;
        }
        k += r;
        if (k > 63) break;
        co[base + (ZIGZAG[k] as number)] = extend(receive(s), s) * (1 << al);
        k++;
      }
      return;
    }
    // refinement
    const p1 = 1 << al;
    const m1 = -1 << al;
    let k = ss;
    if (eobrun === 0) {
      for (; k <= se; k++) {
        const rs = decodeHuff(act);
        let s = rs & 15;
        let r = rs >> 4;
        if (s) s = readBit() ? p1 : m1;
        else if (r !== 15) {
          eobrun = 1 << r;
          if (r) eobrun += receive(r);
          break;
        }
        do {
          const z = base + (ZIGZAG[k] as number);
          const cv = co[z] as number;
          if (cv !== 0) {
            if (readBit() && (cv & p1) === 0) co[z] = cv >= 0 ? cv + p1 : cv + m1;
          } else if (--r < 0) break;
          k++;
        } while (k <= se);
        if (s && k <= se) co[base + (ZIGZAG[k] as number)] = s;
      }
    }
    if (eobrun > 0) {
      for (; k <= se; k++) {
        const z = base + (ZIGZAG[k] as number);
        const cv = co[z] as number;
        if (cv !== 0 && readBit() && (cv & p1) === 0) co[z] = cv >= 0 ? cv + p1 : cv + m1;
      }
      eobrun--;
    }
  };
  const resetAtRestart = (): void => {
    bitCnt = 0;
    hitMarker = false;
    while (pos < data.length - 1 && !(data[pos] === 0xff && (data[pos + 1] as number) >= 0xd0 && (data[pos + 1] as number) <= 0xd7)) pos++;
    pos += 2;
    for (const c of inScan) c.pred = 0;
    eobrun = 0;
  };
  for (const c of inScan) c.pred = 0;
  let count = 0;
  if (inScan.length > 1 || dcScan) {
    // interleaved MCUs (DC scans may hold one or several components)
    const single = inScan.length === 1;
    const c0 = inScan[0] as Comp;
    const bw = single ? Math.ceil(Math.ceil((p.width * c0.h) / p.hmax) / 8) : 0;
    const bh = single ? Math.ceil(Math.ceil((p.height * c0.v) / p.vmax) / 8) : 0;
    const total = single ? bw * bh : p.mx * p.my;
    for (let m = 0; m < total; m++) {
      if (p.restart && count === p.restart) {
        resetAtRestart();
        count = 0;
      }
      if (single) decodeBlock(c0, ((Math.floor(m / bw)) * c0.bw + (m % bw)) * 64);
      else {
        const mrow = Math.floor(m / p.mx);
        const mcol = m % p.mx;
        for (const c of inScan) for (let by = 0; by < c.v; by++) for (let bx = 0; bx < c.h; bx++) decodeBlock(c, ((mrow * c.v + by) * c.bw + mcol * c.h + bx) * 64);
      }
      count++;
    }
  } else {
    const c = inScan[0] as Comp;
    const bw = Math.ceil(Math.ceil((p.width * c.h) / p.hmax) / 8);
    const bh = Math.ceil(Math.ceil((p.height * c.v) / p.vmax) / 8);
    for (let m = 0; m < bw * bh; m++) {
      if (p.restart && count === p.restart) {
        resetAtRestart();
        count = 0;
      }
      decodeBlock(c, (Math.floor(m / bw) * c.bw + (m % bw)) * 64);
      count++;
    }
  }
  while (pos < data.length - 1 && !(data[pos] === 0xff && data[pos + 1] !== 0 && !((data[pos + 1] as number) >= 0xd0 && (data[pos + 1] as number) <= 0xd7))) pos++;
  return pos;
}
