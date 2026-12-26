/**
 * Embedded files: the document's attachment list (the /Names /EmbeddedFiles name tree) and the file-attachment annotations
 * ("paper clip" notes on a page). List, inspect, extract, add and remove. Nothing is ever opened or run; an attachment is bytes with a
 * name. Extraction checks the stored checksum when there is one and says when it does not match.
 */

import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFRawStream, PDFRef, PDFString, decodePDFRawStream, type PDFObject } from 'pdf-lib';
import { md5 } from '../security/primitives';
import { N, arrayOf, dictOf, items, nameOf, numberOf, refKey, resolve, textOf } from './pdf-objects';
import { PaperwrightError } from '../../shared/errors';
import { pruneUnreachable } from './structure';

export type AttachmentSource = 'document' | 'annotation';

export interface AttachmentInfo {
  /** Stable for one saved version of the file: the object number of the file specification. */
  id: string;
  source: AttachmentSource;
  /** 1-based page of a file-attachment annotation. */
  page: number | null;
  /** The name tree key (what a reader lists) or the annotation's name. */
  key: string;
  /** The file name the specification gives (UF, then F). */
  fileName: string;
  description: string;
  /** MIME type from the stream's /Subtype, if any. */
  mime: string;
  /** The size as the file claims it (/Params /Size) and the real number of bytes once decoded, when it could be read. */
  declaredSize: number | null;
  actualSize: number | null;
  created: string | null;
  modified: string | null;
  /** Hex MD5 from /Params /CheckSum, when present. */
  checksum: string | null;
  /** Whether the stored checksum matches the decoded bytes (null when there is none or the bytes cannot be read). */
  checksumMatches: boolean | null;
  relationship: string | null;
  /** A file specification that only points to a file elsewhere (no embedded bytes). */
  external: boolean;
  /** The extension suggests a program or script. Shown as a warning; the file is never run by Paperwright. */
  risky: boolean;
  /** Why it cannot be extracted, when it cannot. */
  problem: string | null;
}

const RISKY = new Set(['exe', 'com', 'scr', 'bat', 'cmd', 'msi', 'msp', 'ps1', 'psm1', 'vbs', 'vbe', 'js', 'jse', 'wsf', 'wsh', 'jar', 'lnk', 'hta', 'cpl', 'reg', 'dll', 'sh', 'command', 'app', 'apk', 'pif', 'gadget', 'chm', 'docm', 'xlsm', 'pptm', 'iso', 'img']);
const MAX_ENTRIES = 5000;
const MAX_DEPTH = 24;

function refuse(detail: string): PaperwrightError {
  return new PaperwrightError('edit-invalid-selection', `Attachments: ${detail}.`);
}

const hex = (b: Uint8Array): string => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
const catalog = (doc: PDFDocument): PDFDict => doc.catalog;

interface Entry {
  source: AttachmentSource;
  key: string;
  spec: PDFObject;
  specDict: PDFDict;
  page: number | null;
  annot?: PDFRef;
  pageIndex?: number;
}

/** Every (key, file specification) of the name tree, in tree order, tolerating cycles and damage. */
function treeEntries(doc: PDFDocument): Array<{ key: string; spec: PDFObject }> {
  const ctx = doc.context;
  const out: Array<{ key: string; spec: PDFObject }> = [];
  const seen = new Set<PDFObject>();
  const walk = (node: PDFDict | undefined, depth: number): void => {
    if (!node || depth > MAX_DEPTH || seen.has(node) || out.length > MAX_ENTRIES) return;
    seen.add(node);
    const names = arrayOf(ctx, node.get(N('Names')));
    if (names) for (let i = 0; i + 1 < names.size(); i += 2) out.push({ key: textOf(ctx, names.get(i)) ?? '', spec: names.get(i + 1) as PDFObject });
    for (const kid of items(arrayOf(ctx, node.get(N('Kids'))))) walk(dictOf(ctx, kid), depth + 1);
  };
  const names = dictOf(ctx, catalog(doc).get(N('Names')));
  walk(dictOf(ctx, names?.get(N('EmbeddedFiles'))), 0);
  return out;
}

function entries(doc: PDFDocument): Entry[] {
  const ctx = doc.context;
  const list: Entry[] = [];
  for (const { key, spec } of treeEntries(doc)) {
    const d = dictOf(ctx, spec);
    if (d) list.push({ source: 'document', key, spec, specDict: d, page: null });
  }
  doc.getPages().forEach((page, pageIndex) => {
    for (const a of items(arrayOf(ctx, page.node.get(N('Annots'))))) {
      const annot = dictOf(ctx, a);
      if (!annot || nameOf(ctx, annot.get(N('Subtype')))?.decodeText() !== 'FileAttachment') continue;
      const fs = annot.get(N('FS'));
      const d = dictOf(ctx, fs);
      if (!d) continue;
      list.push({ source: 'annotation', key: textOf(ctx, annot.get(N('NM'))) ?? textOf(ctx, annot.get(N('Contents'))) ?? '', spec: fs as PDFObject, specDict: d, page: pageIndex + 1, annot: a instanceof PDFRef ? a : undefined, pageIndex });
    }
  });
  return list;
}

const idOf = (e: Entry, index: number): string => (e.spec instanceof PDFRef ? `${e.source === 'annotation' ? 'a' : 'd'}${e.spec.objectNumber}` : `n${index}`);

function embeddedStream(doc: PDFDocument, spec: PDFDict): PDFRawStream | undefined {
  const ctx = doc.context;
  const ef = dictOf(ctx, spec.get(N('EF')));
  const s = resolve(ctx, ef?.get(N('UF')) ?? ef?.get(N('F')));
  return s instanceof PDFRawStream ? s : undefined;
}

function decoded(stream: PDFRawStream): Uint8Array | null {
  try {
    return decodePDFRawStream(stream).decode();
  } catch {
    return null;
  }
}

function describe(doc: PDFDocument, e: Entry, index: number): AttachmentInfo {
  const ctx = doc.context;
  const d = e.specDict;
  const stream = embeddedStream(doc, d);
  const params = stream ? dictOf(ctx, stream.dict.get(N('Params'))) : undefined;
  const fileName = textOf(ctx, d.get(N('UF'))) ?? textOf(ctx, d.get(N('F'))) ?? (e.key || 'attachment');
  const ext = /\.([^./\\]+)$/.exec(fileName)?.[1]?.toLowerCase() ?? '';
  const cs = params?.get(N('CheckSum'));
  const csText = cs instanceof PDFHexString ? hex(cs.asBytes()) : cs instanceof PDFString ? hex(cs.asBytes()) : null;
  let actual: number | null = null;
  let matches: boolean | null = null;
  let problem: string | null = null;
  if (!stream) problem = d.has(N('EF')) ? 'the file data cannot be read' : 'this entry points to a file elsewhere and holds no data';
  else {
    const bytes = decoded(stream);
    if (!bytes) problem = 'the file data cannot be decoded';
    else {
      actual = bytes.length;
      if (csText) matches = hex(md5(bytes)) === csText.toLowerCase();
    }
  }
  const date = (v: PDFObject | undefined): string | null => {
    const t = textOf(ctx, v);
    return t ? t : null;
  };
  return {
    id: idOf(e, index),
    source: e.source,
    page: e.page,
    key: e.key,
    fileName,
    description: textOf(ctx, d.get(N('Desc'))) ?? '',
    mime: stream ? (nameOf(ctx, stream.dict.get(N('Subtype')))?.decodeText().replace(/#2F/gi, '/') ?? '') : '',
    declaredSize: numberOf(ctx, params?.get(N('Size'))) ?? null,
    actualSize: actual,
    created: date(params?.get(N('CreationDate'))),
    modified: date(params?.get(N('ModDate'))),
    checksum: csText,
    checksumMatches: matches,
    relationship: nameOf(ctx, d.get(N('AFRelationship')))?.decodeText() ?? null,
    external: !stream && !d.has(N('EF')),
    risky: RISKY.has(ext),
    problem,
  };
}

/** The file specification of every attachment, by the same id `listAttachments` gives it. */
export function attachmentSpecs(doc: PDFDocument): Array<{ id: string; key: string; source: 'document' | 'annotation'; spec: PDFDict }> {
  return entries(doc).map((e, i) => ({ id: idOf(e, i), key: e.key, source: e.source, spec: e.specDict }));
}

export function listAttachments(doc: PDFDocument): AttachmentInfo[] {
  return entries(doc).map((e, i) => describe(doc, e, i));
}

/** The decoded bytes of one attachment and the name to save it under. Refuses when the data is missing or unreadable. */
export function extractAttachment(doc: PDFDocument, id: string): { name: string; bytes: Uint8Array; info: AttachmentInfo } {
  const all = entries(doc);
  const index = all.findIndex((e, i) => idOf(e, i) === id);
  if (index < 0) throw refuse('that attachment is not in the document');
  const e = all[index] as Entry;
  const info = describe(doc, e, index);
  const stream = embeddedStream(doc, e.specDict);
  if (!stream) throw refuse(`${info.fileName}: ${info.problem ?? 'no data'}`);
  const bytes = decoded(stream);
  if (!bytes) throw refuse(`${info.fileName}: the file data cannot be decoded`);
  return { name: info.fileName, bytes, info };
}

// ---------------------------------------------------------------------------------------------------------------
// Adding and removing
// ---------------------------------------------------------------------------------------------------------------

export interface AttachmentSpec {
  name: string;
  bytes: Uint8Array;
  description?: string;
  /** MIME type, e.g. "application/pdf". Guessed from the extension when empty. */
  mime?: string;
  /** Milliseconds since 1970 (the file's modified time), if known. */
  modified?: number | null;
  /** PDF 2.0 / PDF/A-3 relationship: Source, Data, Alternative, Supplement or Unspecified. */
  relationship?: string;
}

const MIME: Record<string, string> = { pdf: 'application/pdf', txt: 'text/plain', csv: 'text/csv', xml: 'text/xml', json: 'application/json', html: 'text/html', htm: 'text/html', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', tif: 'image/tiff', tiff: 'image/tiff', zip: 'application/zip', doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', mp3: 'audio/mpeg', mp4: 'video/mp4', svg: 'image/svg+xml', md: 'text/markdown', rtf: 'application/rtf' };

const pdfDate = (ms: number): string => {
  const d = new Date(ms);
  const p = (n: number, w = 2): string => String(n).padStart(w, '0');
  return `D:${p(d.getUTCFullYear(), 4)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
};

const text = (s: string): PDFString | PDFHexString => (/^[\x20-\x7e]*$/.test(s) ? PDFString.of(s) : PDFHexString.fromText(s));

/** The names the tree holds, so a new one can be made unique. */
function uniqueName(existing: Set<string>, name: string): string {
  if (!existing.has(name)) return name;
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  for (let n = 2; ; n++) if (!existing.has(`${stem} (${n})${ext}`)) return `${stem} (${n})${ext}`;
}

/** Writes the whole name tree again as one sorted leaf (valid for any number of entries a person attaches by hand). */
function writeTree(doc: PDFDocument, list: Array<{ key: string; spec: PDFObject }>): void {
  const ctx = doc.context;
  const cat = catalog(doc);
  let names = dictOf(ctx, cat.get(N('Names')));
  if (list.length === 0) {
    if (names) {
      names.delete(N('EmbeddedFiles'));
      if (names.keys().length === 0) cat.delete(N('Names'));
    }
    return;
  }
  if (!names) {
    names = ctx.obj({}) as PDFDict;
    cat.set(N('Names'), names);
  }
  const sorted = [...list].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const flat: PDFObject[] = [];
  for (const e of sorted) flat.push(text(e.key), e.spec);
  names.set(N('EmbeddedFiles'), ctx.obj({ Names: flat }));
}

export function addAttachment(doc: PDFDocument, spec: AttachmentSpec): { id: string; name: string; messages: string[] } {
  const ctx = doc.context;
  if (!(spec.bytes instanceof Uint8Array)) throw refuse('no file was given');
  if (spec.bytes.length > 100 * 1024 * 1024) throw refuse('the file is larger than 100 MB');
  const rawName = spec.name.replace(/[\\/]+/g, '/').split('/').pop()?.trim() ?? '';
  if (!rawName) throw refuse('the attachment has no file name');
  const existing = treeEntries(doc);
  const name = uniqueName(new Set(existing.map((e) => e.key)), rawName);
  const ext = /\.([^./]+)$/.exec(name)?.[1]?.toLowerCase() ?? '';
  const mime = (spec.mime ?? '').trim() || MIME[ext] || '';
  const params: Record<string, unknown> = { Size: spec.bytes.length, CheckSum: PDFHexString.of(hex(md5(spec.bytes))), CreationDate: PDFString.of(pdfDate(Date.now())) };
  if (spec.modified != null && Number.isFinite(spec.modified)) params.ModDate = PDFString.of(pdfDate(spec.modified));
  const dict: Record<string, unknown> = { Type: 'EmbeddedFile', Params: params };
  if (/^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/.test(mime)) dict.Subtype = PDFName.of(mime.replace(/\//g, '#2F'));
  const stream = ctx.register(ctx.flateStream(spec.bytes, dict as never));
  const fs: Record<string, unknown> = { Type: 'Filespec', F: PDFString.of(name.replace(/[^\x20-\x7e]/g, '_')), UF: text(name), EF: { F: stream, UF: stream } };
  if (spec.description) fs.Desc = text(spec.description);
  if (spec.relationship && ['Source', 'Data', 'Alternative', 'Supplement', 'Unspecified'].includes(spec.relationship)) fs.AFRelationship = PDFName.of(spec.relationship);
  const specRef = ctx.register(ctx.obj(fs as never));
  writeTree(doc, [...existing, { key: name, spec: specRef }]);
  const messages = [`Attached ${name} (${spec.bytes.length.toLocaleString('en-US')} bytes). The file is stored inside the PDF; anyone who has the PDF can take it out.`];
  const risky = RISKY.has(ext);
  if (risky) messages.push(`${name} looks like a program or macro file. Readers may warn about it. Paperwright never runs attachments.`);
  return { id: `d${specRef.objectNumber}`, name, messages };
}

export function removeAttachments(doc: PDFDocument, ids: string[]): { removed: number; messages: string[] } {
  const ctx = doc.context;
  const all = entries(doc);
  const wanted = new Set(ids);
  const hit = all.map((e, i) => ({ e, id: idOf(e, i) })).filter((x) => wanted.has(x.id));
  if (hit.length === 0) throw refuse('none of the chosen attachments is in the document');
  const docRemove = new Set(hit.filter((h) => h.e.source === 'document').map((h) => refKeyOf(h.e.spec)));
  if (docRemove.size > 0) {
    const kept = treeEntries(doc).filter((t) => !docRemove.has(refKeyOf(t.spec)));
    writeTree(doc, kept);
    // a portfolio cannot open a file first that is gone, nor be one without files
    const collection = dictOf(ctx, catalog(doc).get(N('Collection')));
    const first = textOf(ctx, collection?.get(N('D')));
    if (collection && kept.length === 0) catalog(doc).delete(N('Collection'));
    else if (collection && first !== undefined && !kept.some((k) => k.key === first)) collection.delete(N('D'));
  }
  for (const h of hit.filter((x) => x.e.source === 'annotation')) {
    const page = doc.getPages()[h.e.pageIndex as number]?.node;
    const annots = arrayOf(ctx, page?.get(N('Annots')));
    if (!annots) continue;
    for (let i = annots.size() - 1; i >= 0; i--) {
      const entry = annots.get(i);
      if ((h.e.annot && entry === h.e.annot) || (!h.e.annot && dictOf(ctx, entry)?.get(N('FS')) === h.e.spec)) annots.remove(i);
    }
  }
  // the catalog's associated-files list (PDF 2.0, PDF/A-3) may also point at them
  const af = arrayOf(ctx, catalog(doc).get(N('AF')));
  if (af) for (let i = af.size() - 1; i >= 0; i--) if (docRemove.has(refKeyOf(af.get(i) as PDFObject))) af.remove(i);
  pruneUnreachable(doc);
  return { removed: hit.length, messages: [`Removed ${hit.length} attachment${hit.length === 1 ? '' : 's'} from the document. The data is dropped when the file is saved; copies already made of earlier versions of the file are not affected.`] };
}

function refKeyOf(o: PDFObject): string {
  return o instanceof PDFRef ? refKey(o) : `direct:${String(o)}`;
}
void PDFArray;
