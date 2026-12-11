/**
 * Where else removed text could still be read. Redaction removes text from the page content; the same words can also sit in
 * places a page edit never touches: document information, XMP metadata, bookmark titles, form values, comments, tagged-PDF
 * replacement text, attachment names and contents, annotation appearances. `findLeaks` looks for the removed strings there.
 * A redaction that would leave one is refused (nothing is changed), naming where, so the reader removes it first.
 */

import { PDFArray, PDFDict, PDFHexString, PDFName, PDFRawStream, PDFStream, PDFString, decodePDFRawStream, type PDFContext, type PDFDocument, type PDFObject } from 'pdf-lib';
import { N, dictOf, nameOf, resolve } from './pdf-objects';
import { readPageText } from '../content/text-runs';

const MIN = 4;
const norm = (s: string): string => s.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();

/** The removed strings worth searching for: at least four characters once spaces are trimmed. */
export function secretsFrom(removed: readonly string[]): string[] {
  const out = new Set<string>();
  for (const r of removed) {
    const n = norm(r);
    if (n.replace(/\s/g, '').length >= MIN) out.add(n);
  }
  return [...out];
}

function describe(ctx: PDFContext, dict: PDFDict, path: string[]): string {
  const type = nameOf(ctx, dict.get(N('Type')))?.decodeText();
  const subtype = nameOf(ctx, dict.get(N('Subtype')))?.decodeText();
  if (path.includes('Info') || (dict.has(N('Producer')) && dict.has(N('Creator')))) return 'the document information (title, author, subject, keywords)';
  if (subtype === 'Widget' || dict.has(N('FT'))) return 'a form field';
  if (path.includes('Outlines') || dict.has(N('Dest')) || (dict.has(N('Title')) && dict.has(N('Parent')))) return 'a bookmark';
  if (type === 'Filespec' || dict.has(N('EF'))) return 'an attached file';
  if (dict.has(N('S')) && dict.has(N('P'))) return 'the structure (tags) of the document';
  if (subtype) return `a ${subtype} comment or annotation`;
  return 'the document structure';
}

const latin1Of = (data: Uint8Array): string => {
  let out = '';
  for (let i = 0; i < data.length; i += 8192) out += String.fromCharCode(...data.subarray(i, Math.min(data.length, i + 8192)));
  return out;
};
/** UTF-16 text in the given byte order; a byte order mark and an odd last byte are dropped. */
function utf16(raw: Uint8Array, bigEndian: boolean): string {
  let from = 0;
  if (raw.length > 1 && ((raw[0] === 0xfe && raw[1] === 0xff) || (raw[0] === 0xff && raw[1] === 0xfe))) from = 2;
  let out = '';
  for (let i = from; i + 1 < raw.length; i += 2) out += String.fromCharCode(bigEndian ? ((raw[i] as number) << 8) | (raw[i + 1] as number) : ((raw[i + 1] as number) << 8) | (raw[i] as number));
  return out;
}
const bytesText = (data: Uint8Array): string[] => [latin1Of(data), new TextDecoder('utf-8', { fatal: false }).decode(data), utf16(data, true), utf16(data, false)];

function streamText(stream: PDFStream): string[] | null {
  try {
    const data = stream instanceof PDFRawStream ? decodePDFRawStream(stream).decode() : null;
    return data ? bytesText(data) : null;
  } catch {
    return null;
  }
}

/** Text strings written in an appearance stream: `(...)` literals and `<...>` hex strings. */
function appearanceStrings(text: string): string {
  const out: string[] = [];
  for (const m of text.matchAll(/\(((?:\\.|[^\\)])*)\)/g)) out.push(m[1] as string);
  for (const m of text.matchAll(/<([0-9A-Fa-f\s]+)>/g)) {
    const hex = (m[1] as string).replace(/\s/g, '');
    const even = hex.length % 2 ? `${hex}0` : hex;
    const raw = new Uint8Array(even.length / 2);
    for (let i = 0; i < raw.length; i++) raw[i] = parseInt(even.slice(i * 2, i * 2 + 2), 16);
    out.push(latin1Of(raw));
    out.push(utf16(raw, true));
  }
  return out.join('');
}

const numberOfName = (ctx: PDFContext, o: PDFObject | undefined): number | undefined => {
  const v = resolve(ctx, o);
  return v !== undefined && 'numberValue' in (v as object) ? (v as unknown as { numberValue: number }).numberValue : undefined;
};

export function findLeaks(doc: PDFDocument, secrets: readonly string[]): string[] {
  if (secrets.length === 0) return [];
  const ctx = doc.context;
  const found = new Set<string>();
  const hits = (text: string): boolean => {
    const n = norm(text);
    const compact = n.replace(/ /g, '');
    return secrets.some((s) => n.includes(s) || compact.includes(s.replace(/ /g, '')));
  };
  const walk = (object: PDFObject | undefined, owner: PDFDict | undefined, path: string[], depth: number, seen: Set<PDFObject>): void => {
    if (object === undefined || depth > 40) return;
    const value = resolve(ctx, object);
    if (value === undefined || seen.has(value)) return;
    if (value instanceof PDFString || value instanceof PDFHexString) {
      let text = '';
      try {
        text = value.decodeText();
      } catch {
        text = '';
      }
      if (text && hits(text)) found.add(owner ? describe(ctx, owner, path) : 'the document structure');
      return;
    }
    if (value instanceof PDFArray) {
      seen.add(value);
      for (let i = 0; i < value.size(); i++) walk(value.get(i), owner, path, depth + 1, seen);
      return;
    }
    if (value instanceof PDFDict) {
      seen.add(value);
      for (const [key, v] of value.entries()) {
        // Links back up the tree are skipped, but a string under one of those keys is real text (a page label prefix is /P).
        const link = key === N('Parent') || key === N('P') || key === N('Prev') || key === N('Next') || key === N('Pg');
        if (link && !(resolve(ctx, v) instanceof PDFString || resolve(ctx, v) instanceof PDFHexString)) continue;
        walk(v, value, [...path, key.decodeText()], depth + 1, seen);
      }
    }
  };
  const seen = new Set<PDFObject>();
  for (const [, object] of ctx.enumerateIndirectObjects()) {
    if (object instanceof PDFStream) {
      const type = nameOf(ctx, object.dict.get(N('Type')))?.decodeText();
      const subtype = nameOf(ctx, object.dict.get(N('Subtype')))?.decodeText();
      if (type === 'Metadata' || subtype === 'XML' || type === 'EmbeddedFile') {
        const texts = streamText(object as PDFRawStream);
        if (texts === null || texts.some(hits)) found.add(type === 'EmbeddedFile' ? 'an attached file' : 'the XMP metadata');
        continue;
      }
      // Dictionary entries of other streams (names, descriptions).
      walk(object.dict, undefined, [], 0, seen);
      continue;
    }
    if (object instanceof PDFDict) walk(object, object, [], 0, seen);
    else if (object instanceof PDFArray) walk(object, undefined, [], 0, seen);
  }
  // Drawing procedures and maps that are not page content but still hold strings: tiling patterns, Type 3 glyph procedures and
  // the maps that tell a reader which characters a font's codes stand for. Each hex string of a map is checked on its own.
  const checkContent = (stream: PDFStream, what: string, perString: boolean): void => {
    const texts = streamText(stream as PDFRawStream);
    if (texts === null) return;
    if (perString) {
      for (const t of texts.slice(0, 1)) {
        for (const m of t.matchAll(/<([0-9A-Fa-f\s]+)>/g)) {
          const hex = (m[1] as string).replace(/\s/g, '');
          if (hex.length < 8) continue;
          const raw = new Uint8Array(Math.floor(hex.length / 2));
          for (let i = 0; i < raw.length; i++) raw[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
          if (hits(utf16(raw, true)) || hits(latin1Of(raw))) found.add(what);
        }
      }
    } else if (texts.some((t) => hits(appearanceStrings(t)))) found.add(what);
  };
  for (const [, object] of ctx.enumerateIndirectObjects()) {
    if (object instanceof PDFStream && numberOfName(ctx, object.dict.get(N('PatternType'))) === 1) checkContent(object, 'a tiling pattern', false);
    if (object instanceof PDFDict && nameOf(ctx, object.get(N('Subtype')))?.decodeText() === 'Type3') {
      const procs = dictOf(ctx, object.get(N('CharProcs')));
      if (procs) for (const [, p] of procs.entries()) {
        const stream = resolve(ctx, p);
        if (stream instanceof PDFStream) checkContent(stream, 'the glyph procedures of a font', false);
      }
    }
    if (object instanceof PDFDict && object.has(N('ToUnicode')) && nameOf(ctx, object.get(N('Type')))?.decodeText() === 'Font') {
      const map = resolve(ctx, object.get(N('ToUnicode')));
      if (map instanceof PDFStream) checkContent(map, 'the character map of a font', true);
    }
  }
  // Names a producer gave to resources (fonts, pictures, property lists ...) and to fonts: a name can quote the words.
  const nameHits = (name: string): boolean => hits(name.replace(/[_\-+.#]/g, ' ')) || hits(name);
  const resourceDicts: PDFDict[] = [];
  for (const page of doc.getPages()) {
    const r = dictOf(ctx, page.node.get(N('Resources')));
    if (r) resourceDicts.push(r);
  }
  for (const [, object] of ctx.enumerateIndirectObjects()) {
    if (object instanceof PDFDict || object instanceof PDFStream) {
      const d = object instanceof PDFStream ? object.dict : object;
      const r = dictOf(ctx, d.get(N('Resources')));
      if (r) resourceDicts.push(r);
      if (nameOf(ctx, d.get(N('Type')))?.decodeText() === 'Font' || d.has(N('BaseFont')) || nameOf(ctx, d.get(N('Type')))?.decodeText() === 'FontDescriptor') {
        for (const key of ['BaseFont', 'FontName']) {
          const n = nameOf(ctx, d.get(N(key)))?.decodeText();
          if (n && nameHits(n)) found.add('the name of a font');
        }
      }
    }
  }
  for (const r of resourceDicts) {
    for (const category of r.keys()) {
      const sub = dictOf(ctx, r.get(category));
      if (sub) for (const key of sub.keys()) if (nameHits(key.decodeText())) found.add('the name of a resource of a page (font, picture, layer ...)');
    }
  }
  // Streams that belong to no page, picture, font or known structure: scripts, form data (XFA), private data kept by other
  // applications. Page content, pictures, forms, fonts and colour profiles are left to the page redaction itself.
  const pageContent = new Set<PDFObject>();
  for (const page of doc.getPages()) {
    const c = resolve(ctx, page.node.get(N('Contents')));
    if (c instanceof PDFStream) pageContent.add(c);
    else if (c instanceof PDFArray) for (let i = 0; i < c.size(); i++) pageContent.add(resolve(ctx, c.get(i)) as PDFObject);
  }
  for (const [, object] of ctx.enumerateIndirectObjects()) {
    if (!(object instanceof PDFStream) || pageContent.has(object)) continue;
    const d = object.dict;
    const type = nameOf(ctx, d.get(N('Type')))?.decodeText();
    const sub = nameOf(ctx, d.get(N('Subtype')))?.decodeText();
    if (sub !== undefined && sub !== 'XML') continue; // Image, Form, font programs, annotations' streams
    if (type === 'ObjStm' || type === 'XRef' || type === 'Metadata' || type === 'EmbeddedFile') continue; // metadata and attachments are checked above
    if (d.has(N('Length1')) || d.has(N('Length2')) || d.has(N('Length3')) || d.has(N('N')) || d.has(N('PatternType')) || d.has(N('FunctionType'))) continue;
    if (d.has(N('Width')) && d.has(N('Height'))) continue;
    const texts = streamText(object as PDFRawStream);
    if (texts === null) {
      found.add('a data stream that could not be read');
      continue;
    }
    if (texts.some(hits)) found.add('a script, form data or other data stream');
  }
  // Appearance streams of comments and form fields.
  for (const page of doc.getPages()) {
    const annots = resolve(ctx, page.node.get(N('Annots')));
    if (!(annots instanceof PDFArray)) continue;
    for (let i = 0; i < annots.size(); i++) {
      const annot = dictOf(ctx, annots.get(i));
      const ap = dictOf(ctx, annot?.get(N('AP')));
      const normal = ap ? resolve(ctx, ap.get(N('N'))) : undefined;
      const streams: PDFObject[] = [];
      if (normal instanceof PDFStream) streams.push(normal);
      else if (normal instanceof PDFDict) for (const [, v] of normal.entries()) streams.push(resolve(ctx, v) as PDFObject);
      for (const s of streams) {
        if (!(s instanceof PDFStream)) continue;
        const texts = streamText(s as PDFRawStream);
        if (texts && texts.some((t) => hits(appearanceStrings(t)))) found.add('the drawn appearance of a comment or form field');
        // text set in an embedded font is only readable through the font's own map (codes are not letters)
        else if (s instanceof PDFRawStream && dictOf(ctx, s.dict.get(N('Resources')))) {
          try {
            const bytes = decodePDFRawStream(s).decode();
            if (readPageText(ctx, s.dict, [{ ref: null, bytes }]).runs.some((r) => hits(r.text))) found.add('the drawn appearance of a comment or form field');
          } catch {
            /* an appearance that cannot be read is judged by its strings above */
          }
        }
      }
    }
  }
  void PDFName;
  return [...found];
}
