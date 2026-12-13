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
  if (type === 4 && r instanceof PDFRawStream && range && range.length >= 2) {
    let src: string;
    try {
      src = new TextDecoder('latin1').decode(decodePDFRawStream(r).decode());
    } catch {
      return null;
    }
    const program = parsePostScript(src);
    if (!program) return null;
    const outputs = range.length / 2;
    return {
      outputs,
      domain: dom,
      fn: (x0) => {
        const stack = [clampTo(x0, dom[0], dom[1])];
        runPostScript(program, stack);
        const out = stack.slice(-outputs);
        while (out.length < outputs) out.unshift(0);
        return clipRange(out);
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

type Node = number | string | Node[];

/** The PostScript calculator language of function type 4: numbers, operators and { } blocks. Null when anything else appears. */
function parsePostScript(src: string): Node[] | null {
  const tokens = src.replace(/%[^\r\n]*/g, ' ').match(/[{}]|[^\s{}]+/g);
  if (!tokens || tokens[0] !== '{') return null;
  let i = 1;
  const block = (depth: number): Node[] | null => {
    if (depth > 20) return null;
    const out: Node[] = [];
    while (i < tokens.length) {
      const t = tokens[i++] as string;
      if (t === '}') return out;
      if (t === '{') {
        const inner = block(depth + 1);
        if (!inner) return null;
        out.push(inner);
      } else if (/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(t)) out.push(Number(t));
      else if (OPS.has(t)) out.push(t);
      else return null;
    }
    return null;
  };
  const prog = block(0);
  return prog && i === tokens.length ? prog : null;
}

const OPS = new Set('abs add atan ceiling cos cvi cvr div exp floor idiv ln log mod mul neg round sin sqrt sub truncate and bitshift eq false ge gt le lt ne not or true xor copy dup exch index pop roll if ifelse'.split(' '));

function runPostScript(program: Node[], stack: number[], budget = { n: 100_000 }): void {
  const pop = (): number => {
    const v = stack.pop();
    if (v === undefined) throw new Error('stack underflow');
    return v;
  };
  for (let pc = 0; pc < program.length; pc++) {
    if (--budget.n < 0) throw new Error('too long');
    const t = program[pc] as Node;
    if (typeof t === 'number') {
      stack.push(t);
      continue;
    }
    if (Array.isArray(t)) {
      const next = program[pc + 1];
      if (next === 'if') {
        if (pop() !== 0) runPostScript(t, stack, budget);
        pc++;
      } else if (Array.isArray(next) && program[pc + 2] === 'ifelse') {
        runPostScript(pop() !== 0 ? t : next, stack, budget);
        pc += 2;
      } else throw new Error('stray block');
      continue;
    }
    switch (t) {
      case 'abs': stack.push(Math.abs(pop())); break;
      case 'add': { const b = pop(); stack.push(pop() + b); break; }
      case 'sub': { const b = pop(); stack.push(pop() - b); break; }
      case 'mul': { const b = pop(); stack.push(pop() * b); break; }
      case 'div': { const b = pop(); stack.push(pop() / b); break; }
      case 'idiv': { const b = pop(); stack.push(Math.trunc(pop() / b)); break; }
      case 'mod': { const b = pop(); stack.push(pop() % b); break; }
      case 'neg': stack.push(-pop()); break;
      case 'atan': { const den = pop(); const num = pop(); let a = (Math.atan2(num, den) * 180) / Math.PI; if (a < 0) a += 360; stack.push(a); break; }
      case 'ceiling': stack.push(Math.ceil(pop())); break;
      case 'floor': stack.push(Math.floor(pop())); break;
      case 'round': stack.push(Math.floor(pop() + 0.5)); break;
      case 'truncate': case 'cvi': stack.push(Math.trunc(pop())); break;
      case 'cvr': break;
      case 'cos': stack.push(Math.cos((pop() * Math.PI) / 180)); break;
      case 'sin': stack.push(Math.sin((pop() * Math.PI) / 180)); break;
      case 'exp': { const e = pop(); stack.push(pop() ** e); break; }
      case 'ln': stack.push(Math.log(pop())); break;
      case 'log': stack.push(Math.log10(pop())); break;
      case 'sqrt': stack.push(Math.sqrt(pop())); break;
      case 'and': { const b = pop(); stack.push(pop() & b); break; }
      case 'or': { const b = pop(); stack.push(pop() | b); break; }
      case 'xor': { const b = pop(); stack.push(pop() ^ b); break; }
      case 'not': { const v = pop(); stack.push(v === 0 ? 1 : v === 1 ? 0 : ~v); break; }
      case 'bitshift': { const sh = pop(); const v = pop(); stack.push(sh >= 0 ? v << sh : v >> -sh); break; }
      case 'eq': { const b = pop(); stack.push(pop() === b ? 1 : 0); break; }
      case 'ne': { const b = pop(); stack.push(pop() !== b ? 1 : 0); break; }
      case 'ge': { const b = pop(); stack.push(pop() >= b ? 1 : 0); break; }
      case 'gt': { const b = pop(); stack.push(pop() > b ? 1 : 0); break; }
      case 'le': { const b = pop(); stack.push(pop() <= b ? 1 : 0); break; }
      case 'lt': { const b = pop(); stack.push(pop() < b ? 1 : 0); break; }
      case 'true': stack.push(1); break;
      case 'false': stack.push(0); break;
      case 'pop': pop(); break;
      case 'dup': { const v = pop(); stack.push(v, v); break; }
      case 'exch': { const b = pop(); const a = pop(); stack.push(b, a); break; }
      case 'copy': { const n = pop(); if (n < 0 || n > stack.length) throw new Error('copy'); stack.push(...stack.slice(stack.length - n)); break; }
      case 'index': { const n = pop(); if (n < 0 || n >= stack.length) throw new Error('index'); stack.push(stack[stack.length - 1 - n] as number); break; }
      case 'roll': {
        const j = pop();
        const n = pop();
        if (n < 0 || n > stack.length) throw new Error('roll');
        if (n > 0) {
          const part = stack.splice(stack.length - n, n);
          const k = ((j % n) + n) % n;
          stack.push(...part.slice(n - k), ...part.slice(0, n - k));
        }
        break;
      }
      default: throw new Error(`operator ${String(t)}`);
    }
  }
}
