/**
 * A small colour management module for ICC profiles: enough to convert RGB colours to the CMYK of an output profile.
 *
 *  - Source: a matrix/TRC RGB profile (sRGB, Adobe RGB and similar). The generated sRGB profile is the default.
 *  - Destination: a CMYK output profile with 8- or 16-bit lookup tables (mft1 / mft2, the common ICC version 2 form) for
 *    PCS → device (B2A0 perceptual, B2A1 relative colorimetric); the forward table A2B1 is used for black point compensation.
 *  - Intents: perceptual (no black point compensation, as in version 2 profiles) and relative colorimetric (with black point
 *    compensation by default, which keeps shadow detail when the paper is darker than the display).
 * Version 4 lookup types (mAB / mBA), device-link and named profiles, and LUT-based RGB sources are not supported: the functions
 * refuse them with a message rather than approximating.
 */

import { D50, SRGB_D50, generatedSrgbProfile } from '../edit/icc-srgb';

export type Intent = 'perceptual' | 'relative';

const u32 = (b: Uint8Array, o: number): number => (((b[o] ?? 0) << 24) | ((b[o + 1] ?? 0) << 16) | ((b[o + 2] ?? 0) << 8) | (b[o + 3] ?? 0)) >>> 0;
const u16 = (b: Uint8Array, o: number): number => ((b[o] ?? 0) << 8) | (b[o + 1] ?? 0);
const s15 = (b: Uint8Array, o: number): number => (u32(b, o) | 0) / 65536;
const tag4 = (b: Uint8Array, o: number): string => String.fromCharCode(b[o] ?? 0, b[o + 1] ?? 0, b[o + 2] ?? 0, b[o + 3] ?? 0);

export class ColourProfileError extends Error {}

interface Tags {
  [sig: string]: { off: number; size: number };
}

function readTags(b: Uint8Array): Tags {
  if (b.length < 132 || tag4(b, 36) !== 'acsp') throw new ColourProfileError('This is not an ICC profile.');
  const n = u32(b, 128);
  if (n > 1000 || 132 + n * 12 > b.length) throw new ColourProfileError('The ICC profile tag table is damaged.');
  const tags: Tags = {};
  for (let i = 0; i < n; i++) {
    const e = 132 + i * 12;
    const off = u32(b, e + 4);
    const size = u32(b, e + 8);
    if (off + size > b.length || size < 8) continue;
    tags[tag4(b, e)] = { off, size };
  }
  return tags;
}

// ----- curves -----

type Curve = (x: number) => number;

function readCurve(b: Uint8Array, off: number, size: number): Curve {
  const type = tag4(b, off);
  if (type === 'curv') {
    const n = u32(b, off + 8);
    if (n === 0) return (x) => x;
    if (n === 1) {
      const g = u16(b, off + 12) / 256;
      return (x) => Math.max(x, 0) ** g;
    }
    if (n * 2 + 12 > size) throw new ColourProfileError('A tone curve in the profile is damaged.');
    const table = new Float64Array(n);
    for (let i = 0; i < n; i++) table[i] = u16(b, off + 12 + i * 2) / 65535;
    return (x) => {
      const p = Math.min(Math.max(x, 0), 1) * (n - 1);
      const i = Math.min(Math.floor(p), n - 2);
      const f = p - i;
      return (table[i] as number) * (1 - f) + (table[i + 1] as number) * f;
    };
  }
  if (type === 'para') {
    const kind = u16(b, off + 8);
    const counts = [1, 3, 4, 5, 7];
    const need = counts[kind];
    if (need === undefined) throw new ColourProfileError('A tone curve in the profile has an unknown form.');
    const p = Array.from({ length: need }, (_, i) => s15(b, off + 12 + i * 4));
    const [g = 1, a = 1, bb = 0, c = 0, d = 0, e = 0, f = 0] = p;
    switch (kind) {
      case 0:
        return (x) => Math.max(x, 0) ** g;
      case 1:
        return (x) => (x >= -bb / a ? Math.max(a * x + bb, 0) ** g : 0);
      case 2:
        return (x) => (x >= -bb / a ? Math.max(a * x + bb, 0) ** g + c : c);
      case 3:
        return (x) => (x >= d ? Math.max(a * x + bb, 0) ** g : c * x);
      default:
        return (x) => (x >= d ? Math.max(a * x + bb, 0) ** g + e : c * x + f);
    }
  }
  throw new ColourProfileError('A tone curve in the profile has an unsupported type.');
}

// ----- matrix/TRC RGB source -----

export interface RgbSource {
  /** Linear RGB (0..1) → XYZ D50. */
  toXyz(r: number, g: number, b: number): [number, number, number];
  description: string;
}

function xyzTag(b: Uint8Array, t: { off: number; size: number } | undefined, name: string): [number, number, number] {
  if (!t || tag4(b, t.off) !== 'XYZ ') throw new ColourProfileError(`The RGB profile has no ${name} colorant.`);
  return [s15(b, t.off + 8), s15(b, t.off + 12), s15(b, t.off + 16)];
}

export function rgbSource(profile: Uint8Array | null): RgbSource {
  const bytes = profile ?? generatedSrgbProfile();
  const tags = readTags(bytes);
  if (tag4(bytes, 16) !== 'RGB ') throw new ColourProfileError('The source profile is not an RGB profile.');
  if (!tags.rXYZ || !tags.rTRC) throw new ColourProfileError('The RGB profile is lookup-table based; only matrix/curve RGB profiles (sRGB, Adobe RGB and similar) can be used as the source.');
  const r = xyzTag(bytes, tags.rXYZ, 'red');
  const g = xyzTag(bytes, tags.gXYZ, 'green');
  const b = xyzTag(bytes, tags.bXYZ, 'blue');
  const tr = readCurve(bytes, tags.rTRC.off, tags.rTRC.size);
  const tg = readCurve(bytes, (tags.gTRC ?? tags.rTRC).off, (tags.gTRC ?? tags.rTRC).size);
  const tb = readCurve(bytes, (tags.bTRC ?? tags.rTRC).off, (tags.bTRC ?? tags.rTRC).size);
  void SRGB_D50;
  return {
    description: 'RGB',
    toXyz(rr, gg, bb) {
      const lr = tr(rr);
      const lg = tg(gg);
      const lb = tb(bb);
      return [r[0] * lr + g[0] * lg + b[0] * lb, r[1] * lr + g[1] * lg + b[1] * lb, r[2] * lr + g[2] * lg + b[2] * lb];
    },
  };
}

// ----- lookup tables (mft1 / mft2) -----

interface Lut {
  inCh: number;
  outCh: number;
  grid: number;
  /** Input tables, each normalised to 0..1. */
  input: Float64Array[];
  clut: Float64Array;
  output: Float64Array[];
  /** Whether the Lab encoding is the 16-bit legacy one (mft2) or the 8-bit one (mft1). */
  legacy16: boolean;
}

function readLut(b: Uint8Array, t: { off: number; size: number }): Lut {
  const type = tag4(b, t.off);
  if (type !== 'mft1' && type !== 'mft2') throw new ColourProfileError('The output profile uses lookup tables of a type Paperwright does not read yet (ICC version 4 mAB/mBA).');
  const o = t.off;
  const inCh = b[o + 8] ?? 0;
  const outCh = b[o + 9] ?? 0;
  const grid = b[o + 10] ?? 0;
  if (inCh < 1 || inCh > 4 || outCh < 1 || outCh > 4 || grid < 2 || grid > 99) throw new ColourProfileError('A lookup table in the profile is damaged.');
  const legacy16 = type === 'mft2';
  let p = o + 48;
  let inEntries = 256;
  let outEntries = 256;
  if (legacy16) {
    inEntries = u16(b, o + 48);
    outEntries = u16(b, o + 50);
    p = o + 52;
  }
  const bytesPer = legacy16 ? 2 : 1;
  const clutSize = grid ** inCh * outCh;
  const need = (inCh * inEntries + clutSize + outCh * outEntries) * bytesPer;
  if (inEntries < 2 || outEntries < 2 || p + need > b.length) throw new ColourProfileError('A lookup table in the profile is damaged.');
  const read = (at: number): number => (legacy16 ? u16(b, at) / 65535 : (b[at] ?? 0) / 255);
  const input: Float64Array[] = [];
  for (let c = 0; c < inCh; c++) {
    const t2 = new Float64Array(inEntries);
    for (let i = 0; i < inEntries; i++) t2[i] = read(p + (c * inEntries + i) * bytesPer);
    input.push(t2);
  }
  p += inCh * inEntries * bytesPer;
  const clut = new Float64Array(clutSize);
  for (let i = 0; i < clutSize; i++) clut[i] = read(p + i * bytesPer);
  p += clutSize * bytesPer;
  const output: Float64Array[] = [];
  for (let c = 0; c < outCh; c++) {
    const t2 = new Float64Array(outEntries);
    for (let i = 0; i < outEntries; i++) t2[i] = read(p + (c * outEntries + i) * bytesPer);
    output.push(t2);
  }
  return { inCh, outCh, grid, input, clut, output, legacy16 };
}

const lerpTable = (t: Float64Array, x: number): number => {
  const n = t.length;
  const p = Math.min(Math.max(x, 0), 1) * (n - 1);
  const i = Math.min(Math.floor(p), n - 2);
  const f = p - i;
  return (t[i] as number) * (1 - f) + (t[i + 1] as number) * f;
};

function evalLut(l: Lut, input: number[]): number[] {
  const x = input.map((v, c) => lerpTable(l.input[c] as Float64Array, v));
  const g = l.grid;
  const pos = x.map((v) => Math.min(Math.max(v, 0), 1) * (g - 1));
  const base = pos.map((p) => Math.min(Math.floor(p), g - 2));
  const frac = pos.map((p, i) => p - (base[i] as number));
  const stride: number[] = [];
  for (let c = 0; c < l.inCh; c++) stride.push(g ** (l.inCh - 1 - c) * l.outCh);
  if (l.inCh === 4) return fourInputs(l, base, frac, stride);
  const out = new Array<number>(l.outCh).fill(0);
  // Multilinear interpolation (what LittleCMS gives for these tables; tetrahedral differs by up to 20 ink levels in the steep dark region)
  const corners = 1 << l.inCh;
  for (let m = 0; m < corners; m++) {
    let w = 1;
    let off = 0;
    for (let c = 0; c < l.inCh; c++) {
      const hi = (m >> c) & 1;
      w *= hi ? (frac[c] as number) : 1 - (frac[c] as number);
      off += ((base[c] as number) + hi) * (stride[c] as number);
    }
    if (w === 0) continue;
    for (let k = 0; k < l.outCh; k++) out[k] = (out[k] as number) + w * (l.clut[off + k] as number);
  }
  return out.map((v, k) => lerpTable(l.output[k] as Float64Array, v));
}

/**
 * A four-input table (CMYK → Lab, used to find the black point) evaluated as LittleCMS does (Eval4Inputs): linear between the two
 * neighbouring planes of the first input, tetrahedral in the other three. Multilinear placed the round trip's shadows slightly
 * differently, which moved the destination black point by about 0.2 L* (Windows acceptance, RSWOP.icm: 3 ink levels).
 */
function fourInputs(l: Lut, base: number[], frac: number[], stride: number[]): number[] {
  const tetra = (off0: number): number[] => {
    const [s1, s2, s3] = [stride[1] as number, stride[2] as number, stride[3] as number];
    const [rx, ry, rz] = [frac[1] as number, frac[2] as number, frac[3] as number];
    const o = off0 + (base[1] as number) * s1 + (base[2] as number) * s2 + (base[3] as number) * s3;
    const P = (x: number, y: number, z: number, k: number): number => l.clut[o + x * s1 + y * s2 + z * s3 + k] as number;
    const res: number[] = [];
    for (let k = 0; k < l.outCh; k++) {
      const c0 = P(0, 0, 0, k);
      let c1: number, c2: number, c3: number;
      if (rx >= ry && ry >= rz) { c1 = P(1, 0, 0, k) - c0; c2 = P(1, 1, 0, k) - P(1, 0, 0, k); c3 = P(1, 1, 1, k) - P(1, 1, 0, k); }
      else if (rx >= rz && rz >= ry) { c1 = P(1, 0, 0, k) - c0; c2 = P(1, 1, 1, k) - P(1, 0, 1, k); c3 = P(1, 0, 1, k) - P(1, 0, 0, k); }
      else if (rz >= rx && rx >= ry) { c1 = P(1, 0, 1, k) - P(0, 0, 1, k); c2 = P(1, 1, 1, k) - P(1, 0, 1, k); c3 = P(0, 0, 1, k) - c0; }
      else if (ry >= rx && rx >= rz) { c1 = P(1, 1, 0, k) - P(0, 1, 0, k); c2 = P(0, 1, 0, k) - c0; c3 = P(1, 1, 1, k) - P(1, 1, 0, k); }
      else if (ry >= rz && rz >= rx) { c1 = P(1, 1, 1, k) - P(0, 1, 1, k); c2 = P(0, 1, 0, k) - c0; c3 = P(0, 1, 1, k) - P(0, 1, 0, k); }
      else { c1 = P(1, 1, 1, k) - P(0, 1, 1, k); c2 = P(0, 1, 1, k) - P(0, 0, 1, k); c3 = P(0, 0, 1, k) - c0; }
      res.push(c0 + c1 * rx + c2 * ry + c3 * rz);
    }
    return res;
  };
  const k0 = (base[0] as number) * (stride[0] as number);
  const lo = tetra(k0);
  const f0 = frac[0] as number;
  const mixed = f0 === 0 ? lo : tetra(k0 + (stride[0] as number)).map((v, i) => (lo[i] as number) + (v - (lo[i] as number)) * f0);
  return mixed.map((v, k) => lerpTable(l.output[k] as Float64Array, v));
}

// ----- PCS helpers -----

const eps = 216 / 24389;
const kappa = 24389 / 27;
const fLab = (t: number): number => (t > eps ? Math.cbrt(t) : (kappa * t + 16) / 116);
const fInv = (t: number): number => (t ** 3 > eps ? t ** 3 : (116 * t - 16) / kappa);

export function xyzToLab(x: number, y: number, z: number): [number, number, number] {
  const fx = fLab(x / D50[0]);
  const fy = fLab(y / D50[1]);
  const fz = fLab(z / D50[2]);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}
export function labToXyz(L: number, a: number, b: number): [number, number, number] {
  const fy = (L + 16) / 116;
  return [D50[0] * fInv(fy + a / 500), D50[1] * fInv(fy), D50[2] * fInv(fy - b / 200)];
}

/** Lab → the normalised value a Lab-PCS lookup table takes as input (and back). */
function encodeLab(l: Lut, L: number, a: number, b: number): number[] {
  if (l.legacy16) return [(Math.min(Math.max(L, 0), 100) / 100) * (65280 / 65535), ((Math.min(Math.max(a, -128), 127.99) + 128) * 256) / 65535, ((Math.min(Math.max(b, -128), 127.99) + 128) * 256) / 65535];
  return [Math.min(Math.max(L, 0), 100) / 100, (Math.min(Math.max(a, -128), 127) + 128) / 255, (Math.min(Math.max(b, -128), 127) + 128) / 255];
}
function decodeLab(l: Lut, v: number[]): [number, number, number] {
  if (l.legacy16) return [((v[0] as number) * 65535 * 100) / 65280, ((v[1] as number) * 65535) / 256 - 128, ((v[2] as number) * 65535) / 256 - 128];
  return [(v[0] as number) * 100, (v[1] as number) * 255 - 128, (v[2] as number) * 255 - 128];
}

// ----- CMYK destination -----

export interface CmykDestination {
  fromXyz(x: number, y: number, z: number): [number, number, number, number];
  /** XYZ of the darkest colour the profile prints (for black point compensation). */
  blackPoint: [number, number, number];
  description: string;
}

/**
 * LittleCMS's destination black point (cmsDetectDestinationBlackPoint) for a LUT-based CMYK profile, given the first guess's L*
 * (a* = b* = 0) and the profile's L* round trip in the intent. Returns XYZ (D50).
 */
export function destinationBlackPoint(initialL: number, intent: Intent, roundTrip: (L: number) => number): [number, number, number] {
  const inRamp: number[] = [];
  const outRamp: number[] = [];
  for (let l = 0; l < 256; l++) {
    inRamp.push((l * 100) / 255);
    outRamp.push(roundTrip((l * 100) / 255));
  }
  for (let l = 254; l > 0; l--) outRamp[l] = Math.min(outRamp[l] as number, outRamp[l + 1] as number);
  const minL = outRamp[0] as number;
  const maxL = outRamp[255] as number;
  if (!(minL < maxL)) return [0, 0, 0];
  if (intent === 'relative') {
    let straight = true;
    for (let l = 0; l < 256; l++) {
      const i = inRamp[l] as number;
      if (!(i <= minL + 0.2 * (maxL - minL) || Math.abs(i - (outRamp[l] as number)) < 4)) straight = false;
    }
    if (straight) return labToXyz(initialL, 0, 0);
  }
  const [lo, hi] = intent === 'relative' ? [0.1, 0.5] : [0.03, 0.25];
  const x: number[] = [];
  const y: number[] = [];
  for (let l = 0; l < 256; l++) {
    const ff = ((outRamp[l] as number) - minL) / (maxL - minL);
    if (ff >= lo && ff < hi) {
      x.push(inRamp[l] as number);
      y.push(ff);
    }
  }
  if (x.length < 3) return [0, 0, 0];
  return labToXyz(Math.max(0, quadraticRoot(x, y)), 0, 0);
}

/** The vertex LittleCMS takes from a least-squares quadratic through the shadow points (RootOfLeastSquaresFitQuadraticCurve). */
function quadraticRoot(x: number[], y: number[]): number {
  const n = x.length;
  if (n < 4) return 0;
  let sx = 0, sx2 = 0, sx3 = 0, sx4 = 0, sy = 0, syx = 0, syx2 = 0;
  for (let i = 0; i < n; i++) {
    const xn = x[i] as number;
    const yn = y[i] as number;
    sx += xn; sx2 += xn * xn; sx3 += xn ** 3; sx4 += xn ** 4;
    sy += yn; syx += yn * xn; syx2 += yn * xn * xn;
  }
  const m = [[n, sx, sx2], [sx, sx2, sx3], [sx2, sx3, sx4]];
  const v = [sy, syx, syx2];
  const det = (q: number[][]): number => q[0]![0]! * (q[1]![1]! * q[2]![2]! - q[1]![2]! * q[2]![1]!) - q[0]![1]! * (q[1]![0]! * q[2]![2]! - q[1]![2]! * q[2]![0]!) + q[0]![2]! * (q[1]![0]! * q[2]![1]! - q[1]![1]! * q[2]![0]!);
  const d = det(m);
  if (Math.abs(d) < 1e-30) return 0;
  const col = (k: number): number => det(m.map((row, r) => row.map((e, c) => (c === k ? (v[r] as number) : e)))) / d;
  const c = col(0);
  const b = col(1);
  const a = col(2);
  if (Math.abs(a) < 1e-10) {
    if (Math.abs(b) < 1e-10) return 0;
    return Math.min(0, Math.max(50, -c / b)); // as LittleCMS writes it (always 0 or less)
  }
  const disc = b * b - 4 * a * c;
  if (disc <= 0) return 0;
  return Math.max(0, Math.min(50, (-b + Math.sqrt(disc)) / (2 * a)));
}

export function cmykDestination(profile: Uint8Array, intent: Intent): CmykDestination {
  const tags = readTags(profile);
  if (tag4(profile, 16) !== 'CMYK') throw new ColourProfileError('The output profile is not a CMYK profile.');
  if (tag4(profile, 20) !== 'Lab ') throw new ColourProfileError('The CMYK profile uses an XYZ connection space; only Lab-based CMYK profiles are supported.');
  const b2a = tags[intent === 'perceptual' ? 'B2A0' : 'B2A1'] ?? tags.B2A0;
  if (!b2a) throw new ColourProfileError('The CMYK profile has no conversion table from colour to ink (B2A).');
  const lut = readLut(profile, b2a);
  if (lut.inCh !== 3 || lut.outCh !== 4) throw new ColourProfileError('The profile\'s conversion table does not go from three colour values to four inks.');
  // black point: where the profile's darkest printable colour is, found as LittleCMS finds a DESTINATION black point
  // (cmsDetectDestinationBlackPoint, Adobe's black point compensation method):
  //  1. a first guess: perceptual black through the profile and back (Lab 0,0,0 → B2A0 → A2B1), L* at most 50, a* = b* = 0;
  //  2. a round trip in the chosen intent (B2A of the intent, back through A2B1) along the L* axis;
  //  3. when that round trip is a nearly straight line above its darkest fifth (relative colorimetric), the guess is the black
  //     point; otherwise the black point is the vertex of a quadratic fitted to the shadow part of the round trip.
  // Windows acceptance: with Windows' own RSWOP.icm only the first guess was used, so blacks and shadows came out up to 12 ink
  // levels away from LittleCMS (the FOGRA39L profile used on Linux has a straight round trip, where both agree).
  let blackPoint: [number, number, number] = [0, 0, 0];
  const a2b = tags.A2B1 ?? tags.A2B0;
  const perceptual = tags.B2A0 ? readLut(profile, tags.B2A0) : lut;
  if (a2b) {
    const fwd = readLut(profile, a2b);
    if (fwd.inCh === 4 && fwd.outCh === 3) {
      const roundTrip = (via: Lut, L: number, a: number, bb: number): number => decodeLab(fwd, evalLut(fwd, evalLut(via, encodeLab(via, L, a, bb))))[0];
      let initial = 0;
      if (intent === 'relative') initial = Math.min(Math.max(roundTrip(perceptual, 0, 0, 0), 0), 50);
      blackPoint = destinationBlackPoint(initial, intent, (L) => roundTrip(lut, L, 0, 0));
    }
  }
  return {
    description: 'CMYK',
    blackPoint,
    fromXyz(x, yy, z) {
      const [L, a, b] = xyzToLab(x, yy, z);
      const out = evalLut(lut, encodeLab(lut, L, a, b));
      return [clamp01(out[0] as number), clamp01(out[1] as number), clamp01(out[2] as number), clamp01(out[3] as number)];
    },
  };
}

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

// ----- the converter -----

export interface RgbToCmykOptions {
  /** CMYK output profile (ICC bytes). */
  destination: Uint8Array;
  /** RGB source profile for DeviceRGB colours; default: the generated sRGB. */
  source?: Uint8Array | null;
  intent?: Intent;
  /** Black point compensation (relative colorimetric only; default true). */
  blackPointCompensation?: boolean;
  /** Exact black (0,0,0) becomes K only and exact white becomes no ink, instead of whatever the profile makes of them. */
  preserveBlackAndWhite?: boolean;
}

export interface RgbToCmyk {
  /** One colour, values 0..1. */
  convert(r: number, g: number, b: number): [number, number, number, number];
  /** Many pixels: 8-bit RGB triples in, 8-bit CMYK quadruples out (through a 33-point table, as colour engines do). */
  convertBuffer(rgb: Uint8Array): Uint8Array;
}

export function rgbToCmyk(options: RgbToCmykOptions): RgbToCmyk {
  const intent = options.intent ?? 'relative';
  const src = rgbSource(options.source ?? null);
  const dst = cmykDestination(options.destination, intent);
  const bpc = intent === 'relative' && options.blackPointCompensation !== false;
  const bp = dst.blackPoint;
  const ax = (D50[0] - bp[0]) / D50[0];
  const ay = (D50[1] - bp[1]) / D50[1];
  const az = (D50[2] - bp[2]) / D50[2];
  const keep = options.preserveBlackAndWhite === true;
  const convert = (r: number, g: number, b: number): [number, number, number, number] => {
    if (keep && r === 0 && g === 0 && b === 0) return [0, 0, 0, 1];
    if (keep && r === 1 && g === 1 && b === 1) return [0, 0, 0, 0];
    let [x, y, z] = src.toXyz(r, g, b);
    if (bpc) {
      x = ax * x + bp[0];
      y = ay * y + bp[1];
      z = az * z + bp[2];
    }
    return dst.fromXyz(x, y, z);
  };
  const N = 33;
  let grid: Float32Array | null = null;
  const build = (): Float32Array => {
    const g = new Float32Array(N * N * N * 4);
    let i = 0;
    for (let r = 0; r < N; r++) for (let gg = 0; gg < N; gg++) for (let b = 0; b < N; b++) {
      const c = convert(r / (N - 1), gg / (N - 1), b / (N - 1));
      g[i++] = c[0];
      g[i++] = c[1];
      g[i++] = c[2];
      g[i++] = c[3];
    }
    return g;
  };
  return {
    convert,
    convertBuffer(rgb) {
      grid ??= build();
      const out = new Uint8Array((rgb.length / 3) * 4);
      for (let p = 0, q = 0; p + 2 < rgb.length; p += 3, q += 4) {
        if (keep && rgb[p] === rgb[p + 1] && rgb[p] === rgb[p + 2] && (rgb[p] === 0 || rgb[p] === 255)) {
          out[q + 3] = rgb[p] === 0 ? 255 : 0;
          continue;
        }
        const fr = ((rgb[p] as number) / 255) * (N - 1);
        const fg = ((rgb[p + 1] as number) / 255) * (N - 1);
        const fb = ((rgb[p + 2] as number) / 255) * (N - 1);
        const r0 = Math.min(Math.floor(fr), N - 2);
        const g0 = Math.min(Math.floor(fg), N - 2);
        const b0 = Math.min(Math.floor(fb), N - 2);
        const dr = fr - r0;
        const dg = fg - g0;
        const db = fb - b0;
        const v = [0, 0, 0, 0];
        for (let m = 0; m < 8; m++) {
          const hr = m & 1;
          const hg = (m >> 1) & 1;
          const hb = (m >> 2) & 1;
          const w = (hr ? dr : 1 - dr) * (hg ? dg : 1 - dg) * (hb ? db : 1 - db);
          if (w === 0) continue;
          const o = (((r0 + hr) * N + (g0 + hg)) * N + (b0 + hb)) * 4;
          for (let k = 0; k < 4; k++) v[k] = (v[k] as number) + w * (grid[o + k] as number);
        }
        const c = Math.round(clamp01(v[0] as number) * 255);
        const m2 = Math.round(clamp01(v[1] as number) * 255);
        const y = Math.round(clamp01(v[2] as number) * 255);
        const k2 = Math.round(clamp01(v[3] as number) * 255);
        out[q] = c;
        out[q + 1] = m2;
        out[q + 2] = y;
        out[q + 3] = k2;
      }
      return out;
    },
  };
}
