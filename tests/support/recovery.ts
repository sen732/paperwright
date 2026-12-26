/** Independent ways of looking for text in an output PDF: poppler, qpdf's uncompressed form, and a reopen/save round trip. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inflateSync } from 'node:zlib';
import { PDFDocument } from 'pdf-lib';
import { imageMagick } from './image-convert';

function inTemp<T>(bytes: Uint8Array, work: (file: string, dir: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-rec-'));
  try {
    const file = path.join(dir, 'in.pdf');
    fs.writeFileSync(file, bytes);
    return work(file, dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
export const extractedText = (bytes: Uint8Array, page?: number): string =>
  inTemp(bytes, (file) => {
    const args = page ? ['-raw', '-f', String(page), '-l', String(page), file, '-'] : ['-raw', file, '-'];
    const r = spawnSync('pdftotext', args, { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  });
/** The whole file with every stream decompressed and object streams opened, as latin1 text, plus the raw bytes. */
export const fileText = (bytes: Uint8Array): string =>
  inTemp(bytes, (file, dir) => {
    const out = path.join(dir, 'q.pdf');
    const r = spawnSync('qpdf', ['--qdf', '--object-streams=disable', '--stream-data=uncompress', file, out], { encoding: 'utf8' });
    assert.ok(r.status === 0 || r.status === 3, r.stderr);
    return `${fs.readFileSync(out).toString('latin1')}\n${Buffer.from(bytes).toString('latin1')}`;
  });
/**
 * File carving: every stream-looking span in the raw bytes, whether or not any live object points at it, is inflated when it
 * is zlib data. This is what an attacker does with a file that still holds earlier revisions or orphaned objects, which a
 * PDF reader (and qpdf's normalised output) does not show. Returns the raw bytes and all inflated spans as latin1 text.
 */
export function carvedText(bytes: Uint8Array): string {
  const raw = Buffer.from(bytes);
  const text = raw.toString('latin1');
  const out: string[] = [text];
  const re = /stream\r?\n/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const start = m.index + m[0].length;
    const end = text.indexOf('endstream', start);
    if (end < 0) break;
    const span = raw.subarray(start, end);
    for (const trim of [0, 1, 2]) {
      for (const decoded of decodings(span.subarray(0, span.length - trim), 3)) out.push(decoded.toString('latin1'));
    }
  }
  return out.join('\n');
}

/** The raw file and every decoded stream span in it, as buffers (for looking for binary data such as picture pixels). */
export function carvedBuffers(bytes: Uint8Array): Buffer[] {
  const raw = Buffer.from(bytes);
  const text = raw.toString('latin1');
  const out: Buffer[] = [raw];
  const re = /stream\r?\n/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const start = m.index + m[0].length;
    const end = text.indexOf('endstream', start);
    if (end < 0) break;
    const span = raw.subarray(start, end);
    for (const trim of [0, 1, 2]) out.push(...decodings(span.subarray(0, span.length - trim), 3));
  }
  return out;
}
/** Whether `chunk` (a distinctive run of picture bytes) can be found anywhere in the file or in any decoded stream of it. */
export const containsBytes = (bytes: Uint8Array, chunk: Uint8Array): boolean => carvedBuffers(bytes).some((b) => b.includes(Buffer.from(chunk)));

/** Every way a span can be decoded by the PDF filters (alone or chained, up to `depth` steps): Flate, ASCIIHex, ASCII85, RunLength, LZW. */
function decodings(span: Buffer, depth: number): Buffer[] {
  if (depth === 0) return [];
  const results: Buffer[] = [];
  const attempts: Array<() => Buffer | null> = [
    () => {
      try {
        return inflateSync(span);
      } catch {
        return null;
      }
    },
    () => asciiHex(span),
    () => ascii85(span),
    () => runLength(span),
    () => lzw(span),
  ];
  for (const attempt of attempts) {
    const out = attempt();
    if (out && out.length > 0) {
      results.push(out);
      results.push(...decodings(out, depth - 1));
    }
  }
  return results;
}
function asciiHex(b: Buffer): Buffer | null {
  const t = b.toString('latin1').replace(/\s+/g, '');
  const end = t.indexOf('>');
  const h = end >= 0 ? t.slice(0, end) : t;
  if (h.length < 4 || !/^[0-9a-fA-F]+$/.test(h)) return null;
  return Buffer.from(h.length % 2 ? `${h}0` : h, 'hex');
}
function ascii85(b: Buffer): Buffer | null {
  let t = b.toString('latin1').replace(/\s+/g, '');
  if (t.startsWith('<~')) t = t.slice(2);
  const end = t.indexOf('~>');
  if (end >= 0) t = t.slice(0, end);
  if (t.length < 5 || /[^!-uz]/.test(t)) return null;
  const out: number[] = [];
  let group: number[] = [];
  const flush = (n: number): void => {
    let v = 0;
    for (let i = 0; i < 5; i++) v = v * 85 + ((group[i] ?? 117) - 33 + (i < n ? 0 : 0));
    const four = [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
    out.push(...four.slice(0, n - 1));
  };
  for (const ch of t) {
    if (ch === 'z' && group.length === 0) {
      out.push(0, 0, 0, 0);
      continue;
    }
    group.push(ch.charCodeAt(0));
    if (group.length === 5) {
      flush(5);
      group = [];
    }
  }
  if (group.length > 1) flush(group.length);
  return Buffer.from(out);
}
function runLength(b: Buffer): Buffer | null {
  const out: number[] = [];
  let i = 0;
  while (i < b.length) {
    const n = b[i++] as number;
    if (n === 128) break;
    if (n < 128) {
      if (i + n + 1 > b.length) return null;
      for (let k = 0; k <= n; k++) out.push(b[i + k] as number);
      i += n + 1;
    } else {
      if (i >= b.length) return null;
      for (let k = 0; k < 257 - n; k++) out.push(b[i] as number);
      i++;
    }
  }
  return Buffer.from(out);
}
/** PDF LZW (early change 1, 9 to 12 bit codes, MSB first). */
function lzw(b: Buffer): Buffer | null {
  const out: number[] = [];
  let table: number[][] = [];
  const reset = (): void => {
    table = [];
    for (let i = 0; i < 256; i++) table.push([i]);
    table.push([], []);
  };
  reset();
  let bits = 9;
  let acc = 0;
  let have = 0;
  let prev: number[] | null = null;
  for (const byte of b) {
    acc = (acc << 8) | byte;
    have += 8;
    while (have >= bits) {
      const code = (acc >> (have - bits)) & ((1 << bits) - 1);
      have -= bits;
      acc &= (1 << have) - 1;
      if (code === 256) {
        reset();
        bits = 9;
        prev = null;
        continue;
      }
      if (code === 257) return Buffer.from(out);
      let entry: number[];
      if (code < table.length) entry = table[code] as number[];
      else if (prev && code === table.length) entry = [...prev, prev[0] as number];
      else return out.length > 0 ? Buffer.from(out) : null;
      out.push(...entry);
      if (prev) table.push([...prev, entry[0] as number]);
      prev = entry;
      const size = table.length + 1;
      bits = size >= 2048 ? 12 : size >= 1024 ? 11 : size >= 512 ? 10 : 9;
    }
  }
  return out.length > 0 ? Buffer.from(out) : null;
}

/** OCR of a rendered page: what a person (or a scanner) reading the picture of the page could read. */
export function ocrPage(bytes: Uint8Array, page = 1, dpi = 150): string {
  return inTemp(bytes, (file, dir) => {
    const stem = path.join(dir, 'pg');
    const r = spawnSync('pdftoppm', ['-r', String(dpi), '-f', String(page), '-l', String(page), '-png', file, stem], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const png = fs.readdirSync(dir).find((f) => f.startsWith('pg') && f.endsWith('.png')) as string;
    return spawnSync('tesseract', [path.join(dir, png), '-', '--psm', '6'], { encoding: 'utf8' }).stdout;
  });
}
/** OCR of every picture stored in the file (what an attacker gets by extracting the images instead of looking at the page). */
export function ocrImages(bytes: Uint8Array): string {
  return inTemp(bytes, (file, dir) => {
    spawnSync('pdfimages', ['-png', file, path.join(dir, 'img')], { encoding: 'utf8' });
    const texts: string[] = [];
    for (const f of fs.readdirSync(dir).filter((n) => n.startsWith('img') && n.endsWith('.png'))) {
      texts.push(spawnSync('tesseract', [path.join(dir, f), '-', '--psm', '6'], { encoding: 'utf8' }).stdout);
      // Stencil masks and soft masks come out as separate images; also try the inverted picture.
      const inv = path.join(dir, `inv-${f}`);
      imageMagick([path.join(dir, f), '-negate', inv]);
      if (fs.existsSync(inv)) texts.push(spawnSync('tesseract', [inv, '-', '--psm', '6'], { encoding: 'utf8' }).stdout);
    }
    return texts.join('\n');
  });
}
/** The ways a string can sit in a PDF file: plain, hex, UTF-16 (either byte order, with or without a byte order mark, raw or as hex). */
const encodings = (s: string): string[] => {
  const be = Buffer.from(s, 'utf16le').swap16();
  const bom = Buffer.from([0xfe, 0xff]);
  return [
    s,
    Buffer.from(s, 'latin1').toString('hex'),
    Buffer.from(s, 'utf16le').toString('latin1'),
    be.toString('latin1'),
    be.toString('hex'),
    Buffer.concat([bom, be]).toString('latin1'),
    Buffer.concat([bom, be]).toString('hex'),
  ];
};

/** Fails when `secret` can be found anywhere in the file in any plain, hex or UTF-16 form, in extracted text, or after a reopen and save. */
export async function assertUnrecoverable(bytes: Uint8Array, secret: string, where: string): Promise<void> {
  const check = (b: Uint8Array, stage: string): void => {
    const all = `${fileText(b)}\n${carvedText(b)}`.toLowerCase();
    for (const form of encodings(secret)) assert.ok(!all.includes(form.toLowerCase()), `${where} (${stage}): "${secret}" found in the file (as ${JSON.stringify(form.slice(0, 40))})`);
    assert.ok(!extractedText(b).replace(/\s+/g, '').toLowerCase().includes(secret.replace(/\s+/g, '').toLowerCase()), `${where} (${stage}): "${secret}" found by text extraction`);
  };
  check(bytes, 'output');
  const reopened = await (await PDFDocument.load(bytes)).save({ useObjectStreams: false });
  check(reopened, 'reopened and saved');
  const q = inTemp(bytes, (file) => spawnSync('qpdf', ['--check', file], { encoding: 'utf8' }));
  assert.ok(q.status === 0 || q.status === 3, `${where}: qpdf --check: ${q.stdout}${q.stderr}`);
}
