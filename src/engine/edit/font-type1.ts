/**
 * Type 1 font programs (/FontFile): emptying glyphs.
 *
 * The program is a clear-text part, an eexec-encrypted private part holding the subroutines and the CharStrings dictionary, and a
 * zero trailer. The private part is decrypted, every removed glyph's entry is deleted (so its name goes too), subroutines that no
 * remaining glyph can call are replaced by a bare `return`, the clear-text /Encoding lines that name removed glyphs are dropped,
 * and everything is encrypted again with the lengths updated. ASCII-hex eexec, PFB segments, glyphs built with `seac` and call
 * targets that cannot be followed make it return a reason instead.
 */

import { standardEncodingName } from '../content/fonts';

export class Type1Unsupported extends Error {}
const fail = (why: string): never => {
  throw new Type1Unsupported(why);
};

const C1 = 52845;
const C2 = 22719;

function decrypt(data: Uint8Array, key: number, skip: number): Uint8Array {
  let r = key;
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) {
    const c = data[i]!;
    out[i] = c ^ (r >> 8);
    r = ((c + r) * C1 + C2) & 0xffff;
  }
  return out.subarray(skip);
}

function encrypt(plain: Uint8Array, key: number, lead: number): Uint8Array {
  let r = key;
  const input = new Uint8Array(lead + plain.length);
  input.set(plain, lead);
  const out = new Uint8Array(input.length);
  for (let i = 0; i < input.length; i++) {
    const c = input[i]! ^ (r >> 8);
    out[i] = c;
    r = ((c + r) * C1 + C2) & 0xffff;
  }
  return out;
}

const latin = (b: Uint8Array): string => new TextDecoder('latin1').decode(b);
const bytesOf = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0) & 255);

interface Entry {
  /** Region in the decrypted private part: from the start of the entry to the end of its terminator. */
  start: number;
  end: number;
  /** Where the length digits and the binary are. */
  lenStart: number;
  binStart: number;
  binEnd: number;
  name?: string;
  index?: number;
  /** The text after the binary (terminator and line end), reused when the entry is rewritten. */
  tail?: string;
  /** The token that introduces the binary (RD or -|). */
  rd?: string;
}

export interface Type1 {
  clear: Uint8Array;
  trailer: Uint8Array;
  priv: Uint8Array;
  lenIV: number;
  subrs: Entry[];
  glyphs: Entry[];
}

export function readType1(raw: Uint8Array, length1: number, length2: number): Type1 {
  if (raw[0] === 0x80) fail('the font is in PFB segments');
  if (length1 <= 0 || length2 <= 0 || length1 + length2 > raw.length) fail('inconsistent Type 1 lengths');
  const clear = raw.subarray(0, length1);
  const cipher = raw.subarray(length1, length1 + length2);
  const trailer = raw.subarray(length1 + length2);
  if (!/eexec\s*$/.test(latin(clear.subarray(Math.max(0, clear.length - 12))))) fail('no eexec marker where expected');
  if (cipher.subarray(0, 4).every((c) => /[0-9a-fA-F\s]/.test(String.fromCharCode(c)))) fail('eexec section is in ASCII hex');
  const priv = decrypt(cipher, 55665, 4);
  const text = latin(priv);
  const lenIV = Number(/\/lenIV\s+(-?\d+)/.exec(text)?.[1] ?? 4);
  if (lenIV < 0) fail('unencrypted charstrings');
  const subrs: Entry[] = [];
  const glyphs: Entry[] = [];
  const subrsAt = text.indexOf('/Subrs');
  const csAt = text.indexOf('/CharStrings');
  if (csAt < 0) fail('no CharStrings');
  if (subrsAt >= 0) {
    const re = /dup\s+(\d+)\s+(\d+)\s+(RD|-\|)\s/g;
    re.lastIndex = subrsAt;
    for (let m = re.exec(text); m && m.index < csAt; m = re.exec(text)) {
      const len = Number(m[2]);
      const binStart = m.index + m[0].length;
      const binEnd = binStart + len;
      const tail = /^\s*(noaccess\s+put|readonly\s+put|NP|\|)\s?/.exec(text.slice(binEnd, binEnd + 24));
      if (!tail) fail('unexpected subroutine terminator');
      subrs.push({ start: m.index, end: binEnd + tail![0].length, lenStart: m.index + m[0].indexOf(m[2]!, 4), binStart, binEnd, index: Number(m[1]), tail: tail![0], rd: m[3] });
      re.lastIndex = binEnd;
    }
  }
  const re2 = /\/(\S+)\s+(\d+)\s+(RD|-\|)\s/g;
  re2.lastIndex = csAt + 12;
  for (let m = re2.exec(text); m; m = re2.exec(text)) {
    const len = Number(m[2]);
    const binStart = m.index + m[0].length;
    const binEnd = binStart + len;
    const tail = /^\s*(noaccess\s+def|readonly\s+def|ND|\|-)\s?/.exec(text.slice(binEnd, binEnd + 24));
    if (!tail) fail('unexpected glyph terminator');
    glyphs.push({ start: m.index, end: binEnd + tail![0].length, lenStart: m.index + 1 + m[1]!.length + (m[0].slice(1 + m[1]!.length).search(/\d/)), binStart, binEnd, name: m[1], tail: tail![0], rd: m[3] });
    re2.lastIndex = binEnd;
  }
  if (glyphs.length === 0) fail('no glyphs found');
  return { clear, trailer, priv, lenIV, subrs, glyphs };
}

export function type1GlyphNames(t: Type1): string[] {
  return t.glyphs.map((g) => g.name!);
}

function charstring(t: Type1, e: Entry): Uint8Array {
  return decrypt(t.priv.subarray(e.binStart, e.binEnd), 4330, t.lenIV);
}

interface Walk {
  subrs: Set<number>;
  glyphs: Set<string>;
}

function walk(t: Type1, start: Uint8Array, subrByIndex: Map<number, Entry>, seen: Walk, depth: number, stack: number[], ps: number[]): void {
  if (depth > 12) fail('subroutines nested too deeply');
  const b = start;
  let i = 0;
  while (i < b.length) {
    const b0 = b[i]!;
    if (b0 >= 32 && b0 <= 246) {
      stack.push(b0 - 139);
      i++;
    } else if (b0 >= 247 && b0 <= 250) {
      stack.push((b0 - 247) * 256 + b[i + 1]! + 108);
      i += 2;
    } else if (b0 >= 251 && b0 <= 254) {
      stack.push(-(b0 - 251) * 256 - b[i + 1]! - 108);
      i += 2;
    } else if (b0 === 255) {
      stack.push(((b[i + 1]! << 24) | (b[i + 2]! << 16) | (b[i + 3]! << 8) | b[i + 4]!) | 0);
      i += 5;
    } else if (b0 === 10) {
      const idx = stack.pop();
      if (idx === undefined) fail('a subroutine number is missing');
      seen.subrs.add(idx!);
      const sub = subrByIndex.get(idx!);
      if (!sub) fail('a call to a missing subroutine');
      walk(t, charstring(t, sub!), subrByIndex, seen, depth + 1, stack, ps);
      i++;
    } else if (b0 === 11 || b0 === 14) {
      return;
    } else if (b0 === 12) {
      const b1 = b[i + 1]!;
      if (b1 === 6) {
        const bchar = stack[stack.length - 2];
        const achar = stack[stack.length - 1];
        for (const c of [bchar, achar]) {
          const n = c === undefined ? null : standardEncodingName(c);
          if (n) seen.glyphs.add(n);
        }
        stack.length = 0;
      } else if (b1 === 16) {
        const other = stack.pop();
        const n = stack.pop();
        if (other === undefined || n === undefined || n! < 0 || n! > stack.length) fail('malformed callothersubr');
        const args = stack.splice(stack.length - n!, n!);
        if (other === 3) ps.push(args[0] ?? 3);
        else for (const a of args) ps.push(a);
      } else if (b1 === 17) stack.push(ps.pop() ?? 0);
      else if (b1 === 12) {
        const d = stack.pop();
        const a = stack.pop();
        stack.push(a !== undefined && d ? Math.trunc(a! / d!) : 0);
      } else stack.length = 0;
      i += 2;
    } else {
      stack.length = 0;
      i++;
    }
  }
}

/** Glyph names that must stay because a kept glyph uses them, and the subroutines kept glyphs can reach. */
export function type1Reach(t: Type1, kept: Iterable<string>): Walk {
  const byName = new Map(t.glyphs.map((g) => [g.name!, g]));
  const subrByIndex = new Map(t.subrs.map((s) => [s.index!, s]));
  const seen: Walk = { subrs: new Set([0, 1, 2, 3]), glyphs: new Set() };
  const todo = [...kept];
  const done = new Set<string>();
  while (todo.length > 0) {
    const name = todo.pop()!;
    if (done.has(name)) continue;
    done.add(name);
    const g = byName.get(name);
    if (!g) continue;
    const before = new Set(seen.glyphs);
    walk(t, charstring(t, g), subrByIndex, seen, 0, [], []);
    for (const n of seen.glyphs) if (!before.has(n)) todo.push(n);
  }
  return seen;
}

/** Rebuilds the font without the named glyphs. */
export function removeType1Glyphs(t: Type1, remove: ReadonlySet<string>): { bytes: Uint8Array; length1: number; length2: number; length3: number } {
  const keptNames = t.glyphs.map((g) => g.name!).filter((n) => !remove.has(n));
  const reach = type1Reach(t, keptNames);
  for (const n of reach.glyphs) if (remove.has(n)) fail(`a kept glyph is built from the removed glyph ${n}`);
  const edits: Array<{ start: number; end: number; with: Uint8Array }> = [];
  const priv = t.priv;
  const returnOnly = encrypt(Uint8Array.of(11), 4330, t.lenIV);
  for (const s of t.subrs) {
    if (reach.subrs.has(s.index!)) continue;
    edits.push({ start: s.start, end: s.end, with: concat([bytesOf(`dup ${s.index} ${returnOnly.length} ${s.rd} `), returnOnly, bytesOf(s.tail!)]) });
  }
  for (const g of t.glyphs) if (remove.has(g.name!)) edits.push({ start: g.start, end: g.end, with: new Uint8Array(0) });
  edits.sort((a, b) => a.start - b.start);
  const parts: Uint8Array[] = [];
  let at = 0;
  for (const e of edits) {
    parts.push(priv.subarray(at, e.start), e.with);
    at = e.end;
  }
  parts.push(priv.subarray(at));
  const newPriv = concat(parts);
  const cipher = encrypt(newPriv, 55665, 4);
  // clear-text /Encoding lines that give a removed glyph a code
  let clearText = latin(t.clear);
  for (const n of remove) clearText = clearText.replace(new RegExp(`dup\\s+\\d+\\s*/${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+put\\s*`, 'g'), '');
  const clear = bytesOf(clearText);
  return { bytes: concat([clear, cipher, t.trailer]), length1: clear.length, length2: cipher.length, length3: t.trailer.length };
}

function concat(list: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(list.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of list) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
