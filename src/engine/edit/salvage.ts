/**
 * Repair of damaged files: when a PDF cannot be read because its cross-reference table, trailer or tail is missing or wrong,
 * the file is scanned for its objects ("12 0 obj … endobj") and a new, clean file is written from what was found.
 *
 * - The last copy of an object wins, as it would after an incremental update.
 * - Objects stored inside object streams are written out as ordinary objects.
 * - The root of the document comes from the last trailer or cross-reference stream that names one, else from a catalog object.
 * - Stream lengths are corrected to the real size of the data.
 * - Anything that cannot be read (a cut-off object, an object stream that cannot be decoded) is counted and reported.
 * - Encrypted files are not repaired (their objects cannot be read without the key), and the result must open and have at
 *   least one page, or nothing is returned.
 *
 * The input is never changed. The result is a new byte array that the caller must treat as a repaired *copy*.
 */

import { PDFDocument } from 'pdf-lib';

export interface SalvageReport {
  /** Objects written to the repaired file. */
  objects: number;
  /** Of those, objects that were stored inside object streams. */
  fromObjectStreams: number;
  /** Objects that were cut off or could not be decoded, and so are missing. */
  lost: number;
  /** Where the document root was found. */
  /** trailer: as the file said; catalog: found by scanning; pages: the page tree was gone and was made again from the page objects. */
  root: 'trailer' | 'catalog' | 'pages';
  pages: number;
}

export interface Salvaged {
  bytes: Uint8Array;
  report: SalvageReport;
}

const MAX_BYTES = 400 * 1024 * 1024;
const MAX_OBJECTS = 2_000_000;

function toLatin1(bytes: Uint8Array): string {
  const parts: string[] = [];
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + chunk) as unknown as number[]));
  return parts.join('');
}

function fromLatin1(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

interface Found {
  num: number;
  gen: number;
  /** Offset of the object in the input (later wins). */
  at: number;
  /** The dictionary or other value text, and the stream data when there is one. */
  head: string;
  data: Uint8Array | null;
  /** Where the container sits in the file, for objects that came from an object stream. */
  fromStream?: boolean;
}

const OBJ = /(?<![0-9A-Za-z])(\d{1,10})[ \t\r\n]+(\d{1,5})[ \t\r\n]+obj(?![A-Za-z0-9])/g;

async function inflate(data: Uint8Array): Promise<Uint8Array | null> {
  try {
    const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch {
    return null;
  }
}

/** Reads every object of the file, in file order. */
function scan(bytes: Uint8Array, text: string): { found: Found[]; lost: number } {
  const found: Found[] = [];
  let lost = 0;
  let position = 0;
  while (position < text.length) {
    OBJ.lastIndex = position;
    const m = OBJ.exec(text);
    if (!m) break;
    if (found.length > MAX_OBJECTS) break;
    const bodyStart = m.index + m[0].length;
    const endobj = text.indexOf('endobj', bodyStart);
    const streamKeyword = /stream(\r\n|\n|\r(?!\n))/g;
    streamKeyword.lastIndex = bodyStart;
    const sm = streamKeyword.exec(text);
    const isStream = sm !== null && (endobj < 0 || sm.index < endobj) && /(>>|\))\s*$/.test(text.slice(Math.max(bodyStart, sm.index - 12), sm.index));
    const num = Number(m[1]);
    const gen = Number(m[2]);
    if (isStream && sm) {
      const head = text.slice(bodyStart, sm.index).trim();
      const dataStart = sm.index + sm[0].length;
      let dataEnd = -1;
      const declared = /\/Length\s+(\d+)(?!\s+\d+\s+R)/.exec(head);
      if (declared) {
        const length = Number(declared[1]);
        if (dataStart + length <= text.length && /^\s*endstream/.test(text.slice(dataStart + length, dataStart + length + 20))) dataEnd = dataStart + length;
      }
      if (dataEnd < 0) {
        const marker = text.indexOf('endstream', dataStart);
        if (marker >= 0) {
          dataEnd = marker;
          // The end-of-line before "endstream" is not part of the data.
          if (text.charCodeAt(dataEnd - 1) === 0x0a) dataEnd--;
          if (text.charCodeAt(dataEnd - 1) === 0x0d) dataEnd--;
        }
      }
      const closing = dataEnd < 0 ? -1 : text.indexOf('endobj', dataEnd);
      if (dataEnd < 0 || closing < 0) {
        lost++;
        position = bodyStart;
        // A cut-off stream is the end of the usable file.
        if (dataEnd < 0) break;
        continue;
      }
      found.push({ num, gen, at: m.index, head, data: bytes.subarray(dataStart, dataEnd) });
      position = closing + 6;
      continue;
    }
    if (endobj < 0) {
      lost++;
      break;
    }
    // A plain object ends at the first "endobj" that is not inside a string; strings containing "endobj" are rare enough to ignore.
    found.push({ num, gen, at: m.index, head: text.slice(bodyStart, endobj).trim(), data: null });
    position = endobj + 6;
  }
  return { found, lost };
}

/** Objects stored in an object stream: [number, text] pairs. */
async function expandObjectStream(object: Found): Promise<Array<[number, string]> | null> {
  if (!object.data) return null;
  const head = object.head;
  const n = /\/N\s+(\d+)/.exec(head);
  const first = /\/First\s+(\d+)/.exec(head);
  if (!n || !first) return null;
  if (/\/Predictor\s+\d+/.test(head) && !/\/Predictor\s+1\b/.test(head)) return null;
  if (/\/Extends/.test(head)) {
    /* The extended stream is another object in the file and is read on its own. */
  }
  const filter = /\/Filter\s*(\[[^\]]*\]|\/\w+)/.exec(head)?.[1]?.replace(/\s+/g, '') ?? '';
  let data: Uint8Array | null;
  if (filter === '') data = object.data;
  else if (filter === '/FlateDecode' || filter === '[/FlateDecode]' || filter === '/Fl' || filter === '[/Fl]') data = await inflate(object.data);
  else return null;
  if (!data) return null;
  const text = toLatin1(data);
  const count = Number(n[1]);
  const base = Number(first[1]);
  if (!(count >= 0 && count <= 1_000_000) || base > text.length) return null;
  const header = text.slice(0, base).trim().split(/\s+/).map(Number);
  if (header.length < count * 2 || header.some((v) => !Number.isInteger(v) || v < 0)) return null;
  const out: Array<[number, string]> = [];
  for (let i = 0; i < count; i++) {
    const num = header[i * 2]!;
    const offset = header[i * 2 + 1]!;
    const next = i + 1 < count ? header[(i + 1) * 2 + 1]! : text.length - base;
    if (base + offset > text.length) continue;
    out.push([num, text.slice(base + offset, base + Math.max(next, offset)).trim()]);
  }
  return out;
}

function rootOf(head: string): { root: string | null; info: string | null; id: string | null; encrypted: boolean } {
  const root = /\/Root\s+(\d+)\s+(\d+)\s+R/.exec(head);
  const info = /\/Info\s+(\d+)\s+(\d+)\s+R/.exec(head);
  const id = /\/ID\s*(\[[^\]]*\])/.exec(head);
  return { root: root ? `${root[1]} ${root[2]} R` : null, info: info ? `${info[1]} ${info[2]} R` : null, id: id ? id[1]! : null, encrypted: /\/Encrypt\b/.test(head) };
}

/**
 * Rebuilds a readable file from the objects found in `input`. Returns null when the file is not a PDF, is encrypted, holds no
 * usable document, or the rebuilt file still cannot be opened.
 */
export async function salvageDocument(input: Uint8Array): Promise<Salvaged | null> {
  if (input.length < 16 || input.length > MAX_BYTES) return null;
  const text = toLatin1(input);
  if (!/^[\s\S]{0,1024}%PDF-/.test(text.slice(0, 1100))) return null;
  const { found, lost: scanLost } = scan(input, text);
  let lost = scanLost;
  if (found.length === 0) return null;

  // Trailers named in the file, and cross-reference streams, give the root. The last one that names a root wins.
  let trailer: ReturnType<typeof rootOf> = { root: null, info: null, id: null, encrypted: false };
  let encrypted = false;
  const consider = (head: string): void => {
    const r = rootOf(head);
    if (r.encrypted) encrypted = true;
    if (r.root) trailer = { root: r.root, info: r.info ?? trailer.info, id: r.id ?? trailer.id, encrypted: r.encrypted };
  };
  const trailerWord = /trailer\s*(<<[\s\S]*?>>)\s*(?:startxref|%%EOF|$)/g;
  let t: RegExpExecArray | null;
  const trailerHeads: Array<{ at: number; head: string }> = [];
  while ((t = trailerWord.exec(text)) !== null) trailerHeads.push({ at: t.index, head: t[1]! });
  const events: Array<{ at: number; head: string }> = [...trailerHeads, ...found.filter((o) => /\/Type\s*\/XRef\b/.test(o.head)).map((o) => ({ at: o.at, head: o.head }))];
  events.sort((a, b) => a.at - b.at);
  for (const e of events) consider(e.head);
  if (encrypted) return null;

  // Latest copy of each object; objects inside object streams count as written where their container is.
  const live = new Map<number, { gen: number; at: number; body: Uint8Array; fromStream: boolean }>();
  const put = (num: number, gen: number, at: number, body: Uint8Array, fromStream: boolean): void => {
    const existing = live.get(num);
    if (!existing || existing.at <= at) live.set(num, { gen, at, body, fromStream });
  };
  let fromStreams = 0;
  const enc = (s: string): Uint8Array => fromLatin1(s);
  const concat = (parts: Uint8Array[]): Uint8Array => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let o = 0;
    for (const p of parts) (out.set(p, o), (o += p.length));
    return out;
  };
  for (const object of found) {
    const isObjStm = /\/Type\s*\/ObjStm\b/.test(object.head);
    const isXref = /\/Type\s*\/XRef\b/.test(object.head);
    if (isXref) continue;
    if (isObjStm) {
      const inner = await expandObjectStream(object);
      if (!inner) {
        lost++;
        continue;
      }
      for (const [num, body] of inner) put(num, 0, object.at, enc(body), true);
      continue;
    }
    if (object.data) {
      const head = /\/Length\s+\d+(\s+\d+\s+R)?/.test(object.head) ? object.head.replace(/\/Length\s+\d+(\s+\d+\s+R)?/, `/Length ${object.data.length}`) : object.head.replace(/>>\s*$/, `/Length ${object.data.length} >>`);
      put(object.num, object.gen, object.at, concat([enc(head), enc('\nstream\n'), object.data, enc('\nendstream')]), false);
    } else put(object.num, object.gen, object.at, enc(object.head), false);
  }
  for (const v of live.values()) if (v.fromStream) fromStreams++;

  const rebuild = async (root: string, objects: ReadonlyMap<number, { gen: number; at: number; body: Uint8Array }>): Promise<{ bytes: Uint8Array; pages: number } | null> => {
    const max = Math.max(...objects.keys());
    if (!(max < 20_000_000)) return null;
    const parts: Uint8Array[] = [];
    let size = 0;
    const write = (p: Uint8Array): void => {
      parts.push(p);
      size += p.length;
    };
    write(enc('%PDF-1.7\n%\xE2\xE3\xCF\xD3\n'));
    const offsets = new Map<number, { offset: number; gen: number }>();
    for (const num of [...objects.keys()].sort((a, b) => a - b)) {
      const o = objects.get(num)!;
      offsets.set(num, { offset: size, gen: o.gen });
      write(enc(`${num} ${o.gen} obj\n`));
      write(o.body);
      write(enc('\nendobj\n'));
    }
    const xrefAt = size;
    const rows: string[] = [`xref\n0 ${max + 1}\n`, '0000000000 65535 f \n'];
    for (let num = 1; num <= max; num++) {
      const e = offsets.get(num);
      rows.push(e ? `${String(e.offset).padStart(10, '0')} ${String(e.gen).padStart(5, '0')} n \n` : '0000000000 00000 f \n');
    }
    const infoNumber = trailer.info ? Number(trailer.info.split(' ')[0]) : -1;
    write(enc(rows.join('')));
    write(enc(`trailer\n<< /Size ${max + 1} /Root ${root}${objects.has(infoNumber) ? ` /Info ${trailer.info}` : ''}${trailer.id ? ` /ID ${trailer.id}` : ''} >>\nstartxref\n${xrefAt}\n%%EOF\n`));
    const bytes = concat(parts);
    // The result must really be a document with pages.
    try {
      const check = await PDFDocument.load(bytes, { updateMetadata: false, throwOnInvalidObject: false });
      const pages = check.getPageCount();
      if (pages < 1) return null;
      check.getPages().forEach((p) => p.node.Resources());
      return { bytes, pages };
    } catch {
      return null;
    }
  };
  const stats = (): Pick<SalvageReport, 'objects' | 'fromObjectStreams' | 'lost'> => ({ objects: live.size, fromObjectStreams: fromStreams, lost });

  // The root: from a trailer, else the last catalog.
  let root: string | null = trailer.root;
  let rootFrom: SalvageReport['root'] = 'trailer';
  const rootNumber = root ? Number(root.split(' ')[0]) : -1;
  const isCatalog = (num: number): boolean => {
    const o = live.get(num);
    return !!o && /\/Type\s*\/Catalog\b/.test(toLatin1(o.body));
  };
  if (!root || !isCatalog(rootNumber)) {
    root = null;
    for (const [num] of [...live.entries()].sort((a, b) => b[1].at - a[1].at)) {
      if (isCatalog(num)) {
        root = `${num} ${live.get(num)!.gen} R`;
        break;
      }
    }
    rootFrom = 'catalog';
  }
  if (root) {
    const built = await rebuild(root, live);
    if (built) return { bytes: built.bytes, report: { ...stats(), root: rootFrom, pages: built.pages } };
  }

  // The catalog or the page tree is gone (typically a file cut off before its end): collect the page objects themselves,
  // in file order, under a new page tree. What the old tree passed down to its pages (a shared size or fonts) is lost, so
  // pages that relied on that may look different.
  const pageObjects = [...live.entries()].filter(([, o]) => /\/Type\s*\/Page(?![A-Za-z])/.test(toLatin1(o.body))).sort((a, b) => a[1].at - b[1].at);
  if (pageObjects.length === 0 || live.size + 2 >= 20_000_000) return null;
  const top = Math.max(...live.keys());
  const treeNumber = top + 1;
  const catalogNumber = top + 2;
  const repaired = new Map(live);
  for (const [num, o] of pageObjects) {
    let body = toLatin1(o.body);
    body = /\/Parent\s+\d+\s+\d+\s+R/.test(body) ? body.replace(/\/Parent\s+\d+\s+\d+\s+R/, `/Parent ${treeNumber} 0 R`) : body.replace(/<<\s*/, `<< /Parent ${treeNumber} 0 R `);
    repaired.set(num, { ...o, body: enc(body) });
  }
  repaired.set(treeNumber, { gen: 0, at: Infinity, fromStream: false, body: enc(`<< /Type /Pages /Kids [${pageObjects.map(([num, o]) => `${num} ${o.gen} R`).join(' ')}] /Count ${pageObjects.length} >>`) });
  repaired.set(catalogNumber, { gen: 0, at: Infinity, fromStream: false, body: enc(`<< /Type /Catalog /Pages ${treeNumber} 0 R >>`) });
  const built = await rebuild(`${catalogNumber} 0 R`, repaired);
  return built ? { bytes: built.bytes, report: { ...stats(), root: 'pages', pages: built.pages } } : null;
}
