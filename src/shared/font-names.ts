/** What a font file says about itself: its names and style, read from a few small tables (used by the main process and the engine). */

export interface FontFileInfo {
  family: string;
  /** The style within the family, such as "Bold Italic" or "Light". */
  style: string;
  postScript: string;
  bold: boolean;
  italic: boolean;
  /** 1 to 1000; 400 is regular. */
  weight: number;
  /** Why the font may not or cannot be put into a PDF here, or null. */
  problem: string | null;
}

export type TableRange = { offset: number; length: number };

/** The tables of a font file by name, from its first bytes; null when it is not a font file. `at` is where the font starts (collections hold several). */
export function tableDirectory(head: Uint8Array, at = 0): Map<string, TableRange> | null {
  if (head.length < at + 12) return null;
  const v = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const kind = v.getUint32(at);
  if (kind !== 0x00010000 && kind !== 0x4f54544f && kind !== 0x74727565) return null;
  const n = v.getUint16(at + 4);
  if (n === 0 || n > 200 || head.length < at + 12 + n * 16) return null;
  const out = new Map<string, TableRange>();
  for (let i = 0; i < n; i++) {
    const e = at + 12 + i * 16;
    out.set(String.fromCharCode(head[e] as number, head[e + 1] as number, head[e + 2] as number, head[e + 3] as number), { offset: v.getUint32(e + 8), length: v.getUint32(e + 12) });
  }
  return out;
}

/** Where the first font of a collection (.ttc) starts; 0 for an ordinary font file. */
export function firstFontOffset(head: Uint8Array): number {
  if (head.length < 16 || String.fromCharCode(...head.subarray(0, 4)) !== 'ttcf') return 0;
  return new DataView(head.buffer, head.byteOffset, head.byteLength).getUint32(12);
}

function names(t: Uint8Array): Map<number, string> {
  const out = new Map<number, string>();
  const rank = new Map<number, number>();
  if (t.length < 6) return out;
  const v = new DataView(t.buffer, t.byteOffset, t.byteLength);
  const count = v.getUint16(2);
  const base = v.getUint16(4);
  for (let i = 0; i < count && 6 + i * 12 + 12 <= t.length; i++) {
    const e = 6 + i * 12;
    const platform = v.getUint16(e);
    const language = v.getUint16(e + 4);
    const id = v.getUint16(e + 6);
    const length = v.getUint16(e + 8);
    const from = base + v.getUint16(e + 10);
    if (from + length > t.length || ![1, 2, 6, 16, 17].includes(id)) continue;
    // English for Windows first, then any Unicode name, then the old Macintosh ones
    const score = platform === 3 && language === 0x409 ? 3 : platform === 3 || platform === 0 ? 2 : platform === 1 && language === 0 ? 1 : 0;
    if (score === 0 || score <= (rank.get(id) ?? 0)) continue;
    let s = '';
    if (platform === 1) for (let k = 0; k < length; k++) s += String.fromCharCode(t[from + k] as number);
    else for (let k = 0; k + 1 < length; k += 2) s += String.fromCharCode(v.getUint16(from + k));
    // eslint-disable-next-line no-control-regex
    s = s.replace(/[\u0000-\u001f\u007f]/g, '').trim();
    if (s) (out.set(id, s), rank.set(id, score));
  }
  return out;
}

/** Reads the names and style. `table` gives the bytes of a table, or null when the file has none. */
export function readFontInfo(table: (tag: string) => Uint8Array | null): FontFileInfo | null {
  const nameTable = table('name');
  if (!nameTable) return null;
  const n = names(nameTable);
  const family = n.get(16) ?? n.get(1);
  if (!family) return null;
  const style = n.get(17) ?? n.get(2) ?? 'Regular';
  const os2 = table('OS/2');
  const v = os2 && os2.length >= 64 ? new DataView(os2.buffer, os2.byteOffset, os2.byteLength) : null;
  const weight = v ? v.getUint16(4) : /bold/i.test(style) ? 700 : 400;
  const selection = v ? v.getUint16(62) : 0;
  const type = v ? v.getUint16(8) : 0;
  // the licence bits: 2 alone forbids embedding, 0x200 allows only pictures of the letters
  const problem = (type & 0xf) === 2 ? 'its maker does not allow it to be put into documents' : type & 0x200 ? 'its maker allows only pictures of its letters in documents' : null;
  return {
    family,
    style,
    postScript: (n.get(6) ?? `${family}-${style}`).replace(/[^\x21-\x7e]|[[\](){}<>/%#]/g, ''),
    bold: weight >= 600 || (selection & 32) !== 0,
    italic: (selection & 1) !== 0 || /italic|oblique/i.test(style),
    weight,
    problem,
  };
}
