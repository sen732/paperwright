/**
 * Safe preprocessing of the picture that is handed to the recognizer. Everything here works on a COPY of the page picture used only
 * for recognition: the page itself is never touched and keeps its original appearance and image quality. Every step that moves
 * pixels (turning, straightening) records how to map a position in the processed picture back to the original picture, so the
 * recognized words end up exactly where they are on the page.
 */

export interface GrayImage {
  width: number;
  height: number;
  /** 8-bit grey, row by row, 0 = black. */
  data: Uint8Array;
}

/** Maps a point of the processed picture to the original one: x' = a·x + b·y + e, y' = c·x + d·y + f. */
export interface Affine {
  a: number;
  b: number;
  c: number;
  d: number;
  e: number;
  f: number;
}

export const IDENTITY: Affine = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };

export function apply(m: Affine, x: number, y: number): { x: number; y: number } {
  return { x: m.a * x + m.b * y + m.e, y: m.c * x + m.d * y + m.f };
}

/** The map that does `first` and then `second`. */
export function compose(second: Affine, first: Affine): Affine {
  return {
    a: second.a * first.a + second.b * first.c,
    b: second.a * first.b + second.b * first.d,
    c: second.c * first.a + second.d * first.c,
    d: second.c * first.b + second.d * first.d,
    e: second.a * first.e + second.b * first.f + second.e,
    f: second.c * first.e + second.d * first.f + second.f,
  };
}

export function blankImage(width: number, height: number, value = 255): GrayImage {
  return { width, height, data: new Uint8Array(width * height).fill(value) };
}

/** Grey picture from RGBA pixels (as a canvas gives them), composited over white. */
export function fromRgba(rgba: Uint8ClampedArray | Uint8Array, width: number, height: number): GrayImage {
  const data = new Uint8Array(width * height);
  for (let i = 0, j = 0; i < data.length; i++, j += 4) {
    const a = (rgba[j + 3] as number) / 255;
    const y = 0.299 * (rgba[j] as number) + 0.587 * (rgba[j + 1] as number) + 0.114 * (rgba[j + 2] as number);
    data[i] = Math.round(y * a + 255 * (1 - a));
  }
  return { width, height, data };
}

export interface Stats {
  mean: number;
  std: number;
  /** Otsu threshold: darker is ink. */
  threshold: number;
  /** Fraction of pixels darker than the threshold. */
  ink: number;
  histogram: Uint32Array;
}

export function stats(img: GrayImage): Stats {
  const histogram = new Uint32Array(256);
  let sum = 0;
  for (const v of img.data) {
    histogram[v] = (histogram[v] as number) + 1;
    sum += v;
  }
  const n = img.data.length || 1;
  const mean = sum / n;
  let varSum = 0;
  for (let v = 0; v < 256; v++) varSum += (histogram[v] as number) * (v - mean) ** 2;
  // Otsu
  let sumB = 0;
  let wB = 0;
  let best = -1;
  let threshold = 127;
  for (let t = 0; t < 256; t++) {
    wB += histogram[t] as number;
    if (wB === 0) continue;
    const wF = n - wB;
    if (wF === 0) break;
    sumB += t * (histogram[t] as number);
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) ** 2;
    if (between > best) {
      best = between;
      threshold = t;
    }
  }
  let ink = 0;
  for (let v = 0; v <= threshold; v++) ink += histogram[v] as number;
  return { mean, std: Math.sqrt(varSum / n), threshold, ink: ink / n, histogram };
}

/** Stretches the grey range so the darkest 0.5% become black and the lightest 0.5% white. */
export function stretchContrast(img: GrayImage): GrayImage {
  const { histogram } = stats(img);
  const n = img.data.length;
  let lo = 0;
  let hi = 255;
  let acc = 0;
  for (let v = 0; v < 256; v++) {
    acc += histogram[v] as number;
    if (acc >= n * 0.005) {
      lo = v;
      break;
    }
  }
  acc = 0;
  for (let v = 255; v >= 0; v--) {
    acc += histogram[v] as number;
    if (acc >= n * 0.005) {
      hi = v;
      break;
    }
  }
  if (hi - lo < 16) return img;
  const lut = new Uint8Array(256);
  for (let v = 0; v < 256; v++) lut[v] = Math.max(0, Math.min(255, Math.round(((v - lo) * 255) / (hi - lo))));
  return { width: img.width, height: img.height, data: img.data.map((v) => lut[v] as number) };
}

/** Evens out uneven lighting and tinted or shadowed paper: each pixel is divided by the paper tone around it. */
export function normalizeBackground(img: GrayImage): GrayImage {
  const f = Math.max(4, Math.round(Math.min(img.width, img.height) / 60));
  const sw = Math.max(2, Math.ceil(img.width / f));
  const sh = Math.max(2, Math.ceil(img.height / f));
  // paper tone per cell: a high percentile (ink is dark, so the light tail is the paper)
  const cell = new Float32Array(sw * sh);
  const bin = new Uint32Array(256);
  for (let cy = 0; cy < sh; cy++) {
    for (let cx = 0; cx < sw; cx++) {
      bin.fill(0);
      let count = 0;
      for (let y = cy * f; y < Math.min(img.height, (cy + 1) * f); y++) {
        for (let x = cx * f; x < Math.min(img.width, (cx + 1) * f); x++) {
          const v = img.data[y * img.width + x] as number;
          bin[v] = (bin[v] as number) + 1;
          count++;
        }
      }
      let acc = 0;
      let v = 255;
      for (; v > 0; v--) {
        acc += bin[v] as number;
        if (acc >= count * 0.2) break;
      }
      cell[cy * sw + cx] = v;
    }
  }
  // smooth the paper tone over a wide neighbourhood so letters never leave a mark in it
  const r = 4;
  const blur = new Float32Array(sw * sh);
  const tmp = new Float32Array(sw * sh);
  for (let pass = 0; pass < 2; pass++) {
    const src = pass === 0 ? cell : tmp;
    for (let y = 0; y < sh; y++) {
      for (let x = 0; x < sw; x++) {
        let s = 0;
        let c = 0;
        for (let k = -r; k <= r; k++) {
          const xx = x + k;
          if (xx < 0 || xx >= sw) continue;
          s += src[y * sw + xx] as number;
          c++;
        }
        (pass === 0 ? tmp : blur)[y * sw + x] = s / c;
      }
    }
    if (pass === 0) {
      // vertical pass reads the horizontal result
      for (let x = 0; x < sw; x++) {
        for (let y = 0; y < sh; y++) {
          let s = 0;
          let c = 0;
          for (let k = -r; k <= r; k++) {
            const yy = y + k;
            if (yy < 0 || yy >= sh) continue;
            s += tmp[yy * sw + x] as number;
            c++;
          }
          blur[y * sw + x] = s / c;
        }
      }
      break;
    }
  }
  const out = new Uint8Array(img.data.length);
  for (let y = 0; y < img.height; y++) {
    const gy = Math.min(sh - 1.001, Math.max(0, (y + 0.5) / f - 0.5));
    const y0 = Math.floor(gy);
    const ty = gy - y0;
    for (let x = 0; x < img.width; x++) {
      const gx = Math.min(sw - 1.001, Math.max(0, (x + 0.5) / f - 0.5));
      const x0 = Math.floor(gx);
      const tx = gx - x0;
      const bg =
        (blur[y0 * sw + x0] as number) * (1 - tx) * (1 - ty) + (blur[y0 * sw + x0 + 1] as number) * tx * (1 - ty) + (blur[(y0 + 1) * sw + x0] as number) * (1 - tx) * ty + (blur[(y0 + 1) * sw + x0 + 1] as number) * tx * ty;
      const v = ((img.data[y * img.width + x] as number) * 255) / Math.max(40, bg);
      out[y * img.width + x] = v > 255 ? 255 : v;
    }
  }
  return { width: img.width, height: img.height, data: out };
}

/** 3×3 median: removes salt-and-pepper noise and thin scanner dust; letters of normal size are not changed. */
export function median3(img: GrayImage): GrayImage {
  const { width: w, height: h, data } = img;
  const out = new Uint8Array(data.length);
  const v = new Array<number>(9);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) {
        out[y * w + x] = data[y * w + x] as number;
        continue;
      }
      let k = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) v[k++] = data[(y + dy) * w + x + dx] as number;
      // insertion sort of nine values
      for (let i = 1; i < 9; i++) {
        const t = v[i] as number;
        let j = i - 1;
        while (j >= 0 && (v[j] as number) > t) {
          v[j + 1] = v[j] as number;
          j--;
        }
        v[j + 1] = t;
      }
      out[y * w + x] = v[4] as number;
    }
  }
  return { width: w, height: h, data: out };
}

/** Paints over isolated specks of ink smaller than `maxArea` pixels (dust, punch-hole fragments, scanner noise). */
export function despeckle(img: GrayImage, maxArea: number): { image: GrayImage; removed: number } {
  const { width: w, height: h } = img;
  const t = stats(img).threshold;
  const ink = (i: number): boolean => (img.data[i] as number) <= t;
  const seen = new Uint8Array(w * h);
  const out = img.data.slice();
  const stack = new Int32Array(Math.min(w * h, maxArea * 4 + 16));
  let removed = 0;
  for (let start = 0; start < w * h; start++) {
    if (seen[start] || !ink(start)) continue;
    // flood fill; stop counting once the component is larger than maxArea (it is then kept)
    const members: number[] = [];
    let sp = 0;
    stack[sp++] = start;
    seen[start] = 1;
    let big = false;
    while (sp > 0) {
      const p = stack[--sp] as number;
      if (!big) members.push(p);
      if (members.length > maxArea) big = true;
      const x = p % w;
      const y = (p - x) / w;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const xx = x + dx;
          const yy = y + dy;
          if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
          const q = yy * w + xx;
          if (seen[q] || !ink(q)) continue;
          seen[q] = 1;
          if (sp < stack.length) stack[sp++] = q;
          else big = true; // a very large component: certainly not a speck
        }
      }
    }
    if (!big) {
      for (const p of members) out[p] = 255;
      removed++;
    }
  }
  return { image: { width: w, height: h, data: out }, removed };
}

export function binarize(img: GrayImage): GrayImage {
  const t = stats(img).threshold;
  return { width: img.width, height: img.height, data: img.data.map((v) => (v <= t ? 0 : 255)) };
}

/**
 * Blanks dark borders left by a scanner lid or a photographed page (a band along an edge that is mostly dark), so the recognizer
 * does not read the border as lines of text. Pixel positions do not change.
 */
export function clearScanEdges(img: GrayImage): { image: GrayImage; cleared: boolean } {
  const { width: w, height: h } = img;
  const out = img.data.slice();
  const dark = 70;
  const maxBand = 0.12;
  let cleared = false;
  const rowDark = (y: number): number => {
    let c = 0;
    for (let x = 0; x < w; x++) if ((img.data[y * w + x] as number) < dark) c++;
    return c / w;
  };
  const colDark = (x: number): number => {
    let c = 0;
    for (let y = 0; y < h; y++) if ((img.data[y * w + x] as number) < dark) c++;
    return c / h;
  };
  const band = (count: number, size: number, frac: (i: number) => number, from: 'start' | 'end'): number => {
    let n = 0;
    const limit = Math.floor(size * maxBand);
    for (let k = 0; k < limit; k++) {
      const i = from === 'start' ? k : count - 1 - k;
      if (frac(i) > 0.85) n = k + 1;
      else if (k > n + 2) break;
    }
    return n;
  };
  const top = band(h, h, rowDark, 'start');
  const bottom = band(h, h, rowDark, 'end');
  const left = band(w, w, colDark, 'start');
  const right = band(w, w, colDark, 'end');
  if (top + bottom + left + right > 0) cleared = true;
  const pad = 2;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (y < top + pad && top > 0) out[y * w + x] = 255;
      else if (y >= h - bottom - pad && bottom > 0) out[y * w + x] = 255;
      else if (x < left + pad && left > 0) out[y * w + x] = 255;
      else if (x >= w - right - pad && right > 0) out[y * w + x] = 255;
    }
  }
  return { image: { width: w, height: h, data: out }, cleared };
}

/** Turns the picture by a multiple of 90° clockwise. Returns the picture and the map back to the original. */
export function rotateQuarter(img: GrayImage, quarterTurns: number): { image: GrayImage; toOriginal: Affine } {
  const k = ((quarterTurns % 4) + 4) % 4;
  const { width: w, height: h } = img;
  if (k === 0) return { image: img, toOriginal: IDENTITY };
  const nw = k % 2 === 0 ? w : h;
  const nh = k % 2 === 0 ? h : w;
  const out = new Uint8Array(nw * nh);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const v = img.data[y * w + x] as number;
      // clockwise turn: (x, y) -> (h-1-y, x) for 90°
      let nx: number;
      let ny: number;
      if (k === 1) (nx = h - 1 - y), (ny = x);
      else if (k === 2) (nx = w - 1 - x), (ny = h - 1 - y);
      else (nx = y), (ny = w - 1 - x);
      out[ny * nw + nx] = v;
    }
  }
  // map back (continuous coordinates, pixel corners): the inverse of the clockwise turn
  let toOriginal: Affine;
  if (k === 1) toOriginal = { a: 0, b: 1, c: -1, d: 0, e: 0, f: h };
  else if (k === 2) toOriginal = { a: -1, b: 0, c: 0, d: -1, e: w, f: h };
  else toOriginal = { a: 0, b: -1, c: 1, d: 0, e: w, f: 0 };
  return { image: { width: nw, height: nh, data: out }, toOriginal };
}

/**
 * The angle of the text lines in degrees, positive when the lines run downhill to the right (clockwise), found by trying angles and
 * keeping the one at which the rows of ink are most sharply separated. 0 when there is too little ink to tell.
 */
export function detectSkew(img: GrayImage, range = 12): { degrees: number; confidence: number } {
  const scale = Math.max(1, Math.ceil(Math.max(img.width, img.height) / 1100));
  const w = Math.floor(img.width / scale);
  const h = Math.floor(img.height / scale);
  const t = stats(img).threshold;
  const xs: number[] = [];
  const ys: number[] = [];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      // a downsampled pixel is ink when any pixel of its block is
      let ink = false;
      for (let dy = 0; dy < scale && !ink; dy++) for (let dx = 0; dx < scale; dx++) if ((img.data[(y * scale + dy) * img.width + x * scale + dx] as number) <= t) (ink = true), (dx = scale);
      if (ink) {
        xs.push(x - w / 2);
        ys.push(y - h / 2);
      }
    }
  }
  if (xs.length < 200 || xs.length > w * h * 0.5) return { degrees: 0, confidence: 0 };
  const bins = Math.ceil(Math.hypot(w, h)) + 2;
  const hist = new Float64Array(bins);
  const score = (deg: number): number => {
    hist.fill(0);
    const s = Math.sin((deg * Math.PI) / 180);
    const c = Math.cos((deg * Math.PI) / 180);
    const off = bins / 2;
    for (let i = 0; i < xs.length; i++) {
      const yy = (ys[i] as number) * c - (xs[i] as number) * s + off;
      const b = Math.floor(yy);
      hist[b] = (hist[b] as number) + 1;
    }
    let sum = 0;
    for (let b = 1; b < bins; b++) sum += ((hist[b] as number) - (hist[b - 1] as number)) ** 2;
    return sum;
  };
  let best = 0;
  let bestScore = -1;
  let total = 0;
  let count = 0;
  for (let d = -range; d <= range + 1e-9; d += 0.5) {
    const s = score(d);
    total += s;
    count++;
    if (s > bestScore) (bestScore = s), (best = d);
  }
  let fine = best;
  for (let d = best - 0.5; d <= best + 0.5 + 1e-9; d += 0.1) {
    const s = score(d);
    if (s > bestScore) (bestScore = s), (fine = d);
  }
  const confidence = Math.min(1, Math.max(0, bestScore / (total / count) - 1));
  return { degrees: Math.round(fine * 10) / 10, confidence };
}

/**
 * Turns the picture so text that runs at `degrees` (as detectSkew reports) becomes level. The picture grows to hold the whole page;
 * new corners are white. Returns the map back to the unturned picture.
 */
export function straighten(img: GrayImage, degrees: number): { image: GrayImage; toOriginal: Affine } {
  const rad = (degrees * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const { width: w, height: h } = img;
  // rotating by -degrees: new = R(-deg) · (p - centre) + newCentre
  const nw = Math.ceil(Math.abs(w * c) + Math.abs(h * s));
  const nh = Math.ceil(Math.abs(w * s) + Math.abs(h * c));
  const out = new Uint8Array(nw * nh).fill(255);
  const cx = w / 2;
  const cy = h / 2;
  const ncx = nw / 2;
  const ncy = nh / 2;
  for (let y = 0; y < nh; y++) {
    for (let x = 0; x < nw; x++) {
      // inverse: p = R(deg) · (q - newCentre) + centre
      const dx = x + 0.5 - ncx;
      const dy = y + 0.5 - ncy;
      const sx = c * dx - s * dy + cx - 0.5;
      const sy = s * dx + c * dy + cy - 0.5;
      if (sx < 0 || sy < 0 || sx > w - 1 || sy > h - 1) continue;
      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      const tx = sx - x0;
      const ty = sy - y0;
      const x1 = Math.min(w - 1, x0 + 1);
      const y1 = Math.min(h - 1, y0 + 1);
      const v =
        (img.data[y0 * w + x0] as number) * (1 - tx) * (1 - ty) + (img.data[y0 * w + x1] as number) * tx * (1 - ty) + (img.data[y1 * w + x0] as number) * (1 - tx) * ty + (img.data[y1 * w + x1] as number) * tx * ty;
      out[y * nw + x] = Math.round(v);
    }
  }
  // continuous coordinates: p = R(deg)·(q - newCentre) + centre
  const toOriginal: Affine = { a: c, b: -s, c: s, d: c, e: cx - c * ncx + s * ncy, f: cy - s * ncx - c * ncy };
  return { image: { width: nw, height: nh, data: out }, toOriginal };
}

export interface PreprocessOptions {
  /** Clockwise quarter turns to apply first (from orientation detection), 0 to 3. */
  quarterTurns: number;
  contrast: boolean;
  background: boolean;
  denoise: boolean;
  despeckle: boolean;
  deskew: boolean;
  clearEdges: boolean;
  /** Hand over a pure black-and-white picture (helps very faint scans; can hurt photographs). */
  binarize: boolean;
  /** Resolution of the picture, to size the specks removed. */
  dpi: number;
}

export const DEFAULT_PREPROCESS: PreprocessOptions = { quarterTurns: 0, contrast: true, background: true, denoise: false, despeckle: false, deskew: true, clearEdges: true, binarize: false, dpi: 300 };

export interface Preprocessed {
  image: GrayImage;
  /** Maps points of `image` to the picture that was given in. */
  toOriginal: Affine;
  steps: string[];
  skewDegrees: number;
  /** The page has (almost) nothing on it. */
  blank: boolean;
  /** Share of the page covered by ink after cleaning. */
  ink: number;
}

export function preprocess(source: GrayImage, o: PreprocessOptions): Preprocessed {
  const steps: string[] = [];
  let img = source;
  let toOriginal = IDENTITY;
  if (o.quarterTurns % 4 !== 0) {
    const r = rotateQuarter(img, o.quarterTurns);
    img = r.image;
    toOriginal = compose(toOriginal, r.toOriginal);
    steps.push(`turned ${(((o.quarterTurns % 4) + 4) % 4) * 90}° clockwise`);
  }
  if (o.background) {
    img = normalizeBackground(img);
    steps.push('evened out the background');
  }
  if (o.contrast) {
    img = stretchContrast(img);
    steps.push('improved contrast');
  }
  if (o.clearEdges) {
    const r = clearScanEdges(img);
    img = r.image;
    if (r.cleared) steps.push('cleared dark scan edges');
  }
  if (o.denoise) {
    img = median3(img);
    steps.push('removed noise');
  }
  if (o.despeckle) {
    const area = Math.max(3, Math.round((o.dpi / 300) ** 2 * 6));
    const r = despeckle(img, area);
    img = r.image;
    steps.push(`removed ${r.removed} specks`);
  }
  const s = stats(img);
  const blank = s.ink < 0.0004 || s.std < 6;
  let skewDegrees = 0;
  if (o.deskew && !blank) {
    const k = detectSkew(img);
    if (Math.abs(k.degrees) >= 0.3 && k.confidence > 0.5) {
      const r = straighten(img, k.degrees);
      img = r.image;
      toOriginal = compose(toOriginal, r.toOriginal);
      skewDegrees = k.degrees;
      steps.push(`straightened by ${k.degrees}°`);
    }
  }
  if (o.binarize) {
    img = binarize(img);
    steps.push('black and white');
  }
  return { image: img, toOriginal, steps, skewDegrees, blank, ink: s.ink };
}
