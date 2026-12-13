/**
 * A lossless reader for PDF content streams. Every operation records the byte range it occupies, so an edit replaces
 * just those bytes and everything else in the stream stays exactly as it was.
 *
 * The reader never guesses: anything it cannot be certain about (an inline image whose end is ambiguous, an unterminated
 * string or array, a stray delimiter) raises `ContentSyntaxError`, and callers then refuse to edit that stream.
 */

export class ContentSyntaxError extends Error {
  constructor(
    message: string,
    readonly offset: number,
  ) {
    super(`${message} (at byte ${offset})`);
  }
}

export type Token =
  | { t: 'num'; v: number; s: number; e: number }
  | { t: 'name'; v: string; s: number; e: number }
  | { t: 'str'; v: Uint8Array; hex: boolean; s: number; e: number }
  | { t: 'arr'; items: Token[]; s: number; e: number }
  | { t: 'dict'; items: Token[]; s: number; e: number }
  | { t: 'kw'; v: string; s: number; e: number };

export interface Op {
  op: string;
  args: Token[];
  /** First byte of the operation (its first operand) and the byte after its operator. */
  s: number;
  e: number;
}

const WS = new Set([0, 9, 10, 12, 13, 32]);
const DELIM = new Set([40, 41, 60, 62, 91, 93, 123, 125, 47, 37]);
const isWs = (c: number): boolean => WS.has(c);
const isRegular = (c: number): boolean => !WS.has(c) && !DELIM.has(c);
const hexVal = (c: number): number => (c >= 48 && c <= 57 ? c - 48 : c >= 65 && c <= 70 ? c - 55 : c >= 97 && c <= 102 ? c - 87 : -1);

const MAX_DEPTH = 32;
const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)$/;

class Reader {
  pos = 0;
  constructor(readonly b: Uint8Array) {}

  skipSpace(): void {
    for (;;) {
      const c = this.b[this.pos];
      if (c === undefined) return;
      if (isWs(c)) this.pos++;
      else if (c === 37) {
        while (this.pos < this.b.length && this.b[this.pos] !== 10 && this.b[this.pos] !== 13) this.pos++;
      } else return;
    }
  }

  /** The next token, or null at the end. A closing `]` or `>>` is returned as a keyword for the caller to match. */
  next(depth = 0): Token | null {
    if (depth > MAX_DEPTH) throw new ContentSyntaxError('nesting is too deep', this.pos);
    this.skipSpace();
    const s = this.pos;
    const c = this.b[s];
    if (c === undefined) return null;
    if (c === 47) return this.name(s);
    if (c === 40) return this.literal(s);
    if (c === 60) {
      if (this.b[s + 1] === 60) {
        this.pos += 2;
        const items: Token[] = [];
        for (;;) {
          const t = this.next(depth + 1);
          if (!t) throw new ContentSyntaxError('a dictionary is not closed', s);
          if (t.t === 'kw' && t.v === '>>') return { t: 'dict', items, s, e: this.pos };
          items.push(t);
        }
      }
      return this.hex(s);
    }
    if (c === 91) {
      this.pos++;
      const items: Token[] = [];
      for (;;) {
        const t = this.next(depth + 1);
        if (!t) throw new ContentSyntaxError('an array is not closed', s);
        if (t.t === 'kw' && t.v === ']') return { t: 'arr', items, s, e: this.pos };
        items.push(t);
      }
    }
    if (c === 93) return (this.pos++, { t: 'kw', v: ']', s, e: this.pos });
    if (c === 62) {
      if (this.b[s + 1] === 62) return ((this.pos += 2), { t: 'kw', v: '>>', s, e: this.pos });
      throw new ContentSyntaxError('a stray ">"', s);
    }
    if (c === 41 || c === 123 || c === 125) throw new ContentSyntaxError(`a stray "${String.fromCharCode(c)}"`, s);
    // A number or a keyword.
    while (this.pos < this.b.length && isRegular(this.b[this.pos] as number)) this.pos++;
    const word = String.fromCharCode(...this.b.subarray(s, this.pos));
    if (NUMBER.test(word)) return { t: 'num', v: Number(word), s, e: this.pos };
    return { t: 'kw', v: word, s, e: this.pos };
  }

  private name(s: number): Token {
    this.pos++;
    let out = '';
    while (this.pos < this.b.length && isRegular(this.b[this.pos] as number)) {
      const c = this.b[this.pos] as number;
      if (c === 35 && hexVal(this.b[this.pos + 1] ?? -1) >= 0 && hexVal(this.b[this.pos + 2] ?? -1) >= 0) {
        out += String.fromCharCode(hexVal(this.b[this.pos + 1] as number) * 16 + hexVal(this.b[this.pos + 2] as number));
        this.pos += 3;
      } else {
        out += String.fromCharCode(c);
        this.pos++;
      }
    }
    return { t: 'name', v: out, s, e: this.pos };
  }

  private literal(s: number): Token {
    this.pos++;
    const bytes: number[] = [];
    let depth = 1;
    while (this.pos < this.b.length) {
      const c = this.b[this.pos++] as number;
      if (c === 92) {
        const n = this.b[this.pos++];
        if (n === undefined) break;
        if (n === 110) bytes.push(10);
        else if (n === 114) bytes.push(13);
        else if (n === 116) bytes.push(9);
        else if (n === 98) bytes.push(8);
        else if (n === 102) bytes.push(12);
        else if (n >= 48 && n <= 55) {
          let v = n - 48;
          for (let i = 0; i < 2; i++) {
            const d = this.b[this.pos];
            if (d !== undefined && d >= 48 && d <= 55) (v = v * 8 + (d - 48), this.pos++);
            else break;
          }
          bytes.push(v & 255);
        } else if (n === 13) {
          if (this.b[this.pos] === 10) this.pos++;
        } else if (n === 10) {
          /* line continuation */
        } else bytes.push(n);
      } else if (c === 40) {
        depth++;
        bytes.push(c);
      } else if (c === 41) {
        depth--;
        if (depth === 0) return { t: 'str', v: Uint8Array.from(bytes), hex: false, s, e: this.pos };
        bytes.push(c);
      } else if (c === 13) {
        // An unescaped end of line inside a string reads as a single line feed.
        if (this.b[this.pos] === 10) this.pos++;
        bytes.push(10);
      } else bytes.push(c);
    }
    throw new ContentSyntaxError('a string is not closed', s);
  }

  private hex(s: number): Token {
    this.pos++;
    const digits: number[] = [];
    while (this.pos < this.b.length) {
      const c = this.b[this.pos++] as number;
      if (c === 62) {
        if (digits.length % 2 === 1) digits.push(0);
        const out = new Uint8Array(digits.length / 2);
        for (let i = 0; i < out.length; i++) out[i] = (digits[2 * i] as number) * 16 + (digits[2 * i + 1] as number);
        return { t: 'str', v: out, hex: true, s, e: this.pos };
      }
      if (isWs(c)) continue;
      const v = hexVal(c);
      if (v < 0) throw new ContentSyntaxError('a hexadecimal string has a character that is not a digit', this.pos - 1);
      digits.push(v);
    }
    throw new ContentSyntaxError('a hexadecimal string is not closed', s);
  }
}

/** Finds where an inline image's data ends. Throws when the end cannot be known for certain. */
function inlineImageEnd(b: Uint8Array, from: number, dict: Map<string, Token>): number {
  const filter = dict.get('F') ?? dict.get('Filter');
  const num = (key: string, long: string): number | undefined => {
    const t = dict.get(key) ?? dict.get(long);
    return t?.t === 'num' ? t.v : undefined;
  };
  // Without a filter the length follows from the image's own size, and that is exact.
  if (!filter) {
    const w = num('W', 'Width');
    const h = num('H', 'Height');
    const bpc = num('BPC', 'BitsPerComponent') ?? ((dict.get('IM') ?? dict.get('ImageMask'))?.t === 'kw' ? 1 : undefined);
    const cs = dict.get('CS') ?? dict.get('ColorSpace');
    const comps = (dict.get('IM') ?? dict.get('ImageMask'))?.t === 'kw' ? 1 : cs?.t === 'name' ? ({ G: 1, DeviceGray: 1, RGB: 3, DeviceRGB: 3, CMYK: 4, DeviceCMYK: 4 } as Record<string, number>)[cs.v] : undefined;
    if (w !== undefined && h !== undefined && bpc !== undefined && comps !== undefined) {
      const length = Math.ceil((w * comps * bpc) / 8) * h;
      let p = from + length;
      while (p < b.length && isWs(b[p] as number)) p++;
      if (b[p] === 69 && b[p + 1] === 73 && (p + 2 >= b.length || !isRegular(b[p + 2] as number))) return p + 2;
      throw new ContentSyntaxError('an inline image does not end where its size says', from);
    }
  }
  // Otherwise take the first "EI" that stands alone. If a second one could also be the end, the answer is not certain.
  const candidates: number[] = [];
  for (let p = from; p + 1 < b.length; p++) {
    if (b[p] === 69 && b[p + 1] === 73 && isWs(b[p - 1] ?? 0) && (p + 2 >= b.length || isWs(b[p + 2] as number))) {
      candidates.push(p + 2);
      if (candidates.length > 1) break;
    }
  }
  if (candidates.length === 0) throw new ContentSyntaxError('an inline image is not closed', from);
  if (candidates.length > 1) throw new ContentSyntaxError('an inline image has more than one possible end', from);
  return candidates[0] as number;
}

/** Splits a content stream into operations. */
export function parseContent(bytes: Uint8Array): Op[] {
  const r = new Reader(bytes);
  const ops: Op[] = [];
  let args: Token[] = [];
  for (let t = r.next(); t; t = r.next()) {
    if (t.t !== 'kw') {
      args.push(t);
      if (args.length > 4096) throw new ContentSyntaxError('too many operands', t.s);
      continue;
    }
    if (t.v === ']' || t.v === '>>') throw new ContentSyntaxError(`a stray "${t.v}"`, t.s);
    const s = args.length > 0 ? (args[0] as Token).s : t.s;
    if (t.v === 'BI') {
      // Key/value pairs up to ID, then raw data up to EI.
      const dict = new Map<string, Token>();
      let key: string | null = null;
      for (let k = r.next(); ; k = r.next()) {
        if (!k) throw new ContentSyntaxError('an inline image has no data', t.s);
        if (k.t === 'kw' && k.v === 'ID') break;
        if (key === null) {
          if (k.t !== 'name') throw new ContentSyntaxError('an inline image dictionary is malformed', k.s);
          key = k.v;
        } else {
          dict.set(key, k);
          key = null;
        }
      }
      // One whitespace byte follows ID, then the data.
      let from = r.pos;
      if (isWs(bytes[from] as number)) from += bytes[from] === 13 && bytes[from + 1] === 10 ? 2 : 1;
      const end = inlineImageEnd(bytes, from, dict);
      r.pos = end;
      ops.push({ op: 'BI', args: [], s: t.s, e: end });
      args = [];
      continue;
    }
    ops.push({ op: t.v, args, s, e: t.e });
    args = [];
  }
  if (args.length > 0) throw new ContentSyntaxError('operands without an operator at the end of the stream', (args[0] as Token).s);
  return ops;
}

const HEX = '0123456789ABCDEF';
/** A string operand as it is written back: always hexadecimal, which has no escapes to get wrong. */
export function hexString(bytes: Uint8Array): string {
  let out = '<';
  for (const b of bytes) out += HEX[b >> 4] + (HEX[b & 15] as string);
  return `${out}>`;
}

export function replaceRanges(source: Uint8Array, edits: Array<{ s: number; e: number; text: string; bytes?: Uint8Array }>): Uint8Array {
  const sorted = [...edits].sort((a, b) => a.s - b.s);
  const parts: Uint8Array[] = [];
  const enc = new TextEncoder();
  let at = 0;
  for (const edit of sorted) {
    if (edit.s < at || edit.e < edit.s) throw new ContentSyntaxError('overlapping edits', edit.s);
    parts.push(source.subarray(at, edit.s), edit.bytes ?? enc.encode(edit.text));
    at = edit.e;
  }
  parts.push(source.subarray(at));
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) (out.set(p, o), (o += p.length));
  return out;
}

/** The bytes of one operation with any `%` comments (outside strings) cut out. Inline images are copied untouched. */
function withoutComments(raw: Uint8Array): Uint8Array {
  const out: number[] = [];
  let depth = 0; // nesting inside a literal string
  let hex = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i] as number;
    if (depth > 0) {
      out.push(c);
      if (c === 92 && i + 1 < raw.length) out.push(raw[++i] as number);
      else if (c === 40) depth++;
      else if (c === 41) depth--;
      continue;
    }
    if (hex) {
      out.push(c);
      if (c === 62) hex = false;
      continue;
    }
    if (c === 40) {
      depth = 1;
      out.push(c);
    } else if (c === 60 && raw[i + 1] !== 60) {
      hex = true;
      out.push(c);
    } else if (c === 37) {
      while (i < raw.length && raw[i] !== 10 && raw[i] !== 13) i++;
      out.push(10);
    } else out.push(c);
  }
  return Uint8Array.from(out);
}

/**
 * The content stream rewritten as its operations alone, one per line: comments, stray whitespace and anything else between
 * operations is dropped (a comment can quote text that was removed). Null when the stream cannot be read.
 */
export function stripContentComments(bytes: Uint8Array): Uint8Array | null {
  let ops: Op[];
  try {
    ops = parseContent(bytes);
  } catch {
    return null;
  }
  const parts: Uint8Array[] = [];
  for (const op of ops) {
    const raw = bytes.subarray(op.s, op.e);
    parts.push(op.op === 'BI' ? raw : withoutComments(raw), Uint8Array.of(10));
  }
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
