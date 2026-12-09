/**
 * A small ASN.1 reader and writer for the parts of DER/BER that certificates, CMS signatures and PKCS#12 files use.
 * Reading accepts definite lengths and the indefinite lengths some signing products write; writing is DER.
 */

export interface Asn1 {
  /** Tag number (low five bits; high-tag-number forms are not used by these formats). */
  tag: number;
  /** 0 universal, 1 application, 2 context-specific, 3 private. */
  cls: number;
  constructed: boolean;
  /** The whole element: tag, length and content, exactly as read. */
  raw: Uint8Array;
  /** The content octets. */
  value: Uint8Array;
  /** The elements inside a constructed element. */
  children: Asn1[];
}

const MAX_DEPTH = 24;

export function parseAsn1(bytes: Uint8Array, offset = 0): Asn1 {
  const { node, end } = read(bytes, offset, 0);
  void end;
  return node;
}

/** All the elements laid end to end in `bytes`. */
export function parseAsn1All(bytes: Uint8Array): Asn1[] {
  const out: Asn1[] = [];
  let at = 0;
  while (at < bytes.length) {
    const { node, end } = read(bytes, at, 0);
    out.push(node);
    at = end;
  }
  return out;
}

function read(bytes: Uint8Array, offset: number, depth: number): { node: Asn1; end: number } {
  if (depth > MAX_DEPTH) throw new Error('ASN.1: nested too deeply');
  if (offset >= bytes.length) throw new Error('ASN.1: unexpected end of data');
  const first = bytes[offset] as number;
  const cls = first >> 6;
  const constructed = (first & 0x20) !== 0;
  const tag = first & 0x1f;
  if (tag === 0x1f) throw new Error('ASN.1: high tag numbers are not supported');
  let at = offset + 1;
  if (at >= bytes.length) throw new Error('ASN.1: truncated length');
  let len = bytes[at++] as number;
  let indefinite = false;
  if (len === 0x80) {
    if (!constructed) throw new Error('ASN.1: indefinite length on a primitive element');
    indefinite = true;
  } else if (len & 0x80) {
    const n = len & 0x7f;
    if (n > 4 || at + n > bytes.length) throw new Error('ASN.1: bad length');
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + (bytes[at++] as number);
  }
  const children: Asn1[] = [];
  let valueStart = at;
  let valueEnd: number;
  let end: number;
  if (indefinite) {
    valueStart = at;
    while (true) {
      if (at + 1 >= bytes.length) throw new Error('ASN.1: unterminated indefinite length');
      if (bytes[at] === 0 && bytes[at + 1] === 0) break;
      const child = read(bytes, at, depth + 1);
      children.push(child.node);
      at = child.end;
    }
    valueEnd = at;
    end = at + 2;
  } else {
    valueEnd = valueStart + len;
    if (valueEnd > bytes.length) throw new Error('ASN.1: element runs past the end of the data');
    end = valueEnd;
    if (constructed) {
      let p = valueStart;
      while (p < valueEnd) {
        const child = read(bytes.subarray(0, valueEnd), p, depth + 1);
        children.push(child.node);
        p = child.end;
      }
    }
  }
  return { node: { tag, cls, constructed, raw: bytes.subarray(offset, end), value: bytes.subarray(valueStart, valueEnd), children }, end };
}

export const isUniversal = (n: Asn1, tag: number): boolean => n.cls === 0 && n.tag === tag;
export const isContext = (n: Asn1, tag: number): boolean => n.cls === 2 && n.tag === tag;
export const TAG = { INTEGER: 2, BIT_STRING: 3, OCTET_STRING: 4, NULL: 5, OID: 6, UTF8: 12, SEQUENCE: 16, SET: 17, PRINTABLE: 19, T61: 20, IA5: 22, UTC: 23, GENERALIZED: 24, BMP: 30 } as const;

export function oidOf(n: Asn1): string {
  if (!isUniversal(n, TAG.OID) || n.value.length === 0) throw new Error('ASN.1: an object identifier was expected');
  const parts: string[] = [];
  let acc = 0;
  let first = true;
  for (const b of n.value) {
    acc = acc * 128 + (b & 0x7f);
    if (!(b & 0x80)) {
      if (first) {
        const a = acc < 80 ? Math.floor(acc / 40) : 2;
        parts.push(String(a), String(acc - a * 40));
        first = false;
      } else parts.push(String(acc));
      acc = 0;
    }
  }
  return parts.join('.');
}

/** The value of an INTEGER as a non-negative big number written in hex (leading zeros removed). */
export function integerHex(n: Asn1): string {
  const h = Array.from(n.value, (b) => b.toString(16).padStart(2, '0')).join('').replace(/^(00)+(?=.)/, '');
  return h;
}

/** An INTEGER small enough for a JavaScript number. */
export function integerOf(n: Asn1): number {
  let v = 0;
  for (const b of n.value) v = v * 256 + b;
  return v;
}

export function bitStringBytes(n: Asn1): Uint8Array {
  if (n.value.length === 0) return new Uint8Array(0);
  return n.value.subarray(1);
}

export function textOf(n: Asn1): string {
  if (n.tag === TAG.BMP) {
    let s = '';
    for (let i = 0; i + 1 < n.value.length; i += 2) s += String.fromCharCode(((n.value[i] as number) << 8) | (n.value[i + 1] as number));
    return s;
  }
  if (n.tag === TAG.UTF8) return new TextDecoder('utf-8').decode(n.value);
  return new TextDecoder('latin1').decode(n.value);
}

export function timeOf(n: Asn1): Date {
  const s = new TextDecoder('latin1').decode(n.value);
  const m = n.tag === TAG.UTC ? /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?Z$/.exec(s) : /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\.\d+)?Z$/.exec(s);
  if (!m) throw new Error('ASN.1: unreadable time');
  let year = Number(m[1]);
  if (n.tag === TAG.UTC) year += year >= 50 ? 1900 : 2000;
  return new Date(Date.UTC(year, Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] ?? '0')));
}

// ---------------------------------- writing ----------------------------------

function lengthBytes(n: number): Uint8Array {
  if (n < 0x80) return Uint8Array.of(n);
  const out: number[] = [];
  let v = n;
  while (v > 0) {
    out.unshift(v & 255);
    v = Math.floor(v / 256);
  }
  return Uint8Array.of(0x80 | out.length, ...out);
}
export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
export function tlv(firstByte: number, content: Uint8Array): Uint8Array {
  return concatBytes(Uint8Array.of(firstByte), lengthBytes(content.length), content);
}
export const seq = (...items: Uint8Array[]): Uint8Array => tlv(0x30, concatBytes(...items));
export const set = (...items: Uint8Array[]): Uint8Array => tlv(0x31, concatBytes(...items));
export const octets = (b: Uint8Array): Uint8Array => tlv(0x04, b);
export const nul = (): Uint8Array => Uint8Array.of(5, 0);
export const ctx = (n: number, content: Uint8Array, constructed = true): Uint8Array => tlv(0x80 | (constructed ? 0x20 : 0) | n, content);
export function oid(dotted: string): Uint8Array {
  const p = dotted.split('.').map(Number);
  const body: number[] = [(p[0] as number) * 40 + (p[1] as number)];
  for (const v of p.slice(2)) {
    const chunk: number[] = [v & 0x7f];
    let rest = Math.floor(v / 128);
    while (rest > 0) {
      chunk.unshift(0x80 | (rest & 0x7f));
      rest = Math.floor(rest / 128);
    }
    body.push(...chunk);
  }
  return tlv(0x06, Uint8Array.from(body));
}
export function integer(value: number | Uint8Array): Uint8Array {
  let bytes: number[];
  if (typeof value === 'number') {
    bytes = [];
    let v = value;
    do {
      bytes.unshift(v & 255);
      v = Math.floor(v / 256);
    } while (v > 0);
  } else bytes = Array.from(value);
  while (bytes.length > 1 && bytes[0] === 0 && !((bytes[1] as number) & 0x80)) bytes.shift();
  if ((bytes[0] as number) & 0x80) bytes.unshift(0);
  return tlv(0x02, Uint8Array.from(bytes));
}
export function utcTime(d: Date): Uint8Array {
  const p = (n: number, w = 2): string => String(n).padStart(w, '0');
  const y = d.getUTCFullYear();
  const body = y >= 1950 && y < 2050 ? `${p(y % 100)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z` : null;
  if (body) return tlv(0x17, new TextEncoder().encode(body));
  return tlv(0x18, new TextEncoder().encode(`${p(y, 4)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`));
}
