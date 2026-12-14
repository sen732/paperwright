/**
 * A small ZIP writer for the Office formats (which are ZIP packages). Entries are deflated when the platform offers
 * CompressionStream (browsers, Node 18+) and stored otherwise; both are plain ZIP that every reader accepts. No directory entries,
 * no encryption, no ZIP64 (a package over 4 GB or with over 65,535 parts is refused).
 */

import { PaperwrightError } from '../../shared/errors';

export interface ZipEntry {
  name: string;
  data: Uint8Array;
}

let table: Uint32Array | null = null;
export function crc32(data: Uint8Array): number {
  if (!table) {
    table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) crc = (table[(crc ^ (data[i] as number)) & 0xff] as number) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

async function deflateRaw(data: Uint8Array): Promise<Uint8Array | null> {
  const C = (globalThis as { CompressionStream?: new (f: string) => { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> } }).CompressionStream;
  if (!C) return null;
  try {
    const cs = new C('deflate-raw');
    const writer = cs.writable.getWriter();
    void writer.write(data).then(() => writer.close());
    const chunks: Uint8Array[] = [];
    const reader = cs.readable.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
    let o = 0;
    for (const c of chunks) (out.set(c, o), (o += c.length));
    return out;
  } catch {
    return null;
  }
}

const u16 = (n: number): number[] => [n & 255, (n >>> 8) & 255];
const u32 = (n: number): number[] => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];

/** Builds a ZIP. Entry names are checked: relative, no "..", no backslashes, unique. */
export async function zip(entries: ZipEntry[], now = new Date()): Promise<Uint8Array> {
  if (entries.length > 65000) throw new PaperwrightError('edit-invalid-selection', 'The package has too many parts.');
  const seen = new Set<string>();
  const enc = new TextEncoder();
  const dosTime = ((now.getHours() & 31) << 11) | ((now.getMinutes() & 63) << 5) | ((now.getSeconds() >> 1) & 31);
  const dosDate = (((now.getFullYear() - 1980) & 127) << 9) | (((now.getMonth() + 1) & 15) << 5) | (now.getDate() & 31);
  const parts: Uint8Array[] = [];
  const central: number[][] = [];
  let offset = 0;
  for (const e of entries) {
    if (e.name.length === 0 || e.name.startsWith('/') || e.name.includes('\\') || e.name.split('/').includes('..') || seen.has(e.name)) throw new PaperwrightError('edit-invalid-selection', `A package part has an invalid name: ${e.name.slice(0, 60)}`);
    seen.add(e.name);
    const name = enc.encode(e.name);
    const crc = crc32(e.data);
    const packed = e.data.length > 64 ? await deflateRaw(e.data) : null;
    const useDeflate = packed !== null && packed.length < e.data.length;
    const body = useDeflate ? (packed as Uint8Array) : e.data;
    const method = useDeflate ? 8 : 0;
    if (body.length > 0xfffffff0 || offset > 0xfffffff0) throw new PaperwrightError('edit-invalid-selection', 'The package is too large.');
    const local = Uint8Array.from([...u32(0x04034b50), ...u16(20), ...u16(0x0800), ...u16(method), ...u16(dosTime), ...u16(dosDate), ...u32(crc), ...u32(body.length), ...u32(e.data.length), ...u16(name.length), ...u16(0), ...name]);
    parts.push(local, body);
    central.push([...u32(0x02014b50), ...u16(20), ...u16(20), ...u16(0x0800), ...u16(method), ...u16(dosTime), ...u16(dosDate), ...u32(crc), ...u32(body.length), ...u32(e.data.length), ...u16(name.length), ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u32(0), ...u32(offset), ...name]);
    offset += local.length + body.length;
  }
  const dir = Uint8Array.from(central.flat());
  const end = Uint8Array.from([...u32(0x06054b50), ...u16(0), ...u16(0), ...u16(entries.length), ...u16(entries.length), ...u32(dir.length), ...u32(offset), ...u16(0)]);
  parts.push(dir, end);
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) (out.set(p, o), (o += p.length));
  return out;
}

/** XML text with the five special characters escaped and characters XML cannot hold removed. */
export function esc(text: string): string {
  let out = '';
  for (const ch of text) {
    const cp = ch.codePointAt(0) as number;
    if (cp === 9 || cp === 10 || cp === 13 || (cp >= 0x20 && cp <= 0xd7ff) || (cp >= 0xe000 && cp <= 0xfffd) || cp >= 0x10000) {
      out += ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : ch === '"' ? '&quot;' : ch === "'" ? '&apos;' : ch;
    }
  }
  return out;
}
