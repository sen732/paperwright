/**
 * Compact Font Format (CFF) programs: reading just enough to empty glyphs in place.
 *
 * Emptying never moves anything. A removed glyph's charstring is overwritten with `endchar` bytes of the same length, and
 * subroutines that no remaining glyph can reach are overwritten with `return` bytes of the same length, so every offset in the
 * file stays valid and nothing can be left half-rewritten. Glyph names of removed glyphs are cleared where the charset allows it
 * in place (format 0). Anything this reader does not fully understand returns a reason and the caller refuses.
 */

import { CFF_STANDARD_STRINGS } from './cff-strings';

type Dict = Map<number, number[]>;

interface Index {
  /** Absolute [start, end) of each object. */
  items: Array<[number, number]>;
  /** Offset just past the INDEX. */
  end: number;
}

export interface Cff {
  bytes: Uint8Array;
  glyphCount: number;
  isCid: boolean;
  /** SID (name-keyed) or CID (CID-keyed) of each glyph, gid 0 first. */
  charset: number[];
  charsetFormat: number;
  charsetOffset: number;
  strings: Index;
  gsubrs: Index;
  charstrings: Index;
  /** Per font dict: local subrs, and the font dict a glyph uses. */
  localSubrs: Index[];
  fdOf: (gid: number) => number;
  topDict: Dict;
}

const fail = (why: string): never => {
  throw new CffUnsupported(why);
};

export class CffUnsupported extends Error {}

function readIndex(b: Uint8Array, at: number): Index {
  if (at + 2 > b.length) fail('truncated INDEX');
  const count = (b[at]! << 8) | b[at + 1]!;
  if (count === 0) return { items: [], end: at + 2 };
  const offSize = b[at + 2]!;
  if (offSize < 1 || offSize > 4) fail('bad INDEX offset size');
  const offs: number[] = [];
  for (let i = 0; i <= count; i++) {
    let v = 0;
    for (let k = 0; k < offSize; k++) v = v * 256 + (b[at + 3 + i * offSize + k] ?? fail('truncated INDEX'));
    offs.push(v);
  }
  const base = at + 3 + (count + 1) * offSize - 1;
  const items: Array<[number, number]> = [];
  for (let i = 0; i < count; i++) {
    const s = base + offs[i]!;
    const e = base + offs[i + 1]!;
    if (e < s || e > b.length) fail('INDEX object outside the font');
    items.push([s, e]);
  }
  return { items, end: base + offs[count]! };
}

function readDict(b: Uint8Array, start: number, end: number): Dict {
  const out: Dict = new Map();
  let stack: number[] = [];
  let i = start;
  while (i < end) {
    const b0 = b[i]!;
    if (b0 <= 21) {
      let op = b0;
      i++;
      if (b0 === 12) {
        op = 1200 + (b[i] ?? 0);
        i++;
      }
      out.set(op, stack);
      stack = [];
    } else if (b0 === 28) {
      stack.push((((b[i + 1]! << 8) | b[i + 2]!) << 16) >> 16);
      i += 3;
    } else if (b0 === 29) {
      stack.push(((b[i + 1]! << 24) | (b[i + 2]! << 16) | (b[i + 3]! << 8) | b[i + 4]!) | 0);
      i += 5;
    } else if (b0 === 30) {
      i++;
      while (i < end) {
        const v = b[i++]!;
        if ((v & 15) === 15 || v >> 4 === 15) break;
      }
      stack.push(0);
    } else if (b0 >= 32 && b0 <= 246) {
      stack.push(b0 - 139);
      i++;
    } else if (b0 >= 247 && b0 <= 250) {
      stack.push((b0 - 247) * 256 + b[i + 1]! + 108);
      i += 2;
    } else if (b0 >= 251 && b0 <= 254) {
      stack.push(-(b0 - 251) * 256 - b[i + 1]! - 108);
      i += 2;
    } else fail('unknown DICT byte');
  }
  return out;
}

export function readCff(b: Uint8Array): Cff {
  if (b.length < 4 || b[0] !== 1) fail('not a CFF 1 font');
  const hdr = b[2]!;
  const names = readIndex(b, hdr);
  const tops = readIndex(b, names.end);
  if (tops.items.length !== 1) fail('more than one font in the CFF file');
  const strings = readIndex(b, tops.end);
  const gsubrs = readIndex(b, strings.end);
  const [ts, te] = tops.items[0]!;
  const top = readDict(b, ts, te);
  const csOff = top.get(17)?.[0];
  if (csOff === undefined) fail('no CharStrings');
  const charstrings = readIndex(b, csOff!);
  const glyphCount = charstrings.items.length;
  const isCid = top.has(1230);
  const csetOff = top.get(15)?.[0] ?? 0;
  const charset: number[] = [0];
  let charsetFormat = -1;
  if (csetOff <= 2) {
    if (isCid || csetOff !== 0) fail('predefined charset');
    for (let g = 1; g < glyphCount; g++) charset.push(g);
  } else {
    charsetFormat = b[csetOff]!;
    let p = csetOff + 1;
    if (charsetFormat === 0) {
      for (let g = 1; g < glyphCount; g++) {
        charset.push((b[p]! << 8) | b[p + 1]!);
        p += 2;
      }
    } else if (charsetFormat === 1 || charsetFormat === 2) {
      while (charset.length < glyphCount) {
        const first = (b[p]! << 8) | b[p + 1]!;
        const left = charsetFormat === 1 ? b[p + 2]! : (b[p + 2]! << 8) | b[p + 3]!;
        p += charsetFormat === 1 ? 3 : 4;
        for (let k = 0; k <= left && charset.length < glyphCount; k++) charset.push(first + k);
        if (p > b.length) fail('truncated charset');
      }
    } else fail('unknown charset format');
  }
  // local subrs
  const localSubrs: Index[] = [];
  const privateSubrs = (dict: Dict): Index => {
    const pv = dict.get(18);
    if (!pv || pv.length < 2) return { items: [], end: 0 };
    const [size, off] = pv as [number, number];
    const priv = readDict(b, off, off + size);
    const sub = priv.get(19)?.[0];
    return sub === undefined ? { items: [], end: 0 } : readIndex(b, off + sub);
  };
  let fdOf: (gid: number) => number = () => 0;
  if (isCid) {
    const fdArrayOff = top.get(1236)?.[0];
    const fdSelectOff = top.get(1237)?.[0];
    if (fdArrayOff === undefined || fdSelectOff === undefined) fail('CID-keyed font without FDArray or FDSelect');
    const fds = readIndex(b, fdArrayOff!);
    for (const [s, e] of fds.items) localSubrs.push(privateSubrs(readDict(b, s, e)));
    const fmt = b[fdSelectOff!]!;
    const sel: number[] = [];
    if (fmt === 0) for (let g = 0; g < glyphCount; g++) sel.push(b[fdSelectOff! + 1 + g]!);
    else if (fmt === 3) {
      const n = (b[fdSelectOff! + 1]! << 8) | b[fdSelectOff! + 2]!;
      let p = fdSelectOff! + 3;
      for (let r = 0; r < n; r++) {
        const first = (b[p]! << 8) | b[p + 1]!;
        const fd = b[p + 2]!;
        const next = (b[p + 3]! << 8) | b[p + 4]!;
        for (let g = first; g < next; g++) sel[g] = fd;
        p += 3;
      }
    } else fail('unknown FDSelect format');
    fdOf = (g) => sel[g] ?? 0;
  } else localSubrs.push(privateSubrs(top));
  return { bytes: b, glyphCount, isCid, charset, charsetFormat, charsetOffset: csetOff, strings, gsubrs, charstrings, localSubrs, fdOf, topDict: top };
}

/** The name of a glyph in a name-keyed font. */
export function cffGlyphName(cff: Cff, gid: number): string | null {
  if (cff.isCid) return null;
  const sid = cff.charset[gid];
  if (sid === undefined) return null;
  if (sid < 391) return CFF_STANDARD_STRINGS[sid] ?? null;
  const item = cff.strings.items[sid - 391];
  return item ? new TextDecoder('latin1').decode(cff.bytes.subarray(item[0], item[1])) : null;
}

const bias = (n: number): number => (n < 1240 ? 107 : n < 33900 ? 1131 : 32768);

/** Subroutines (global, per font dict local) reachable from the given glyphs. Throws CffUnsupported when a call cannot be followed. */
function reachable(cff: Cff, glyphs: Iterable<number>): { globals: Set<number>; locals: Array<Set<number>> } {
  const globals = new Set<number>();
  const locals: Array<Set<number>> = cff.localSubrs.map(() => new Set<number>());
  const b = cff.bytes;
  for (const g of glyphs) {
    const item = cff.charstrings.items[g];
    if (!item) continue;
    const fd = cff.fdOf(g);
    const state = { stems: 0, calls: 0, dynamic: false };
    const run = (s: number, e: number, depth: number, stack: number[]): void => {
      if (depth > 10) fail('subroutines nested too deeply');
      let i = s;
      while (i < e) {
        const b0 = b[i]!;
        if (b0 === 28) {
          stack.push((((b[i + 1]! << 8) | b[i + 2]!) << 16) >> 16);
          i += 3;
        } else if (b0 >= 32 && b0 <= 246) {
          stack.push(b0 - 139);
          i++;
        } else if (b0 >= 247 && b0 <= 250) {
          stack.push((b0 - 247) * 256 + b[i + 1]! + 108);
          i += 2;
        } else if (b0 >= 251 && b0 <= 254) {
          stack.push(-(b0 - 251) * 256 - b[i + 1]! - 108);
          i += 2;
        } else if (b0 === 255) {
          stack.push(0);
          i += 5;
        } else if (b0 === 10 || b0 === 29) {
          const idx = stack.pop();
          if (idx === undefined || state.dynamic) fail('a subroutine number is computed');
          const list = b0 === 10 ? (cff.localSubrs[fd] ?? { items: [] as Array<[number, number]> }).items : cff.gsubrs.items;
          const n = idx! + bias(list.length);
          const sub = list[n];
          if (!sub) fail('a call to a missing subroutine');
          const seen = b0 === 10 ? locals[fd]! : globals;
          seen.add(n);
          if (++state.calls > 20000) fail('too many subroutine calls');
          run(sub![0], sub![1], depth + 1, stack);
          i++;
        } else if (b0 === 11) {
          return;
        } else if (b0 === 14) {
          // endchar with four operands (five with a width) is the accented-character form: its parts are glyphs too
          if (stack.length >= 4) fail('the glyph is built from other glyphs with the old accent form');
          return;
        } else if (b0 === 1 || b0 === 3 || b0 === 18 || b0 === 23) {
          state.stems += stack.length >> 1;
          stack.length = 0;
          i++;
        } else if (b0 === 19 || b0 === 20) {
          state.stems += stack.length >> 1;
          stack.length = 0;
          i += 1 + Math.ceil(state.stems / 8);
        } else if (b0 === 12) {
          const b1 = b[i + 1]!;
          if ([3, 4, 5, 9, 10, 11, 12, 14, 15, 18, 20, 21, 22, 23, 24, 26, 27, 28, 29, 30].includes(b1)) state.dynamic = true;
          stack.length = 0;
          i += 2;
        } else {
          stack.length = 0;
          i++;
        }
      }
    };
    run(item[0], item[1], 0, []);
  }
  return { globals, locals };
}

/**
 * Empties the given glyphs in a copy of the font and returns it. `keep` are the glyphs that must stay intact (their subroutines
 * stay). Throws CffUnsupported with a reason when the font cannot be changed safely.
 */
export function blankCffGlyphs(cff: Cff, blank: ReadonlySet<number>, namesDoNotMatter = false): Uint8Array {
  const out = cff.bytes.slice();
  const keepGlyphs: number[] = [];
  for (let g = 0; g < cff.glyphCount; g++) if (!blank.has(g)) keepGlyphs.push(g);
  const live = reachable(cff, keepGlyphs);
  for (const g of blank) {
    const it = cff.charstrings.items[g];
    if (it) out.fill(0x0e, it[0], it[1]);
  }
  const clearUnused = (index: Index, used: Set<number>): void => {
    index.items.forEach(([s, e], n) => {
      if (!used.has(n)) out.fill(0x0b, s, e);
    });
  };
  clearUnused(cff.gsubrs, live.globals);
  cff.localSubrs.forEach((idx, fd) => clearUnused(idx, live.locals[fd]!));
  if (!cff.isCid && namesDoNotMatter && cff.charsetFormat >= 0) {
    // composite fonts address glyphs by number, so every glyph is renamed to a standard string in order (one range, written in place)
    const n = cff.glyphCount;
    if (n - 1 > 390) fail('too many glyphs to rename');
    let size = 1;
    if (cff.charsetFormat === 0) size += (n - 1) * 2;
    else {
      let p = cff.charsetOffset + 1;
      let count = 1;
      while (count < n) {
        const left = cff.charsetFormat === 1 ? out[p + 2]! : (out[p + 2]! << 8) | out[p + 3]!;
        p += cff.charsetFormat === 1 ? 3 : 4;
        count += left + 1;
      }
      size = p - cff.charsetOffset;
    }
    if (size < 5) fail('the charset is too small to rewrite in place');
    out.fill(0, cff.charsetOffset, cff.charsetOffset + size);
    out[cff.charsetOffset] = 2;
    out[cff.charsetOffset + 1] = 0;
    out[cff.charsetOffset + 2] = 1;
    const left = n - 2;
    out[cff.charsetOffset + 3] = left >> 8;
    out[cff.charsetOffset + 4] = left & 255;
    const used = new Set<number>();
    for (const op of [0, 1, 2, 3, 4]) for (const v of cff.topDict.get(op) ?? []) used.add(v);
    cff.strings.items.forEach(([s, e], i) => {
      if (!used.has(391 + i)) out.fill(0x5f, s, e);
    });
  } else if (!cff.isCid) {
    if (cff.charsetFormat !== 0) fail('glyph names are stored in a compressed charset');
    const keptSids = new Set(cff.charset.filter((_, g) => !blank.has(g)));
    for (const op of [0, 1, 2, 3, 4]) for (const v of cff.topDict.get(op) ?? []) keptSids.add(v);
    for (const g of blank) {
      const sid = cff.charset[g]!;
      const at = cff.charsetOffset + 1 + (g - 1) * 2;
      if (g > 0) {
        out[at] = 0;
        out[at + 1] = 0;
      }
      if (sid >= 391 && !keptSids.has(sid)) {
        const s = cff.strings.items[sid - 391];
        if (s) out.fill(0x5f, s[0], s[1]);
      }
    }
  }
  return out;
}
