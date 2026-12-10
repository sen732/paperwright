/**
 * Long-term validation data (the document security store, /DSS) and what can honestly be said about it.
 *
 * Five separate questions, never merged into one "LTV valid" flag:
 *  1. embedded       - the file carries certificates, OCSP responses or CRLs (in /DSS, its /VRI entry for this signature, or the signature itself);
 *  2. dataChecked    - each response/list names a certificate of the signer's chain and carries a valid signature by that certificate's issuer or an authorised responder;
 *  3. trust          - whether the chain leads to a certificate the reader trusts (the ordinary `trust` of the report; nothing here changes it);
 *  4. revocation     - what the checked data says about each certificate of the chain, and whether it covers the whole chain and is not older than the signing time;
 *  5. independentlyVerified - always false: no second implementation judged this file inside Paperwright.
 */

import { PDFDict, PDFDocument, PDFRawStream, decodePDFRawStream, type PDFObject } from 'pdf-lib';
import { N, arrayOf, dictOf, items, resolve } from '../edit/pdf-objects';
import { sha } from '../security/primitives';
import { TAG, isContext, isUniversal, parseAsn1, type Asn1 } from './der';
import { checkCrl, checkOcsp, parseCrl, parseOcsp, type Crl, type Finding, type Ocsp } from './revocation';
import { parseCertificate, type Certificate } from './x509';

export interface ValidationStore {
  /** The document has a /DSS dictionary. */
  present: boolean;
  certs: Uint8Array[];
  crls: Uint8Array[];
  ocsps: Uint8Array[];
  /** Entries of /VRI: the data kept for one signature, by the upper-case SHA-1 (hex) of that signature. */
  vri: Map<string, { certs: Uint8Array[]; crls: Uint8Array[]; ocsps: Uint8Array[] }>;
}

export const emptyStore = (): ValidationStore => ({ present: false, certs: [], crls: [], ocsps: [], vri: new Map() });

function streams(ctx: PDFDocument['context'], list: PDFObject | undefined): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (const entry of items(arrayOf(ctx, list))) {
    const s = resolve(ctx, entry);
    if (s instanceof PDFRawStream) {
      try {
        out.push(decodePDFRawStream(s).decode());
      } catch {
        /* an unreadable stream is skipped */
      }
    }
  }
  return out;
}

/** Reads the /DSS dictionary; a file without one, or that cannot be read, gives an empty store. */
export async function readValidationStore(bytes: Uint8Array): Promise<ValidationStore> {
  let doc: PDFDocument;
  try {
    doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false, throwOnInvalidObject: false });
  } catch {
    return emptyStore();
  }
  try {
    return readStoreOf(doc);
  } catch {
    return emptyStore(); // damaged or hostile structure: no usable store
  }
}

function readStoreOf(doc: PDFDocument): ValidationStore {
  const ctx = doc.context;
  const dss = dictOf(ctx, doc.catalog.get(N('DSS')));
  if (!dss) return emptyStore();
  const store: ValidationStore = { present: true, certs: streams(ctx, dss.get(N('Certs'))), crls: streams(ctx, dss.get(N('CRLs'))), ocsps: streams(ctx, dss.get(N('OCSPs'))), vri: new Map() };
  const vri = dictOf(ctx, dss.get(N('VRI')));
  if (vri) {
    for (const key of vri.keys()) {
      const entry = dictOf(ctx, vri.get(key));
      if (entry) store.vri.set(key.decodeText().toUpperCase(), { certs: streams(ctx, entry.get(N('Cert'))), crls: streams(ctx, entry.get(N('CRL'))), ocsps: streams(ctx, entry.get(N('OCSP'))) });
    }
  }
  return store;
}

/** The /VRI key of a signature: SHA-1 of the signature value (the DER of the CMS object, without the zero padding of /Contents). */
export async function vriKey(cmsWithPadding: Uint8Array): Promise<{ trimmed: string; padded: string }> {
  const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('').toUpperCase();
  let length = cmsWithPadding.length;
  try {
    const node = parseAsn1(cmsWithPadding);
    length = node.raw.length;
  } catch {
    /* keep the whole value */
  }
  return { trimmed: hex(await sha('SHA-1', cmsWithPadding.subarray(0, length))), padded: hex(await sha('SHA-1', cmsWithPadding)) };
}

/** The OCSP responses and CRLs inside a signature (Adobe's revocation-information attribute), as DER. */
export function archivedRevocation(attribute: Asn1 | null): { crls: Uint8Array[]; ocsps: Uint8Array[] } {
  const out = { crls: [] as Uint8Array[], ocsps: [] as Uint8Array[] };
  if (!attribute || !isUniversal(attribute, TAG.SEQUENCE)) return out;
  for (const part of attribute.children) {
    const list = part.children[0];
    if (!list) continue;
    if (isContext(part, 0)) out.crls.push(...list.children.map((c) => c.raw));
    else if (isContext(part, 1)) out.ocsps.push(...list.children.map((c) => c.raw));
  }
  return out;
}

export type RevocationStatus = 'not-checked' | 'good' | 'revoked' | 'inconclusive';

export interface ChainCoverage {
  subject: string;
  /** What was found for this certificate; null when no embedded data names it. */
  finding: { source: 'ocsp' | 'crl'; verified: boolean; status: 'good' | 'revoked' | 'unknown'; thisUpdate?: string; nextUpdate?: string; signedBy?: string; revokedAt?: string; problem?: string } | null;
  /** A trust anchor (the end of a chain that reaches a certificate the reader trusts, or a self-issued root) needs no revocation answer of its own. */
  anchor: boolean;
}

export interface ValidationReport {
  embedded: { present: boolean; certificates: number; crls: number; ocsps: number; inSignature: { crls: number; ocsps: number }; vriEntry: boolean; addedAfterSigning: boolean | null };
  dataChecked: { ocsp: { total: number; verified: number }; crl: { total: number; verified: number } };
  coverage: ChainCoverage[];
  revocation: RevocationStatus;
  /** What the signing time used for freshness rests on. */
  timeBasis: 'trusted-timestamp' | 'signer-claim' | 'none';
  /** Always false here: a second, independent implementation did not judge this file. */
  independentlyVerified: false;
  notes: string[];
}

const iso = (d: Date | undefined): string | undefined => d?.toISOString();

export interface AssessInput {
  /** The chain from the signer's certificate upwards. */
  chain: readonly Certificate[];
  /** Whether the chain's last certificate is one the reader trusts. */
  chainTrusted: boolean;
  store: ValidationStore;
  /** The store as it was when the signature was made (null when not known). */
  storeAtSigning: ValidationStore | null;
  key: { trimmed: string; padded: string } | null;
  inSignature: { crls: Uint8Array[]; ocsps: Uint8Array[] };
  /** Certificates found in the signature and its timestamp, which help find issuers and responders. */
  extraCertificates: readonly Certificate[];
  referenceTime: Date | null;
  timeBasis: 'trusted-timestamp' | 'signer-claim';
  now: Date;
}

export async function assessValidation(input: AssessInput): Promise<ValidationReport> {
  const notes: string[] = [];
  const entry = input.key ? input.store.vri.get(input.key.trimmed) ?? input.store.vri.get(input.key.padded) : undefined;
  const unique = (list: Uint8Array[]): Uint8Array[] => {
    const seen = new Set<string>();
    return list.filter((b) => {
      const k = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
      return seen.has(k) ? false : (seen.add(k), true);
    });
  };
  const certBlobs = unique([...input.store.certs, ...(entry?.certs ?? [])]);
  const inSigOcsps = unique(input.inSignature.ocsps);
  const inSigCrls = unique(input.inSignature.crls);
  const ocspBlobs = unique([...input.store.ocsps, ...(entry?.ocsps ?? []), ...inSigOcsps]);
  const crlBlobs = unique([...input.store.crls, ...(entry?.crls ?? []), ...inSigCrls]);
  const pool: Certificate[] = [...input.extraCertificates];
  for (const der of certBlobs) {
    try {
      pool.push(parseCertificate(der));
    } catch {
      /* unreadable */
    }
  }
  const ocsps: Ocsp[] = [];
  const crls: Crl[] = [];
  for (const der of ocspBlobs) {
    try {
      ocsps.push(parseOcsp(der));
    } catch {
      notes.push('An embedded OCSP response could not be read.');
    }
  }
  for (const der of crlBlobs) {
    try {
      crls.push(parseCrl(der));
    } catch {
      notes.push('An embedded revocation list could not be read.');
    }
  }
  const total = { ocsp: ocsps.length, crl: crls.length };
  const usedVerified = { ocsp: new Set<Ocsp>(), crl: new Set<Crl>() };
  const coverage: ChainCoverage[] = [];
  const future = new Date(input.now.getTime() + 24 * 3600 * 1000);
  for (let i = 0; i < input.chain.length; i++) {
    const cert = input.chain[i] as Certificate;
    const issuer = input.chain[i + 1];
    const last = i === input.chain.length - 1;
    const anchor = last && (cert.selfIssued || input.chainTrusted);
    if (anchor) {
      coverage.push({ subject: cert.commonName, finding: null, anchor: true });
      continue;
    }
    if (!issuer) {
      coverage.push({ subject: cert.commonName, finding: null, anchor: false });
      continue;
    }
    const found: Finding[] = [];
    for (const o of ocsps) {
      const f = await checkOcsp(o, cert, issuer, pool);
      if (f) {
        found.push(f);
        if (f.verified) usedVerified.ocsp.add(o);
      }
    }
    for (const c of crls) {
      const f = await checkCrl(c, cert, issuer);
      if (f) {
        found.push(f);
        if (f.verified) usedVerified.crl.add(c);
      }
    }
    // Prefer verified findings; among them a revoked one outweighs everything, then the most recent.
    const rank = (f: Finding): number => (f.verified ? (f.status === 'revoked' ? 3 : f.status === 'good' ? 2 : 1) : 0);
    found.sort((a, b) => rank(b) - rank(a) || (b.thisUpdate?.getTime() ?? 0) - (a.thisUpdate?.getTime() ?? 0));
    const best = found[0];
    if (!best) {
      coverage.push({ subject: cert.commonName, finding: null, anchor: false });
      continue;
    }
    // A verified "good" that is too old to say anything about the time of signing is not good enough.
    let problem = best.problem;
    let status = best.status;
    if (best.verified && best.thisUpdate && best.thisUpdate > future) {
      problem = 'the data is dated in the future';
      status = 'unknown';
    } else if (best.verified && status === 'good' && input.referenceTime && best.thisUpdate && best.thisUpdate < input.referenceTime) {
      problem = 'the data is older than the signing time, so it does not show the certificate was valid when signing';
      status = 'unknown';
    }
    coverage.push({ subject: cert.commonName, anchor: false, finding: { source: best.source, verified: best.verified, status, ...(best.thisUpdate ? { thisUpdate: iso(best.thisUpdate) as string } : {}), ...(best.nextUpdate ? { nextUpdate: iso(best.nextUpdate) as string } : {}), ...(best.signedBy ? { signedBy: best.signedBy } : {}), ...(best.revokedAt ? { revokedAt: iso(best.revokedAt) as string } : {}), ...(problem ? { problem } : {}) } });
  }
  const dataChecked = { ocsp: { total: total.ocsp, verified: usedVerified.ocsp.size }, crl: { total: total.crl, verified: usedVerified.crl.size } };
  const inSig = input.inSignature.crls.length + input.inSignature.ocsps.length;
  const anything = certBlobs.length + ocspBlobs.length + crlBlobs.length > 0;
  let revocation: RevocationStatus = 'not-checked';
  const needed = coverage.filter((c) => !c.anchor);
  if (ocsps.length + crls.length > 0) {
    const verifiedFindings = needed.filter((c) => c.finding?.verified);
    if (needed.some((c) => c.finding?.verified && c.finding.status === 'revoked')) revocation = 'revoked';
    else if (needed.length > 0 && needed.every((c) => c.finding?.verified && c.finding.status === 'good')) revocation = 'good';
    else revocation = 'inconclusive';
    if (revocation === 'inconclusive') {
      const missing = needed.filter((c) => !c.finding).map((c) => c.subject);
      if (missing.length) notes.push(`No revocation data covers: ${missing.join(', ')}.`);
      const bad = needed.filter((c) => c.finding && (!c.finding.verified || c.finding.status !== 'good')).map((c) => `${c.subject}${c.finding?.problem ? ` (${c.finding.problem})` : ''}`);
      if (bad.length) notes.push(`Revocation data that cannot be relied on: ${bad.join('; ')}.`);
    }
    if (verifiedFindings.length === 0 && revocation === 'inconclusive') notes.push('None of the embedded revocation data could be checked against this certificate chain.');
  }
  if (revocation === 'good' && !input.chainTrusted) notes.push('The revocation data was checked against the certificates inside the file, not against a trusted root: it does not establish that the signer can be trusted.');
  if (revocation === 'good' && input.timeBasis === 'signer-claim') notes.push('The signing time used for the freshness check is the one the signer stated; no trusted timestamp vouches for it.');
  if (anything) notes.push('Embedded data is evidence only if it is checked; "good" above means a signature by the issuer or an authorised responder says so, nothing more.');
  const addedAfterSigning = input.storeAtSigning ? input.store.certs.length + input.store.crls.length + input.store.ocsps.length + input.store.vri.size > input.storeAtSigning.certs.length + input.storeAtSigning.crls.length + input.storeAtSigning.ocsps.length + input.storeAtSigning.vri.size : null;
  return {
    embedded: { present: input.store.present, certificates: certBlobs.length, crls: crlBlobs.length - inSigCrls.length, ocsps: ocspBlobs.length - inSigOcsps.length, inSignature: { crls: inSigCrls.length, ocsps: inSigOcsps.length }, vriEntry: Boolean(entry), addedAfterSigning },
    dataChecked,
    coverage,
    revocation,
    timeBasis: input.referenceTime ? input.timeBasis : 'none',
    independentlyVerified: false,
    notes: inSig >= 0 ? notes : notes,
  };
}

void PDFDict;
