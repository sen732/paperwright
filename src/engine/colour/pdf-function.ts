/** Evaluation of PDF functions of one input (types 0, 2 and 3), enough to sample the colour ramp of an axial or radial shading. */

import { PDFArray, PDFDict, PDFRawStream, decodePDFRawStream, type PDFContext, type PDFObject } from 'pdf-lib';
import { N, arrayOf, dictOf, items, numberOf, resolve } from '../edit/pdf-objects';

export type Fn = (x: number) => number[];

const nums = (ctx: PDFContext, v: PDFObject | undefined): number[] | undefined => {
  const a = arrayOf(ctx, v);
  if (!a) return undefined;
  const out = items(a).map((x) => numberOf(ctx, x));
  return out.every((x): x is number => x !== undefined) ? out : undefined;
};
const clampTo = (x: number, lo: number, hi: number): number => Math.min(Math.max(x, Math.min(lo, hi)), Math.max(lo, hi));

/** A function of one input as a JavaScript function, or null when its type or shape is not supported. */
export function compileFunction(ctx: PDFContext, object: PDFObject | undefined, depth = 0): { fn: Fn; outputs: number; domain: [number, number] } | null {
  if (depth > 8) return null;
  const r = resolve(ctx, object);
  if (r instanceof PDFArray) {
    // an array of one-output functions
    const parts = items(r).map((f) => compileFunction(ctx, f, depth + 1));
    if (parts.length === 0 || parts.some((p) => p === null || p.outputs !== 1)) return null;
    const ok = parts as Array<{ fn: Fn; outputs: number; domain: [number, number] }>;
    return { fn: (x) => ok.map((p) => (p.fn(x)[0] as number)), outputs: ok.length, domain: ok[0]!.domain };
  }
  const d = r instanceof PDFRawStream ? r.dict : r instanceof PDFDict ? r : undefined;
  if (!d) return null;
  const type = numberOf(ctx, d.get(N('FunctionType')));
  const domain = nums(ctx, d.get(N('Domain')));
  if (!domain || domain.length !== 2) return null;
  const range = nums(ctx, d.get(N('Range')));
  const clipRange = (out: number[]): number[] => (range ? out.map((v, i) => (range[2 * i] !== undefined ? clampTo(v, range[2 * i] as number, range[2 * i + 1] as number) : v)) : out);
  const dom: [number, number] = [domain[0] as number, domain[1] as number];
  if (type === 2) {
    const c0 = nums(ctx, d.get(N('C0'))) ?? [0];
    const c1 = nums(ctx, d.get(N('C1'))) ?? [1];
    const n = numberOf(ctx, d.get(N('N'))) ?? 1;
    if (c0.length !== c1.length || c0.length === 0) return null;
    return { fn: (x) => clipRange(c0.map((a, i) => a + clampTo(x, dom[0], dom[1]) ** n * ((c1[i] as number) - a))), outputs: c0.length, domain: dom };
  }
  if (type === 3) {
    const fns = items(arrayOf(ctx, d.get(N('Functions'))));
    const bounds = nums(ctx, d.get(N('Bounds'))) ?? [];
    const encode = nums(ctx, d.get(N('Encode')));
    if (fns.length === 0 || bounds.length !== fns.length - 1 || !encode || encode.length !== fns.length * 2) return null;
    const subs = fns.map((f) => compileFunction(ctx, f, depth + 1));
    if (subs.some((s) => s === null)) return null;
    const ok = subs as Array<{ fn: Fn; outputs: number; domain: [number, number] }>;
    const outputs = ok[0]!.outputs;
    if (ok.some((s) => s.outputs !== outputs)) return null;
    const edges = [dom[0], ...bounds, dom[1]];
    return {
      outputs,
      domain: dom,
      fn: (x0) => {
        const x = clampTo(x0, dom[0], dom[1]);
        let k = ok.length - 1;
        for (let i = 0; i < ok.length; i++) {
          if (x < (edges[i + 1] as number) || i === ok.length - 1) {
            k = i;
            break;
          }
        }
        const lo = edges[k] as number;
        const hi = edges[k + 1] as number;
        const e0 = encode[2 * k] as number;
        const e1 = encode[2 * k + 1] as number;
        const t = hi === lo ? e0 : e0 + ((x - lo) * (e1 - e0)) / (hi - lo);
        return clipRange((ok[k] as { fn: Fn }).fn(t));
      },
    };
  }
  if (type === 0 && r instanceof PDFRawStream) {
    const size = nums(ctx, d.get(N('Size')));
    const bps = numberOf(ctx, d.get(N('BitsPerSample'))) ?? 0;
    if (!range || range.length < 2 || !size || size.length !== 1 || ![8, 16].includes(bps)) return null;
    const outputs = range.length / 2;
    const n = size[0] as number;
    if (n < 2) return null;
    const encode = nums(ctx, d.get(N('Encode'))) ?? [0, n - 1];
    const decode = nums(ctx, d.get(N('Decode'))) ?? range;
    let data: Uint8Array;
    try {
      data = decodePDFRawStream(r).decode();
    } catch {
      return null;
    }
    const bytes = bps / 8;
    if (data.length < n * outputs * bytes) return null;
    const max = 2 ** bps - 1;
    const sample = (i: number, j: number): number => {
      let v = 0;
      for (let b = 0; b < bytes; b++) v = v * 256 + (data[(i * outputs + j) * bytes + b] as number);
      return (decode[2 * j] as number) + (v / max) * ((decode[2 * j + 1] as number) - (decode[2 * j] as number));
    };
    return {
      outputs,
      domain: dom,
      fn: (x0) => {
        const x = clampTo(x0, dom[0], dom[1]);
        const e = dom[1] === dom[0] ? encode[0] as number : (encode[0] as number) + ((x - dom[0]) * ((encode[1] as number) - (encode[0] as number))) / (dom[1] - dom[0]);
        const p = clampTo(e, 0, n - 1);
        const i = Math.min(Math.floor(p), n - 2);
        const f = p - i;
        return clipRange(Array.from({ length: outputs }, (_, j) => sample(i, j) * (1 - f) + sample(i + 1, j) * f));
      },
    };
  }
  return null;
}
void dictOf;
