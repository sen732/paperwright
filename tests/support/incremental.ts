/** Appends a revision (incremental update) to a PDF that uses a classic cross-reference table, the way other software changes signed files. */

import type { PDFObject } from 'pdf-lib';

const enc = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0) & 255);
const latin1 = (b: Uint8Array): string => Buffer.from(b).toString('latin1');

export interface NewObject {
  num: number;
  /** The object's PDF syntax (a dictionary, an array ...) or an object from pdf-lib. */
  body: string | PDFObject;
  /** Stream data, when the object is a stream (the dictionary must name /Length). */
  stream?: Uint8Array;
}

export function appendRevision(base: Uint8Array, objects: NewObject[], extraTrailer = ''): Uint8Array {
  const text = latin1(base);
  const starts = [...text.matchAll(/startxref\s+(\d+)\s+%%EOF\s*$/g)];
  const prev = Number(starts[starts.length - 1]?.[1]);
  const trailers = [...text.matchAll(/trailer\s*<<([\s\S]*?)>>\s*startxref/g)];
  const lastTrailer = trailers[trailers.length - 1]?.[1] ?? '';
  const root = /\/Root\s+(\d+ \d+ R)/.exec(lastTrailer)?.[1] ?? /\/Root\s+(\d+ \d+ R)/.exec(text)?.[1];
  const size = Math.max(...[...text.matchAll(/\/Size\s+(\d+)/g)].map((m) => Number(m[1])));
  if (!root || !Number.isFinite(prev) || !Number.isFinite(size)) throw new Error('this helper needs a classic cross-reference table');
  const parts: Uint8Array[] = [base, enc('\n')];
  let at = base.length + 1;
  const offsets = new Map<number, number>();
  for (const o of objects) {
    const body = typeof o.body === 'string' ? o.body : o.body.toString();
    const chunk = o.stream ? [enc(`${o.num} 0 obj\n${body}\nstream\n`), o.stream, enc('\nendstream\nendobj\n')] : [enc(`${o.num} 0 obj\n${body}\nendobj\n`)];
    offsets.set(o.num, at);
    for (const c of chunk) {
      parts.push(c);
      at += c.length;
    }
  }
  const nums = [...offsets.keys()].sort((a, b) => a - b);
  let xref = 'xref\n';
  for (const n of nums) xref += `${n} 1\n${String(offsets.get(n)).padStart(10, '0')} 00000 n \n`;
  const newSize = Math.max(size, ...nums.map((n) => n + 1));
  xref += `trailer\n<< /Size ${newSize} /Root ${root} /Prev ${prev} ${extraTrailer}>>\nstartxref\n${at}\n%%EOF\n`;
  parts.push(enc(xref));
  return Uint8Array.from(Buffer.concat(parts));
}
