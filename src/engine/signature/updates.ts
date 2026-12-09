/**
 * What happened to a document after a signature was made. A document signed by several people grows by incremental
 * updates that only add signatures; those do not change what an earlier signer saw. Anything else (text, pages, form
 * values, annotations) is a change the earlier signer did not approve. The check here is deliberately strict: an update
 * counts as "only signatures" when every changed object is of a kind that signing adds or extends.
 */

import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, PDFRef, PDFStream, type PDFObject } from 'pdf-lib';
import { N, arrayOf, dictOf, items, nameOf, resolve } from '../edit/pdf-objects';

export interface UpdateAnalysis {
  /** Nothing differs from the signed revision other than additions that signing makes. */
  onlySignatures: boolean;
  /** The number of objects added or changed after the signed revision. */
  changedObjects: number;
  /** What was found that is not a signature, in plain words (empty when `onlySignatures`). */
  other: string[];
}

const load = (bytes: Uint8Array): Promise<PDFDocument> => PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false, throwOnInvalidObject: false });

function text(o: PDFObject | undefined): string {
  if (!o) return '';
  if (o instanceof PDFRawStream || o instanceof PDFStream) return `${o.dict.toString()}#${o instanceof PDFRawStream ? hash(o.contents) : ''}`;
  return o.toString();
}
function hash(b: Uint8Array): string {
  let h = 2166136261;
  for (const x of b) h = Math.imul(h ^ x, 16777619) >>> 0;
  return `${b.length}:${h}`;
}

export async function analyzeUpdates(bytes: Uint8Array, signedEnd: number): Promise<UpdateAnalysis> {
  if (signedEnd >= bytes.length) return { onlySignatures: true, changedObjects: 0, other: [] };
  let before: PDFDocument;
  let after: PDFDocument;
  try {
    before = await load(bytes.subarray(0, signedEnd));
    after = await load(bytes);
  } catch {
    return { onlySignatures: false, changedObjects: -1, other: ['the later part of the file could not be read'] };
  }
  const b = before.context;
  const a = after.context;
  const added = new Map<string, PDFObject>();
  const changed = new Map<string, { old: PDFObject; now: PDFObject }>();
  for (const [ref, obj] of a.enumerateIndirectObjects()) {
    const old = b.lookup(ref);
    const key = `${ref.objectNumber} ${ref.generationNumber}`;
    if (old === undefined) added.set(key, obj);
    else if (text(old) !== text(obj)) changed.set(key, { old, now: obj });
  }
  const other: string[] = [];
  if (added.size + changed.size === 0) other.push('extra data was appended after the signature');
  const addedOk = new Set<string>();
  for (const [key, obj] of added) {
    const d = obj instanceof PDFStream ? obj.dict : obj instanceof PDFDict ? obj : null;
    const type = d ? nameOf(a, d.get(N('Type')))?.decodeText() : undefined;
    const sub = d ? nameOf(a, d.get(N('Subtype')))?.decodeText() : undefined;
    const ft = d ? nameOf(a, d.get(N('FT')))?.decodeText() : undefined;
    if (type === 'Sig' || type === 'DocTimeStamp' || (sub === 'Widget' && ft === 'Sig') || (obj instanceof PDFStream && (sub === 'Form' || type === 'XObject')) || type === 'Font' || type === 'FontDescriptor' || type === 'XRef' || type === 'ObjStm') addedOk.add(key);
    else other.push(`a new ${type ?? sub ?? (obj instanceof PDFArray ? 'array' : 'object')} (object ${key.split(' ')[0]})`);
  }
  const rootRef = a.trailerInfo.Root;
  const rootKey = rootRef instanceof PDFRef ? `${rootRef.objectNumber} ${rootRef.generationNumber}` : '';
  const acroRef = after.catalog.get(N('AcroForm'));
  const acroKey = acroRef instanceof PDFRef ? `${acroRef.objectNumber} ${acroRef.generationNumber}` : '';
  const sameExcept = (x: PDFDict, y: PDFDict, ignore: string[]): boolean => {
    const keys = new Set([...x.keys(), ...y.keys()].map((k) => k.decodeText()));
    for (const k of keys) if (!ignore.includes(k) && text(x.get(N(k))) !== text(y.get(N(k)))) return false;
    return true;
  };
  /** `now` only adds references to objects that signing adds. */
  const arrayGrows = (oldA: PDFArray | undefined, newA: PDFArray | undefined): boolean => {
    const o = oldA ? oldA.asArray().map((x) => x.toString()) : [];
    const n = newA ? newA.asArray().map((x) => x.toString()) : [];
    if (!o.every((x, i) => n[i] === x)) return false;
    return n.slice(o.length).every((x) => {
      const m = /^(\d+) (\d+) R$/.exec(x);
      return m ? addedOk.has(`${m[1]} ${m[2]}`) : false;
    });
  };
  const arrayHolderOk = (oldD: PDFDict, newD: PDFDict, key: string): boolean => {
    const oldV = oldD.get(N(key));
    const newV = newD.get(N(key));
    if (oldV instanceof PDFRef || newV instanceof PDFRef) return oldV?.toString() === newV?.toString(); // the array itself is another object
    return arrayGrows(oldV instanceof PDFArray ? oldV : undefined, newV instanceof PDFArray ? newV : undefined);
  };
  const acroOk = (oldD: PDFDict | undefined, newD: PDFDict | undefined): boolean => {
    if (!newD) return false;
    if (!oldD) return true; // a form added together with the first signature
    return sameExcept(oldD, newD, ['Fields', 'SigFlags']) && arrayHolderOk(oldD, newD, 'Fields');
  };
  const pageKeys = new Set(after.getPages().map((p) => `${p.ref.objectNumber} ${p.ref.generationNumber}`));
  for (const [key, { old, now }] of changed) {
    const oldD = old instanceof PDFDict ? old : undefined;
    const newD = now instanceof PDFDict ? now : undefined;
    if (key === rootKey && oldD && newD) {
      const catalogOk = sameExcept(oldD, newD, ['AcroForm', 'Perms', 'DSS', 'Extensions']) && (acroRef instanceof PDFRef ? text(oldD.get(N('AcroForm'))) === text(newD.get(N('AcroForm'))) : acroOk(dictOf(b, oldD.get(N('AcroForm'))), dictOf(a, newD.get(N('AcroForm')))));
      if (!catalogOk) other.push('the document catalog was changed');
    } else if (key === acroKey && oldD && newD) {
      if (!acroOk(oldD, newD)) other.push('the form was changed');
    } else if (pageKeys.has(key) && oldD && newD) {
      if (!(sameExcept(oldD, newD, ['Annots']) && arrayHolderOk(oldD, newD, 'Annots'))) other.push(`page content or settings changed (object ${key.split(' ')[0]})`);
    } else if (old instanceof PDFArray && now instanceof PDFArray) {
      if (!arrayGrows(old, now)) other.push(`a list was changed (object ${key.split(' ')[0]})`);
    } else if (oldD && newD && nameOf(a, newD.get(N('FT')))?.decodeText() === 'Sig') {
      // An empty signature field that was signed: it gains a value and an appearance.
      if (!sameExcept(oldD, newD, ['V', 'AP'])) other.push(`a signature field was changed (object ${key.split(' ')[0]})`);
    } else other.push(`an existing object was changed (object ${key.split(' ')[0]})`);
  }
  void resolve;
  void items;
  void arrayOf;
  void PDFName;
  return { onlySignatures: other.length === 0, changedObjects: added.size + changed.size, other };
}
