/**
 * Adds validation data (certificates, OCSP responses, CRLs) to the document security store (/DSS) as an incremental update:
 * every byte before it stays exactly as it was, so earlier signatures keep verifying. Paperwright never goes online, so the
 * data is supplied by the person (files they obtained elsewhere) plus the certificates the signatures already carry.
 * Embedding data does not make it valid: the signature report checks it separately (see ltv.ts).
 */

import { PDFArray, PDFDict, PDFDocument, PDFRawStream, PDFRef, decodePDFRawStream, type PDFObject } from 'pdf-lib';
import { PaperwrightError } from '../../shared/errors';
import { N, arrayOf, dictOf, items, resolve } from '../edit/pdf-objects';
import { findSignatures, verifySignatures } from './inspect';
import { parseCms } from './cms';
import { readValidationStore, vriKey } from './ltv';
import { derBlobs, parseCrl, parseOcsp } from './revocation';
import { parseCertificate } from './x509';

export interface ValidationInput {
  certificates?: Uint8Array[];
  ocsps?: Uint8Array[];
  crls?: Uint8Array[];
  /** The signature (field name) the data belongs to; without it, every signed signature gets an entry. */
  fieldName?: string;
  /** Also embed the certificates each signature (and its timestamp) carries. Default true. */
  includeSignatureCertificates?: boolean;
}

const enc = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0) & 255);
const refuse = (m: string): PaperwrightError => new PaperwrightError('edit-invalid-selection', m);
const pad = (n: number, w: number): string => String(n).padStart(w, '0');
const hexKey = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

function lastStartXref(bytes: Uint8Array): number {
  const tail = new TextDecoder('latin1').decode(bytes.subarray(Math.max(0, bytes.length - 2048)));
  const at = tail.lastIndexOf('startxref');
  const n = at >= 0 ? /startxref\s+(\d+)/.exec(tail.slice(at)) : null;
  if (!n) throw refuse('This file has no cross-reference position. Open and save it once to repair it first.');
  return Number(n[1]);
}
function sizeOf(bytes: Uint8Array): number {
  const tail = new TextDecoder('latin1').decode(bytes.subarray(Math.max(0, bytes.length - 4096)));
  let size = 0;
  for (const m of tail.matchAll(/\/Size\s+(\d+)/g)) size = Math.max(size, Number(m[1]));
  return size > 0 ? size - 1 : 0;
}

interface NewObject {
  num: number;
  gen: number;
  body: Uint8Array;
  stream?: Uint8Array;
}

/** Appends `objects` as an incremental update (classic table or cross-reference stream, following the original). */
function appendUpdate(original: Uint8Array, doc: PDFDocument, objects: NewObject[], size: number): Uint8Array {
  const ctx = doc.context;
  const rootRef = ctx.trailerInfo.Root;
  if (!(rootRef instanceof PDFRef)) throw refuse('This file has no document catalog.');
  const prev = lastStartXref(original);
  const parts: Uint8Array[] = [];
  let at = original.length;
  const push = (b: Uint8Array): void => {
    parts.push(b);
    at += b.length;
  };
  if (original[original.length - 1] !== 0x0a) push(enc('\n'));
  const offsets = new Map<number, { offset: number; gen: number }>();
  const ordered = [...objects].sort((a, b) => a.num - b.num);
  for (const o of ordered) {
    offsets.set(o.num, { offset: at, gen: o.gen });
    push(enc(`${o.num} ${o.gen} obj\n`));
    push(o.body);
    if (o.stream) {
      push(enc('\nstream\n'));
      push(o.stream);
      push(enc('\nendstream'));
    }
    push(enc('\nendobj\n'));
  }
  const total = Math.max(size, ...ordered.map((o) => o.num + 1));
  const idArray = ctx.trailerInfo.ID instanceof PDFArray ? (ctx.trailerInfo.ID as PDFArray).toString() : null;
  const infoRef = ctx.trailerInfo.Info instanceof PDFRef ? ` /Info ${ctx.trailerInfo.Info.objectNumber} 0 R` : '';
  const usesStreams = !new TextDecoder('latin1').decode(original.subarray(prev, prev + 4)).startsWith('xref');
  const xrefAt = at;
  const runs = (nums: number[]): string[] => {
    const out: string[] = [];
    for (let i = 0; i < nums.length; ) {
      let j = i;
      while (j + 1 < nums.length && (nums[j + 1] as number) === (nums[j] as number) + 1) j++;
      out.push(`${nums[i]} ${j - i + 1}`);
      i = j + 1;
    }
    return out;
  };
  if (!usesStreams) {
    let table = 'xref\n';
    const nums = ordered.map((o) => o.num);
    for (let i = 0; i < nums.length; ) {
      let j = i;
      while (j + 1 < nums.length && (nums[j + 1] as number) === (nums[j] as number) + 1) j++;
      table += `${nums[i]} ${j - i + 1}\n`;
      for (let n = i; n <= j; n++) {
        const o = offsets.get(nums[n] as number) as { offset: number; gen: number };
        table += `${pad(o.offset, 10)} ${pad(o.gen, 5)} n \n`;
      }
      i = j + 1;
    }
    table += `trailer\n<< /Size ${total} /Root ${rootRef.objectNumber} ${rootRef.generationNumber} R${infoRef}${idArray ? ` /ID ${idArray}` : ''} /Prev ${prev} >>\nstartxref\n${xrefAt}\n%%EOF\n`;
    push(enc(table));
  } else {
    const streamNum = total;
    const nums = [...ordered.map((o) => o.num), streamNum];
    const rows: number[] = [];
    for (const n of nums) {
      const o = n === streamNum ? { offset: xrefAt, gen: 0 } : (offsets.get(n) as { offset: number; gen: number });
      rows.push(1, (o.offset >>> 24) & 255, (o.offset >>> 16) & 255, (o.offset >>> 8) & 255, o.offset & 255, (o.gen >> 8) & 255, o.gen & 255);
    }
    const data = Uint8Array.from(rows);
    push(enc(`${streamNum} 0 obj\n<< /Type /XRef /Size ${streamNum + 1} /W [1 4 2] /Index [${runs(nums).join(' ')}] /Root ${rootRef.objectNumber} ${rootRef.generationNumber} R${infoRef}${idArray ? ` /ID ${idArray}` : ''} /Prev ${prev} /Length ${data.length} >>\nstream\n`));
    push(data);
    push(enc(`\nendstream\nendobj\nstartxref\n${xrefAt}\n%%EOF\n`));
  }
  const out = new Uint8Array(at);
  out.set(original, 0);
  let w = original.length;
  for (const p of parts) {
    out.set(p, w);
    w += p.length;
  }
  return out;
}

export interface ValidationAdded {
  bytes: Uint8Array;
  added: { certificates: number; ocsps: number; crls: number };
  /** Signatures that got a /VRI entry. */
  signatures: string[];
}

export async function addValidationData(original: Uint8Array, input: ValidationInput): Promise<ValidationAdded> {
  let doc: PDFDocument;
  try {
    doc = await PDFDocument.load(original, { updateMetadata: false, throwOnInvalidObject: true });
  } catch (e) {
    if (/encrypted/i.test(e instanceof Error ? e.message : '')) throw refuse('A password protected document cannot be given validation data here (the data would have to be encrypted with the file).');
    throw refuse('This file could not be read, so validation data cannot be added.');
  }
  const ctx = doc.context;
  if (ctx.trailerInfo.Encrypt) throw refuse('A password protected document cannot be given validation data here.');
  const rootRef = ctx.trailerInfo.Root;
  if (!(rootRef instanceof PDFRef)) throw refuse('This file has no document catalog.');
  const signatures = (await findSignatures(original)).filter((s) => s.signed && s.contents);
  const targets = input.fieldName ? signatures.filter((s) => s.fieldName === input.fieldName) : signatures;
  if (signatures.length === 0) throw refuse('This document has no signature, so there is nothing to add validation data for.');
  if (targets.length === 0) throw refuse(`There is no signed signature called "${input.fieldName}".`);

  // -- the data, checked for being what it claims to be ----------------------------------------------------------------
  const certs: Uint8Array[] = [];
  const ocsps: Uint8Array[] = [];
  const crls: Uint8Array[] = [];
  for (const c of input.certificates ?? []) {
    try {
      parseCertificate(c);
    } catch {
      throw refuse('One of the certificates is not a readable X.509 certificate. Nothing was added.');
    }
    certs.push(c);
  }
  for (const o of input.ocsps ?? []) {
    try {
      if (parseOcsp(o).responseStatus !== 'successful') throw new Error('not successful');
    } catch (e) {
      throw refuse(`One of the OCSP responses is not a usable response (${e instanceof Error ? e.message : 'unreadable'}). Nothing was added.`);
    }
    ocsps.push(o);
  }
  for (const c of input.crls ?? []) {
    try {
      parseCrl(c);
    } catch {
      throw refuse('One of the revocation lists (CRL) is not readable. Nothing was added.');
    }
    crls.push(c);
  }
  if (input.includeSignatureCertificates !== false) {
    for (const s of targets) {
      try {
        const cms = parseCms(s.contents as Uint8Array);
        for (const c of cms.certificates) certs.push(c.der);
      } catch {
        /* the signature report already says it cannot be read */
      }
    }
  }
  if (certs.length + ocsps.length + crls.length === 0) throw refuse('There is no validation data to add. Choose certificate, OCSP response or CRL files.');

  // -- what the store already holds ---------------------------------------------------------------------------------------
  const catalog = doc.catalog;
  const dssEntry = catalog.get(N('DSS'));
  const dssDict = dictOf(ctx, dssEntry);
  const have = new Map<string, PDFRef>(); // content -> existing stream
  const listOf = (dict: PDFDict | undefined, key: string): PDFObject[] => (dict ? items(arrayOf(ctx, dict.get(N(key)))) : []);
  const noteExisting = (list: PDFObject[]): void => {
    for (const e of list) {
      if (!(e instanceof PDFRef)) continue;
      const s = resolve(ctx, e);
      if (s instanceof PDFRawStream) {
        try {
          have.set(hexKey(decodePDFRawStream(s).decode()), e);
        } catch {
          /* skip */
        }
      }
    }
  };
  for (const k of ['Certs', 'CRLs', 'OCSPs']) noteExisting(listOf(dssDict, k));
  const vriDict = dictOf(ctx, dssDict?.get(N('VRI')));
  if (vriDict) for (const k of vriDict.keys()) for (const sub of ['Cert', 'CRL', 'OCSP']) noteExisting(listOf(dictOf(ctx, vriDict.get(k)), sub));

  let next = Math.max(ctx.largestObjectNumber, sizeOf(original)) + 1;
  const objects: NewObject[] = [];
  const counts = { certificates: 0, ocsps: 0, crls: 0 };
  const refFor = (data: Uint8Array, kind: keyof typeof counts): PDFRef => {
    const key = hexKey(data);
    const existing = have.get(key);
    if (existing) return existing;
    const ref = PDFRef.of(next++, 0);
    objects.push({ num: ref.objectNumber, gen: 0, body: enc(`<< /Length ${data.length} >>`), stream: data });
    have.set(key, ref);
    counts[kind]++;
    return ref;
  };
  const dedupe = (list: Uint8Array[]): Uint8Array[] => {
    const seen = new Set<string>();
    return list.filter((d) => (seen.has(hexKey(d)) ? false : (seen.add(hexKey(d)), true)));
  };
  const certRefs = dedupe(certs).map((d) => refFor(d, 'certificates'));
  const ocspRefs = dedupe(ocsps).map((d) => refFor(d, 'ocsps'));
  const crlRefs = dedupe(crls).map((d) => refFor(d, 'crls'));
  if (objects.length === 0) throw refuse('All of that validation data is already in the document.');

  // -- the dictionaries -----------------------------------------------------------------------------------------------------
  const merged = (existing: PDFObject[], added: PDFRef[]): PDFObject[] => {
    const known = new Set(existing.map((e) => e.toString()));
    return [...existing, ...added.filter((a) => !known.has(a.toString()))];
  };
  const dss = dssDict ? dssDict.clone() : ctx.obj({ Type: 'DSS' });
  if (!dssDict) dss.set(N('Type'), N('DSS'));
  if (certRefs.length || listOf(dssDict, 'Certs').length) dss.set(N('Certs'), ctx.obj(merged(listOf(dssDict, 'Certs'), certRefs)));
  if (crlRefs.length || listOf(dssDict, 'CRLs').length) dss.set(N('CRLs'), ctx.obj(merged(listOf(dssDict, 'CRLs'), crlRefs)));
  if (ocspRefs.length || listOf(dssDict, 'OCSPs').length) dss.set(N('OCSPs'), ctx.obj(merged(listOf(dssDict, 'OCSPs'), ocspRefs)));
  const names: string[] = [];
  const vri = vriDict ? vriDict.clone() : ctx.obj({});
  for (const s of targets) {
    const key = (await vriKey(s.contents as Uint8Array)).trimmed;
    const old = dictOf(ctx, vriDict?.get(N(key)));
    const entry = old ? old.clone() : ctx.obj({});
    const sigCerts = input.includeSignatureCertificates === false ? [] : (() => {
      try {
        return parseCms(s.contents as Uint8Array).certificates.map((c) => refFor(c.der, 'certificates'));
      } catch {
        return [];
      }
    })();
    const c = merged(listOf(old, 'Cert'), [...certRefs, ...sigCerts]);
    if (c.length) entry.set(N('Cert'), ctx.obj(c));
    const r = merged(listOf(old, 'CRL'), crlRefs);
    if (r.length) entry.set(N('CRL'), ctx.obj(r));
    const o = merged(listOf(old, 'OCSP'), ocspRefs);
    if (o.length) entry.set(N('OCSP'), ctx.obj(o));
    vri.set(N(key), entry);
    names.push(s.fieldName);
  }
  dss.set(N('VRI'), vri);
  const dssText = dss.toString();
  let dssNum: number;
  if (dssEntry instanceof PDFRef) dssNum = dssEntry.objectNumber;
  else dssNum = next++;
  objects.push({ num: dssNum, gen: dssEntry instanceof PDFRef ? dssEntry.generationNumber : 0, body: enc(dssText) });
  if (!(dssEntry instanceof PDFRef)) {
    const clone = catalog.clone();
    clone.set(N('DSS'), PDFRef.of(dssNum, 0));
    objects.push({ num: rootRef.objectNumber, gen: rootRef.generationNumber, body: enc(clone.toString()) });
  }
  const out = appendUpdate(original, doc, objects, next);

  // -- never hand back a file that damaged what was there ----------------------------------------------------------------------
  if (out.length <= original.length || !original.every((b, i) => out[i] === b)) throw new Error('internal error: the original bytes changed');
  const before = await verifySignatures(original, { trusted: [] });
  const after = await verifySignatures(out, { trusted: [] });
  for (const b of before) {
    const a = after.find((x) => x.fieldName === b.fieldName);
    if (b.integrity && !a?.integrity) throw refuse('Adding the data would have broken an existing signature, so nothing was changed.');
  }
  const store = await readValidationStore(out);
  if (store.certs.length + store.ocsps.length + store.crls.length === 0) throw refuse('The validation data could not be written back readably, so nothing was changed.');
  return { bytes: out, added: counts, signatures: names };
}

export interface SortedFiles {
  certificates: Uint8Array[];
  ocsps: Uint8Array[];
  crls: Uint8Array[];
  /** How many blobs were none of those. */
  unrecognised: number;
}

/** Sorts the contents of chosen files (DER, or PEM with several blocks) into certificates, OCSP responses and revocation lists. */
export function sortValidationFiles(files: readonly Uint8Array[]): SortedFiles {
  const out: SortedFiles = { certificates: [], ocsps: [], crls: [], unrecognised: 0 };
  for (const file of files) {
    for (const blob of derBlobs(file, /CERTIFICATE|CRL|OCSP/)) {
      try {
        parseCertificate(blob);
        out.certificates.push(blob);
        continue;
      } catch {
        /* not a certificate */
      }
      try {
        parseOcsp(blob);
        out.ocsps.push(blob);
        continue;
      } catch {
        /* not an OCSP response */
      }
      try {
        parseCrl(blob);
        out.crls.push(blob);
        continue;
      } catch {
        /* not a list */
      }
      out.unrecognised++;
    }
  }
  return out;
}
