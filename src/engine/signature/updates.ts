/**
 * What happened to a document after a signature was made. A document signed by several people grows by incremental
 * updates that only add signatures; those do not change what an earlier signer saw. Anything else (text, pages, form
 * values, annotations) is a change the earlier signer did not approve. The check here is deliberately strict: an update
 * counts as "only signatures" when every changed object is of a kind that signing adds or extends.
 */

import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, PDFRef, PDFStream, type PDFObject } from 'pdf-lib';
import { N, arrayOf, dictOf, items, nameOf, resolve } from '../edit/pdf-objects';

/** What a later revision did, in the terms a certified document's permission levels (DocMDP) are written in. */
export type ChangeKind = 'signature' | 'form-fill' | 'annotation' | 'validation-data';

export interface UpdateAnalysis {
  /** Nothing differs from the signed revision other than additions that signing makes. */
  onlySignatures: boolean;
  /** The number of objects added or changed after the signed revision. */
  changedObjects: number;
  /** What was found that is not a signature, a form fill-in or an annotation, in plain words (empty when there is none). */
  other: string[];
  /** Which permitted kinds of change happened: signatures added, form fields filled in, annotations added/changed/removed. */
  kinds: ChangeKind[];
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
  if (signedEnd >= bytes.length) return { onlySignatures: true, changedObjects: 0, other: [], kinds: [] };
  let before: PDFDocument;
  let after: PDFDocument;
  try {
    before = await load(bytes.subarray(0, signedEnd));
    after = await load(bytes);
  } catch {
    return { onlySignatures: false, changedObjects: -1, other: ['the later part of the file could not be read'], kinds: [] };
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
  const kinds = new Set<ChangeKind>();
  // The document security store (/DSS): certificates, OCSP responses and CRLs. Adding them changes nothing a signer saw.
  const dssKeys = new Set<string>();
  {
    const walk = (o: PDFObject | undefined, depth: number): void => {
      if (!o || depth > 6) return;
      if (o instanceof PDFRef) {
        const key = `${o.objectNumber} ${o.generationNumber}`;
        if (dssKeys.has(key)) return;
        dssKeys.add(key);
        walk(a.lookup(o), depth + 1);
      } else if (o instanceof PDFArray) for (const x of o.asArray()) walk(x, depth + 1);
      else if (o instanceof PDFDict) for (const k of o.keys()) walk(o.get(k), depth + 1);
    };
    walk(after.catalog.get(N('DSS')), 0);
  }
  if (added.size + changed.size === 0) other.push('extra data was appended after the signature');
  const addedOk = new Set<string>(); // signatures and the drawings, fonts and tables that come with them
  const addedAnnot = new Set<string>(); // new comments and other annotations that are not form fields
  const addedSig = new Set<string>();
  for (const [key, obj] of added) {
    if (dssKeys.has(key)) {
      addedOk.add(key);
      kinds.add('validation-data');
      continue;
    }
    const d = obj instanceof PDFStream ? obj.dict : obj instanceof PDFDict ? obj : null;
    const type = d ? nameOf(a, d.get(N('Type')))?.decodeText() : undefined;
    const sub = d ? nameOf(a, d.get(N('Subtype')))?.decodeText() : undefined;
    const ft = d ? nameOf(a, d.get(N('FT')))?.decodeText() : undefined;
    if (type === 'Sig' || type === 'DocTimeStamp' || (sub === 'Widget' && ft === 'Sig')) {
      addedOk.add(key);
      addedSig.add(key);
    } else if ((obj instanceof PDFStream && (sub === 'Form' || type === 'XObject')) || type === 'Font' || type === 'FontDescriptor' || type === 'XRef' || type === 'ObjStm') addedOk.add(key);
    else if (obj instanceof PDFDict && sub !== undefined && sub !== 'Widget' && (type === 'Annot' || sub === 'Text' || sub === 'Popup' || sub === 'FreeText' || sub === 'Highlight' || sub === 'Ink' || sub === 'Stamp' || sub === 'Square' || sub === 'Circle' || sub === 'Line' || sub === 'Underline' || sub === 'StrikeOut' || sub === 'Link')) addedAnnot.add(key);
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
  /** Compares two lists of references: what was added must be signatures (or, with `annots`, annotations); removals are annotation removals. */
  const listDelta = (oldA: PDFArray | undefined, newA: PDFArray | undefined, annots: boolean): boolean => {
    const o = oldA ? oldA.asArray().map((x) => x.toString()) : [];
    const n = newA ? newA.asArray().map((x) => x.toString()) : [];
    const gone = o.filter((x) => !n.includes(x));
    if (gone.length > 0) {
      if (!annots) return false;
      kinds.add('annotation');
    }
    for (const x of n.filter((y) => !o.includes(y))) {
      const ref = /^(\d+) (\d+) R$/.exec(x);
      if (!ref) return false;
      const key = `${ref[1]} ${ref[2]}`;
      if (addedSig.has(key)) kinds.add('signature');
      else if (addedOk.has(key)) continue;
      else if (annots && addedAnnot.has(key)) kinds.add('annotation');
      else return false;
    }
    // What stayed must stay in the same order.
    const kept = o.filter((x) => n.includes(x));
    return kept.every((x, i) => n.filter((y) => o.includes(y))[i] === x);
  };
  const arrayHolderOk = (oldD: PDFDict, newD: PDFDict, key: string, annots: boolean): boolean => {
    const oldV = oldD.get(N(key));
    const newV = newD.get(N(key));
    if (oldV instanceof PDFRef || newV instanceof PDFRef) return oldV?.toString() === newV?.toString(); // the array itself is another object
    return listDelta(oldV instanceof PDFArray ? oldV : undefined, newV instanceof PDFArray ? newV : undefined, annots);
  };
  const acroOk = (oldD: PDFDict | undefined, newD: PDFDict | undefined): boolean => {
    if (!newD) return false;
    if (!oldD) {
      kinds.add('signature');
      return true; // a form added together with the first signature
    }
    if (!sameExcept(oldD, newD, ['Fields', 'SigFlags', 'NeedAppearances']) || !arrayHolderOk(oldD, newD, 'Fields', false)) return false;
    if (text(oldD.get(N('SigFlags'))) !== text(newD.get(N('SigFlags')))) kinds.add('signature');
    if (text(oldD.get(N('NeedAppearances'))) !== text(newD.get(N('NeedAppearances')))) kinds.add('form-fill');
    return true;
  };
  const pageKeys = new Set(after.getPages().map((p) => `${p.ref.objectNumber} ${p.ref.generationNumber}`));
  for (const [key, { old, now }] of changed) {
    if (dssKeys.has(key)) {
      kinds.add('validation-data');
      continue;
    }
    const oldD = old instanceof PDFDict ? old : undefined;
    const newD = now instanceof PDFDict ? now : undefined;
    const sub = newD ? nameOf(a, newD.get(N('Subtype')))?.decodeText() : undefined;
    const ft = newD ? nameOf(a, newD.get(N('FT')))?.decodeText() : undefined;
    const num = key.split(' ')[0];
    if (key === rootKey && oldD && newD) {
      if (text(oldD.get(N('DSS'))) !== text(newD.get(N('DSS')))) kinds.add('validation-data');
      const catalogOk = sameExcept(oldD, newD, ['AcroForm', 'Perms', 'DSS', 'Extensions']) && (acroRef instanceof PDFRef ? text(oldD.get(N('AcroForm'))) === text(newD.get(N('AcroForm'))) : acroOk(dictOf(b, oldD.get(N('AcroForm'))), dictOf(a, newD.get(N('AcroForm')))));
      if (!catalogOk) other.push('the document catalog was changed');
    } else if (key === acroKey && oldD && newD) {
      if (!acroOk(oldD, newD)) other.push('the form was changed');
    } else if (pageKeys.has(key) && oldD && newD) {
      if (!(sameExcept(oldD, newD, ['Annots']) && arrayHolderOk(oldD, newD, 'Annots', true))) other.push(`page content or settings changed (object ${num})`);
    } else if (old instanceof PDFArray && now instanceof PDFArray) {
      if (!listDelta(old, now, true)) other.push(`a list was changed (object ${num})`);
    } else if (oldD && newD && ft === 'Sig') {
      // An empty signature field that was signed: it gains a value and an appearance.
      if (sameExcept(oldD, newD, ['V', 'AP'])) kinds.add('signature');
      else other.push(`a signature field was changed (object ${num})`);
    } else if (oldD && newD && (ft !== undefined || sub === 'Widget')) {
      // A form field or its widget: filling it in changes the value, the appearance and the appearance state, nothing else.
      if (sameExcept(oldD, newD, ['V', 'AP', 'AS', 'I'])) kinds.add('form-fill');
      else other.push(`a form field was changed beyond its value (object ${num})`);
    } else if (oldD && newD && sub !== undefined && nameOf(a, newD.get(N('Type')))?.decodeText() !== 'Page') {
      kinds.add('annotation');
    } else other.push(`an existing object was changed (object ${num})`);
  }
  void resolve;
  void items;
  void arrayOf;
  const only = other.length === 0 && [...kinds].every((k) => k === 'signature' || k === 'validation-data');
  return { onlySignatures: only, changedObjects: added.size + changed.size, other, kinds: [...kinds] };
}
