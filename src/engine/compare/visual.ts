/**
 * Pixel comparison of two drawings of a page. This says that something looks different and where; it cannot say what changed, and
 * is reported apart from the structural comparison. Differences that a small shift of an edge explains (anti-aliasing, a different
 * rounding of a position, a slightly different resampling) are not counted: a pixel counts as changed only when nothing within
 * `radius` pixels in the other drawing looks like it, in either direction.
 */

import { SIGNATURE_SIZE } from './types';

export interface Pixels {
  data: Uint8ClampedArray | Uint8Array;
  width: number;
  height: number;
}

export interface VisualOptions {
  /** 0..1, how different two colours must be to count (default 0.1; pixelmatch's scale). */
  threshold?: number;
  /** How far, in pixels, an edge may have moved without it counting (default 1). */
  radius?: number;
  /** Differences closer together than this many pixels form one region (default 8). */
  gap?: number;
  /** A region of fewer pixels than this is a speck, listed but not counted as a change (default 12). */
  minPixels?: number;
  /** How far, in colour values (0..255), a pixel may lie outside the range the other picture has around it (default 24). */
  slack?: number;
}

export interface VisualRegion {
  x: number;
  y: number;
  width: number;
  height: number;
  pixels: number;
  /** 'change' for a real difference; 'speck' for a few stray pixels (rendering noise at the edge of a glyph). */
  kind: 'change' | 'speck';
  /** 'added' when B has ink A lacks, 'removed' when A has ink B lacks, 'changed' for both or for colour changes. */
  direction: 'added' | 'removed' | 'changed';
}

export interface VisualResult {
  width: number;
  height: number;
  regions: VisualRegion[];
  /** Pixels that count as changed. */
  changedPixels: number;
  /** Changed pixels as a share of all pixels. */
  ratio: number;
  /** 1 where a pixel counts as changed (same size as the pictures). */
  mask: Uint8Array;
  identical: boolean;
}

const rgbToYiq = (r: number, g: number, b: number): [number, number, number] => [0.29889531 * r + 0.58662247 * g + 0.11448223 * b, 0.59597799 * r - 0.2741761 * g - 0.32180189 * b, 0.21147017 * r - 0.52261711 * g + 0.31114694 * b];

/** Squared colour distance (YIQ, weighted), on the scale pixelmatch uses; 35215 is the largest possible value. */
function delta(p: Pixels, i: number, q: Pixels, j: number): number {
  const a = p.data;
  const b = q.data;
  const aa = (a[i + 3] as number) / 255;
  const ba = (b[j + 3] as number) / 255;
  // transparent pixels are drawn on white
  const [y1, i1, q1] = rgbToYiq(255 + ((a[i] as number) - 255) * aa, 255 + ((a[i + 1] as number) - 255) * aa, 255 + ((a[i + 2] as number) - 255) * aa);
  const [y2, i2, q2] = rgbToYiq(255 + ((b[j] as number) - 255) * ba, 255 + ((b[j + 1] as number) - 255) * ba, 255 + ((b[j + 2] as number) - 255) * ba);
  const dy = y1 - y2;
  const di = i1 - i2;
  const dq = q1 - q2;
  return 0.5053 * dy * dy + 0.299 * di * di + 0.1957 * dq * dq;
}

const luma = (p: Pixels, i: number): number => 0.299 * (p.data[i] as number) + 0.587 * (p.data[i + 1] as number) + 0.114 * (p.data[i + 2] as number);

/** White paper around the picture, to bring two pages of different sizes to one size (top left aligned). */
export function padTo(p: Pixels, width: number, height: number): Pixels {
  if (p.width === width && p.height === height) return p;
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  for (let y = 0; y < Math.min(p.height, height); y++) {
    const w = Math.min(p.width, width);
    data.set((p.data as Uint8ClampedArray).subarray(y * p.width * 4, (y * p.width + w) * 4), y * width * 4);
  }
  return { data, width, height };
}

export function diffPixels(a0: Pixels, b0: Pixels, options: VisualOptions = {}): VisualResult {
  const t = options.threshold ?? 0.1;
  const radius = Math.max(0, Math.round(options.radius ?? 1));
  const gap = Math.max(1, Math.round(options.gap ?? 8));
  const minPixels = options.minPixels ?? 12;
  const width = Math.max(a0.width, b0.width);
  const height = Math.max(a0.height, b0.height);
  const a = padTo(a0, width, height);
  const b = padTo(b0, width, height);
  const max = 35215 * t * t;
  const mask = new Uint8Array(width * height);
  const dirs = new Int8Array(width * height);
  let changed = 0;
  const slack = options.slack ?? 24;
  // Could this pixel of `p` be what `q` shows near it, with its edge moved or smoothed differently? True when each colour value
  // lies within the range that `q` has within `radius` pixels (give or take `slack`).
  const within = (p: Pixels, q: Pixels, x: number, y: number): boolean => {
    const i = (y * width + x) * 4;
    const lo = [255, 255, 255];
    const hi = [0, 0, 0];
    for (let dy = -radius; dy <= radius; dy++) {
      const yy = y + dy;
      if (yy < 0 || yy >= height) continue;
      for (let dx = -radius; dx <= radius; dx++) {
        const xx = x + dx;
        if (xx < 0 || xx >= width) continue;
        const j = (yy * width + xx) * 4;
        const alpha = (q.data[j + 3] as number) / 255;
        for (let c = 0; c < 3; c++) {
          const v = 255 + ((q.data[j + c] as number) - 255) * alpha;
          if (v < (lo[c] as number)) lo[c] = v;
          if (v > (hi[c] as number)) hi[c] = v;
        }
      }
    }
    const alpha = (p.data[i + 3] as number) / 255;
    for (let c = 0; c < 3; c++) {
      const v = 255 + ((p.data[i + c] as number) - 255) * alpha;
      if (v < (lo[c] as number) - slack || v > (hi[c] as number) + slack) return false;
    }
    return true;
  };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      if (delta(a, i, b, i) <= max) continue;
      // a shifted edge: the pixel of A is found nearby in B, and the pixel of B nearby in A
      if (radius > 0 && within(a, b, x, y) && within(b, a, x, y)) continue;
      mask[y * width + x] = 1;
      dirs[y * width + x] = luma(a, i) < luma(b, i) - 8 ? -1 : luma(a, i) > luma(b, i) + 8 ? 1 : 0;
      changed++;
    }
  }
  // regions: blocks of the mask, joined when within `gap` pixels of each other
  const cell = Math.max(2, gap >> 1);
  const cw = Math.ceil(width / cell);
  const ch = Math.ceil(height / cell);
  const blocks = new Int32Array(cw * ch).fill(0);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (mask[y * width + x]) blocks[Math.floor(y / cell) * cw + Math.floor(x / cell)] = 1;
  const label = new Int32Array(cw * ch).fill(0);
  const regions: VisualRegion[] = [];
  let next = 0;
  const link = Math.max(1, Math.round(gap / cell));
  for (let s = 0; s < blocks.length; s++) {
    if (!blocks[s] || label[s]) continue;
    next++;
    const stack = [s];
    label[s] = next;
    const members: number[] = [];
    while (stack.length) {
      const c = stack.pop() as number;
      members.push(c);
      const cx = c % cw;
      const cy = Math.floor(c / cw);
      for (let dy = -link; dy <= link; dy++) {
        for (let dx = -link; dx <= link; dx++) {
          const nx = cx + dx;
          const ny = cy + dy;
          if (nx < 0 || ny < 0 || nx >= cw || ny >= ch) continue;
          const n = ny * cw + nx;
          if (blocks[n] && !label[n]) {
            label[n] = next;
            stack.push(n);
          }
        }
      }
    }
    let x0 = width;
    let y0 = height;
    let x1 = 0;
    let y1 = 0;
    let pixels = 0;
    let added = 0;
    let removed = 0;
    for (const c of members) {
      const bx = (c % cw) * cell;
      const by = Math.floor(c / cw) * cell;
      for (let y = by; y < Math.min(height, by + cell); y++) {
        for (let x = bx; x < Math.min(width, bx + cell); x++) {
          if (!mask[y * width + x]) continue;
          pixels++;
          if (x < x0) x0 = x;
          if (y < y0) y0 = y;
          if (x > x1) x1 = x;
          if (y > y1) y1 = y;
          const d = dirs[y * width + x];
          if (d === -1) added++;
          else if (d === 1) removed++;
        }
      }
    }
    regions.push({ x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1, pixels, kind: pixels >= minPixels ? 'change' : 'speck', direction: added > 0 && removed === 0 ? 'added' : removed > 0 && added === 0 ? 'removed' : 'changed' });
  }
  regions.sort((p, q) => p.y - q.y || p.x - q.x);
  const real = regions.filter((r) => r.kind === 'change');
  const changedPixels = real.reduce((n, r) => n + r.pixels, 0);
  return { width, height, regions, changedPixels, ratio: changedPixels / (width * height || 1), mask, identical: real.length === 0 };
}

/** A picture that shows both pages at once: faded paper, ink only in A in red, ink only in B in green. */
export function composeOverlay(a0: Pixels, b0: Pixels, result: VisualResult): Pixels {
  const { width, height } = result;
  const a = padTo(a0, width, height);
  const b = padTo(b0, width, height);
  const data = new Uint8ClampedArray(width * height * 4);
  const keep = new Uint8Array(width * height);
  for (const r of result.regions) {
    if (r.kind !== 'change') continue;
    for (let y = r.y; y < r.y + r.height; y++) for (let x = r.x; x < r.x + r.width; x++) if (result.mask[y * width + x]) keep[y * width + x] = 1;
  }
  for (let p = 0; p < width * height; p++) {
    const i = p * 4;
    const lb = luma(b, i);
    if (keep[p]) {
      const la = luma(a, i);
      const added = la > lb;
      data[i] = added ? 0 : 220;
      data[i + 1] = added ? 160 : 40;
      data[i + 2] = added ? 60 : 40;
    } else {
      const g = 255 - (255 - lb) * 0.35;
      data[i] = data[i + 1] = data[i + 2] = g;
    }
    data[i + 3] = 255;
  }
  return { data, width, height };
}

/** A 16 × 16 greyscale picture of a page, to pair pages that have no text. */
export function signatureOf(p: Pixels): Uint8Array {
  const n = SIGNATURE_SIZE;
  const out = new Uint8Array(n * n);
  for (let sy = 0; sy < n; sy++) {
    for (let sx = 0; sx < n; sx++) {
      const x0 = Math.floor((sx * p.width) / n);
      const x1 = Math.max(x0 + 1, Math.floor(((sx + 1) * p.width) / n));
      const y0 = Math.floor((sy * p.height) / n);
      const y1 = Math.max(y0 + 1, Math.floor(((sy + 1) * p.height) / n));
      let sum = 0;
      let count = 0;
      const stepX = Math.max(1, Math.floor((x1 - x0) / 8));
      const stepY = Math.max(1, Math.floor((y1 - y0) / 8));
      for (let y = y0; y < y1; y += stepY) {
        for (let x = x0; x < x1; x += stepX) {
          sum += luma(p, (y * p.width + x) * 4);
          count++;
        }
      }
      out[sy * n + sx] = Math.round(sum / Math.max(1, count));
    }
  }
  return out;
}
