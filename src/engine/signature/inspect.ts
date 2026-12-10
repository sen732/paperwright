/**
 * Digital signatures in a PDF: finding them, checking that they cover what they claim to, and evaluating the signer's
 * certificate chain against certificates the reader trusts. Everything here works offline. Revocation (CRL/OCSP) is
 * not checked, and the report says so.
 */

import { PDFDict, PDFDocument, PDFHexString, PDFName, PDFRef, PDFString, type PDFObject } from 'pdf-lib';
import { N, arrayOf, dictOf, items, nameOf, numberOf, refKey, resolve, textOf } from '../edit/pdf-objects';
import { checkCms, type TimestampCheck } from './cms';
import { analyzeUpdates } from './updates';
import { archivedRevocation, assessValidation, readValidationStore, vriKey, type RevocationStatus, type ValidationReport, type ValidationStore } from './ltv';
import { certificateSignedBy, fingerprint, parseCertificate, type Certificate } from './x509';

export interface FoundSignature {
  /** The fully qualified field name. */
  fieldName: string;
  /** The zero-based page the signature appears on, when it has an appearance there. */
  page: number | null;
  /** True when the field has been signed (it has a value); false for a field waiting for a signature. */
  signed: boolean;
  filter: string | null;
  subFilter: string | null;
  byteRange: number[] | null;
  contents: Uint8Array | null;
  /** The bytes of the file between the two signed ranges, read straight from the file. */
  gap: Uint8Array | null;
  signedTime: string | null;
  name: string | null;
  reason: string | null;
  location: string | null;
  contactInfo: string | null;
  /** 1, 2 or 3 when this is a certification signature (DocMDP), otherwise null. */
  certificationLevel: number | null;
  fieldRef: string | null;
}

const text = (ctx: PDFDict['context'], o: PDFObject | undefined): string | null => textOf(ctx, o) ?? null;

function hexValue(o: PDFObject | undefined): Uint8Array | null {
  if (o instanceof PDFHexString) return o.asBytes();
  if (o instanceof PDFString) return o.asBytes();
  return null;
}

/** Finds every signature field of the document, signed or not. Encrypted files are read without decrypting: the signature itself is never encrypted. */
export async function findSignatures(bytes: Uint8Array): Promise<FoundSignature[]> {
  try {
    return await findSignaturesUnchecked(bytes);
  } catch {
    return []; // a file that cannot be read has no signatures to show
  }
}

async function findSignaturesUnchecked(bytes: Uint8Array): Promise<FoundSignature[]> {
  let doc: PDFDocument;
  try {
    doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false, throwOnInvalidObject: false });
  } catch {
    return [];
  }
  const ctx = doc.context;
  const acro = dictOf(ctx, doc.catalog.get(N('AcroForm')));
  const out: FoundSignature[] = [];
  const pageOfWidget = new Map<string, number>();
  try {
    doc.getPages().forEach((p, index) => {
      for (const a of items(arrayOf(ctx, p.node.get(N('Annots'))))) if (a instanceof PDFRef) pageOfWidget.set(refKey(a), index);
    });
  } catch {
    /* a damaged page tree: the signatures are still listed, without their pages */
  }
  const seen = new Set<PDFObject>();
  const walk = (node: PDFObject | undefined, prefix: string, inheritedType: string | null, depth: number): void => {
    if (depth > 24) return;
    const dict = dictOf(ctx, node);
    if (!dict || seen.has(dict)) return;
    seen.add(dict);
    const partial = text(ctx, dict.get(N('T')));
    const name = partial ? (prefix ? `${prefix}.${partial}` : partial) : prefix;
    const type = nameOf(ctx, dict.get(N('FT')))?.decodeText() ?? inheritedType;
    const kids = items(arrayOf(ctx, dict.get(N('Kids'))));
    const widgetKids = kids.filter((k) => dictOf(ctx, k)?.has(N('Subtype')));
    if (type === 'Sig') {
      const ref = node instanceof PDFRef ? node : null;
      const v = dictOf(ctx, dict.get(N('V')));
      const widgetRef = ref && dict.has(N('Subtype')) ? ref : (widgetKids.find((k) => k instanceof PDFRef) as PDFRef | undefined) ?? null;
      const found: FoundSignature = {
        fieldName: name,
        page: widgetRef ? pageOfWidget.get(refKey(widgetRef)) ?? null : null,
        signed: Boolean(v),
        filter: v ? nameOf(ctx, v.get(N('Filter')))?.decodeText() ?? null : null,
        subFilter: v ? nameOf(ctx, v.get(N('SubFilter')))?.decodeText() ?? null : null,
        byteRange: null,
        contents: null,
        gap: null,
        signedTime: v ? text(ctx, v.get(N('M'))) : null,
        name: v ? text(ctx, v.get(N('Name'))) : null,
        reason: v ? text(ctx, v.get(N('Reason'))) : null,
        location: v ? text(ctx, v.get(N('Location'))) : null,
        contactInfo: v ? text(ctx, v.get(N('ContactInfo'))) : null,
        certificationLevel: null,
        fieldRef: ref ? refKey(ref) : null,
      };
      if (v) {
        const range = items(arrayOf(ctx, v.get(N('ByteRange')))).map((x) => numberOf(ctx, x));
        if (range.length === 4 && range.every((x): x is number => typeof x === 'number' && Number.isInteger(x) && x >= 0)) {
          found.byteRange = range;
          const [, l1, o2] = range as [number, number, number, number];
          if (o2 >= l1 && o2 <= bytes.length) found.gap = bytes.subarray(l1, o2);
        }
        found.contents = hexValue(resolve(ctx, v.get(N('Contents'))));
        for (const r of items(arrayOf(ctx, v.get(N('Reference'))))) {
          const rd = dictOf(ctx, r);
          if (rd && nameOf(ctx, rd.get(N('TransformMethod')))?.decodeText() === 'DocMDP') {
            const level = numberOf(ctx, dictOf(ctx, rd.get(N('TransformParams')))?.get(N('P')));
            found.certificationLevel = level === 1 || level === 2 || level === 3 ? level : 2;
          }
        }
      }
      out.push(found);
    }
    for (const k of kids) walk(k, name, type, depth + 1);
  };
  for (const f of items(arrayOf(ctx, acro?.get(N('Fields'))))) walk(f, '', null, 0);
  return out;
}

// --------------------------------- reports ------------------------------------

export type TrustStatus = 'trusted' | 'untrusted-root' | 'self-signed' | 'incomplete-chain' | 'bad-chain' | 'expired' | 'not-yet-valid' | 'wrong-key-usage' | 'unchecked';
export type Verdict = 'valid' | 'valid-untrusted' | 'modified' | 'invalid' | 'unsupported' | 'unsigned';

export interface SignerSummary {
  subject: string;
  commonName: string;
  issuer: string;
  serialHex: string;
  notBefore: string;
  notAfter: string;
  fingerprintSha256: string;
}
export interface SignatureReport {
  fieldName: string;
  page: number | null;
  verdict: Verdict;
  /** One line for the reader. */
  summary: string;
  /// Every problem and caveat found, in plain words.
  notes: string[];
  subFilter: string | null;
  signer: SignerSummary | null;
  claimedTime: string | null;
  reason: string | null;
  location: string | null;
  /** The digest and signature are correct for the bytes the signature covers. */
  integrity: boolean;
  /** The signature covers the whole file; false when the file was changed or extended after it was signed. */
  coversWholeFile: boolean;
  trust: TrustStatus;
  chain: string[];
  /**
   * The signature timestamp, when there is one. `valid`: the token is correct for this signature and signed by its authority's
   * key. `authority`: whether that authority's certificate chains to something the reader trusts (a valid token from an
   * authority nobody vouches for proves nothing about when the signature was made).
   */
  timestamp: { valid: boolean; time: string; authority: TrustStatus; authorityName?: string; problem?: string } | null;
  certificationLevel: number | null;
  /**
   * What embedded, checked revocation data says about the certificate chain; 'not-checked' when none is embedded (Paperwright never
   * goes online). Separate from `trust`, and never established by data that was not cryptographically checked.
   */
  revocation: RevocationStatus;
  /** The long-term validation data in the file and what was done with it. */
  validation?: ValidationReport;
  /** What came after the signed revision, when the signature does not reach the end of the file. */
  laterChanges?: 'signatures-only' | 'validation-data' | 'permitted' | 'other';
  /**
   * The document permissions a certifying signature sets (DocMDP), and whether the changes made after it respect them.
   * 'not-evaluated' when the later revisions could not be analysed.
   */
  docMdp: { level: 1 | 2 | 3; status: 'respected' | 'violated' | 'not-evaluated'; detail: string } | null;
}

export interface VerifyOptions {
  /** Certificates (DER) the reader trusts as roots or intermediates. */
  trusted?: readonly Uint8Array[];
  now?: Date;
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

async function summarize(cert: Certificate): Promise<SignerSummary> {
  return { subject: cert.subject, commonName: cert.commonName, issuer: cert.issuer, serialHex: cert.serialHex, notBefore: cert.notBefore.toISOString(), notAfter: cert.notAfter.toISOString(), fingerprintSha256: await fingerprint(cert) };
}

/** Builds and checks the chain from `signer` up to a certificate the reader trusts. */
export async function evaluateChain(signer: Certificate, pool: readonly Certificate[], trusted: readonly Certificate[], at: Date, purpose: 'signature' | 'timestamp' = 'signature'): Promise<{ status: TrustStatus; chain: Certificate[]; notes: string[] }> {
  const notes: string[] = [];
  const chain: Certificate[] = [signer];
  const everything = [...trusted, ...pool];
  const isTrusted = (c: Certificate): boolean => trusted.some((t) => sameBytes(t.der, c.der));
  let current = signer;
  if (signer.keyUsage && !signer.keyUsage.has('digitalSignature') && !signer.keyUsage.has('nonRepudiation')) {
    return { status: 'wrong-key-usage', chain, notes: [purpose === 'timestamp' ? "The timestamp authority's certificate is not meant for signing." : "The signer's certificate is not meant for signing."] };
  }
  if (purpose === 'timestamp' && !(signer.extendedKeyUsage ?? []).includes('1.3.6.1.5.5.7.3.8')) {
    return { status: 'wrong-key-usage', chain, notes: ["The timestamp authority's certificate is not meant for timestamping."] };
  }
  for (let depth = 0; depth < 12; depth++) {
    if (at < current.notBefore) return { status: 'not-yet-valid', chain, notes: [`The certificate of ${current.commonName} was not yet valid when the signature was checked.`] };
    if (at > current.notAfter) return { status: 'expired', chain, notes: [`The certificate of ${current.commonName} had expired.`] };
    if (isTrusted(current)) return { status: 'trusted', chain, notes };
    if (current.selfIssued) {
      const selfOk = await certificateSignedBy(current, current);
      if (!selfOk) return { status: 'bad-chain', chain, notes: [`The certificate of ${current.commonName} is not correctly signed.`] };
      return { status: chain.length === 1 ? 'self-signed' : 'untrusted-root', chain, notes: [chain.length === 1 ? 'The signer certified itself: nothing vouches for who the signer is.' : `The chain ends at ${current.commonName}, which is not a certificate you trust.`] };
    }
    let next: Certificate | null = null;
    for (const cand of everything) {
      if (!sameBytes(cand.subjectDer, current.issuerDer) || sameBytes(cand.der, current.der)) continue;
      if (current.authorityKeyId && cand.subjectKeyId && !sameBytes(current.authorityKeyId, cand.subjectKeyId)) continue;
      if (await certificateSignedBy(current, cand)) {
        next = cand;
        break;
      }
    }
    if (!next) return { status: 'incomplete-chain', chain, notes: [`The issuer of ${current.commonName} (${current.issuer}) is not available, so the chain cannot be completed.`] };
    if (next.isCa === false || (next.keyUsage && !next.keyUsage.has('keyCertSign'))) return { status: 'bad-chain', chain: [...chain, next], notes: [`${next.commonName} is not allowed to issue certificates.`] };
    if (next.pathLength !== null && chain.length - 1 > next.pathLength) return { status: 'bad-chain', chain: [...chain, next], notes: [`${next.commonName} does not allow a chain this long.`] };
    chain.push(next);
    current = next;
  }
  return { status: 'bad-chain', chain, notes: ['The certificate chain is too long.'] };
}

/** True when the bytes between the signed ranges are exactly the signature's hex string. */
function gapMatches(gap: Uint8Array, contents: Uint8Array): boolean {
  const s = new TextDecoder('latin1').decode(gap).trim();
  if (!s.startsWith('<') || !s.endsWith('>')) return false;
  const hex = s.slice(1, -1).replace(/\s+/g, '').toLowerCase();
  if (hex.length !== contents.length * 2) return false;
  let at = 0;
  for (const b of contents) {
    if (hex.slice(at, at + 2) !== b.toString(16).padStart(2, '0')) return false;
    at += 2;
  }
  return true;
}

export async function verifySignatures(bytes: Uint8Array, options: VerifyOptions = {}): Promise<SignatureReport[]> {
  const found = await findSignatures(bytes);
  const trusted: Certificate[] = [];
  for (const der of options.trusted ?? []) {
    try {
      trusted.push(parseCertificate(der));
    } catch {
      /* an unreadable trusted certificate is ignored */
    }
  }
  const now = options.now ?? new Date();
  const reports: SignatureReport[] = [];
  const store = await readValidationStore(bytes);
  for (const sig of found) reports.push(await verifyOne(bytes, sig, trusted, now, store));
  return reports;
}

async function verifyOne(bytes: Uint8Array, sig: FoundSignature, trusted: Certificate[], now: Date, store: ValidationStore): Promise<SignatureReport> {
  const base: SignatureReport = {
    fieldName: sig.fieldName,
    page: sig.page,
    verdict: 'invalid',
    summary: '',
    notes: [],
    subFilter: sig.subFilter,
    signer: null,
    claimedTime: sig.signedTime,
    reason: sig.reason,
    location: sig.location,
    integrity: false,
    coversWholeFile: false,
    trust: 'unchecked',
    chain: [],
    timestamp: null,
    docMdp: null,
    certificationLevel: sig.certificationLevel,
    revocation: 'not-checked',
  };
  if (!sig.signed) return { ...base, verdict: 'unsigned', summary: 'Not signed yet.' };
  const fail = (verdict: Verdict, summary: string): SignatureReport => ({ ...base, verdict, summary, notes: [summary] });
  if (sig.subFilter && !['adbe.pkcs7.detached', 'ETSI.CAdES.detached'].includes(sig.subFilter)) return fail('unsupported', `This kind of signature (${sig.subFilter}) is not supported, so it cannot be checked.`);
  if (!sig.byteRange || !sig.contents) return fail('invalid', 'The signature is incomplete: it does not say which part of the file it covers.');
  const [a, b, c, d] = sig.byteRange as [number, number, number, number];
  if (a !== 0 || a + b > c || c + d > bytes.length || b === 0) return fail('invalid', 'The signature claims to cover parts of the file that do not make sense.');
  if (!sig.gap || !gapMatches(sig.gap, sig.contents)) return fail('invalid', 'The signed ranges do not surround the signature exactly: the file may have been tampered with.');
  const signedBytes = new Uint8Array(b + d);
  signedBytes.set(bytes.subarray(a, a + b), 0);
  signedBytes.set(bytes.subarray(c, c + d), b);
  const coversWholeFile = c + d === bytes.length;
  const cms = await checkCms(sig.contents, signedBytes);
  const notes: string[] = [];
  const signer = cms.signer ?? null;
  const out: SignatureReport = { ...base, signer: signer ? await summarize(signer) : null, coversWholeFile, integrity: cms.valid };
  if (!cms.valid) return { ...out, verdict: 'invalid', summary: `The signature is not valid: ${cms.problem ?? 'it does not match the document'}.`, notes: [cms.problem ?? 'The signature does not match.'] };
  if (cms.signingTime) out.claimedTime = cms.signingTime.toISOString();
  let tsr: TimestampCheck | undefined = cms.timestamp;
  let stampTrusted = false;
  if (tsr) {
    let authority: TrustStatus = 'unchecked';
    let authorityName: string | undefined;
    if (tsr.valid && tsr.signer && tsr.time) {
      const tsaChain = await evaluateChain(tsr.signer, tsr.certificates, trusted, tsr.time, 'timestamp');
      authority = tsaChain.status;
      authorityName = tsr.signer.commonName;
      stampTrusted = authority === 'trusted';
      if (!stampTrusted) notes.push(`The timestamp is correct for this signature, but its authority (${tsr.signer.commonName}) is not trusted${tsaChain.notes[0] ? `: ${tsaChain.notes[0]}` : ''} Its time was not relied on.`);
    }
    out.timestamp = { valid: tsr.valid, time: tsr.time?.toISOString() ?? '', authority, ...(authorityName ? { authorityName } : {}), ...(tsr.problem ? { problem: tsr.problem } : {}) };
    if (!tsr.valid) notes.push(`The signature's timestamp is not valid: ${tsr.problem ?? 'unknown problem'}.`);
  }
  // Only a timestamp from an authority the reader trusts says when the signature existed.
  const at = stampTrusted && tsr?.time ? tsr.time : now;
  const chain = await evaluateChain(signer as Certificate, cms.certificates, trusted, at);
  out.trust = chain.status;
  out.chain = chain.chain.map((x) => x.commonName);
  notes.push(...chain.notes);
  if (!stampTrusted && signer && now > signer.notAfter && chain.status !== 'expired') notes.push("The signer's certificate has expired since.");
  const stampTime = stampTrusted && tsr?.time ? tsr.time : null;
  const claimed = cms.signingTime ?? (sig.signedTime ? parseSigDate(sig.signedTime) : null);
  const storeAtSigning = coversWholeFile ? store : await readValidationStore(bytes.subarray(0, c + d));
  const archived = archivedRevocation(cms.revocationArchive);
  const validation = await assessValidation({
    chain: chain.chain,
    chainTrusted: chain.status === 'trusted',
    store,
    storeAtSigning,
    key: await vriKey(sig.contents),
    inSignature: archived,
    extraCertificates: [...cms.certificates, ...(tsr?.certificates ?? [])],
    referenceTime: stampTime ?? claimed,
    timeBasis: stampTime ? 'trusted-timestamp' : 'signer-claim',
    now,
  });
  out.validation = validation;
  out.revocation = validation.revocation;
  if (validation.revocation === 'not-checked') notes.push('Whether the certificate was revoked is not checked: the file carries no revocation data and Paperwright works offline.');
  else if (validation.revocation === 'good') notes.push('Embedded revocation data was checked and says no certificate of the chain was revoked (see the validation details; this is separate from trust).');
  else if (validation.revocation === 'revoked') notes.push('Embedded revocation data says a certificate of the chain was REVOKED.');
  else notes.push('The file carries revocation data, but it does not establish the status of every certificate of the chain.');
  notes.push(...validation.notes);
  if (!tsr) notes.push('The signing time comes from the signer\'s own computer: there is no trusted timestamp.');
  else if (!stampTrusted) notes.push('There is no trusted timestamp: the signing time shown is only what the signer\'s computer stated.');
  out.notes = notes;
  const identity = chain.status === 'trusted';
  let laterSignaturesOnly = false;
  let permittedLater = false;
  const level = sig.certificationLevel === 1 || sig.certificationLevel === 2 || sig.certificationLevel === 3 ? sig.certificationLevel : null;
  if (level !== null) out.docMdp = { level, status: 'respected', detail: 'No changes were made after the document was certified.' };
  if (!coversWholeFile) {
    const update = await analyzeUpdates(bytes, c + d);
    const kindWords = (): string => [update.kinds.includes('validation-data') ? 'validation data was added' : '', update.kinds.includes('signature') ? 'signatures were added' : '', update.kinds.includes('form-fill') ? 'form fields were filled in' : '', update.kinds.includes('annotation') ? 'comments or annotations were changed' : ''].filter(Boolean).join(', ');
    if (level !== null) {
      // The certifying signature says which later changes it allows: 1 none, 2 form filling and signing, 3 also annotations.
      const allowed = new Set<string>(level === 1 ? ['validation-data'] : level === 2 ? ['signature', 'form-fill', 'validation-data'] : ['signature', 'form-fill', 'annotation', 'validation-data']);
      const disallowed = update.kinds.filter((k) => !allowed.has(k));
      if (update.changedObjects < 0) out.docMdp = { level, status: 'not-evaluated', detail: 'The changes made after certification could not be analysed.' };
      else if (update.other.length > 0 || disallowed.length > 0) out.docMdp = { level, status: 'violated', detail: `The certification allows ${level === 1 ? 'no changes' : level === 2 ? 'form filling and signing' : 'form filling, signing and comments'}, but ${[kindWords(), update.other.length > 0 ? `other parts were changed (${update.other.slice(0, 3).join('; ')})` : ''].filter(Boolean).join(' and ')}.` };
      else out.docMdp = { level, status: 'respected', detail: `Changes after certification are within what it allows: ${kindWords() || 'none'}.` };
      permittedLater = out.docMdp.status === 'respected' && update.changedObjects > 0;
    }
    laterSignaturesOnly = update.onlySignatures && level !== 1;
    out.laterChanges = permittedLater ? 'permitted' : update.onlySignatures ? (update.kinds.length > 0 && update.kinds.every((k) => k === 'validation-data') ? 'validation-data' : 'signatures-only') : 'other';
    if (permittedLater) notes.push(`This certified document was changed after certification, within what its certification allows (${kindWords()}). What those changes say is not covered by the signature.`);
    else if (laterSignaturesOnly) notes.push(update.kinds.length === 1 && update.kinds[0] === 'validation-data' ? 'Validation data (certificates, OCSP responses or CRLs) was added after signing. It does not change what was signed, and it is not itself a proof of validity.' : 'Signatures were added after this one. They do not change what was signed.');
    else if (update.onlySignatures) notes.push('This document was certified so that no changes are allowed, but signatures were added after it.');
    else notes.push(`Changed after signing: ${[kindWords(), ...update.other.slice(0, 4)].filter(Boolean).join('; ')}${update.other.length > 4 ? '; and more' : ''}.`);
    if (out.docMdp?.status === 'violated') notes.push(`Certification (DocMDP): ${out.docMdp.detail}`);
    else if (out.docMdp?.status === 'not-evaluated') notes.push(`Certification (DocMDP): ${out.docMdp.detail}`);
  }
  const since = permittedLater ? 'The document was changed after certification only in ways the certification allows.' : 'The document has not been changed since.';
  if (!coversWholeFile && !laterSignaturesOnly && !permittedLater) {
    out.verdict = 'modified';
    out.summary = `The signature matches what was signed, but the document was changed after it was signed${out.docMdp?.status === 'violated' ? ', in a way its certification does not allow' : ''}.`;
  } else if (identity) {
    out.verdict = 'valid';
    out.summary = `Signed by ${signer?.commonName}, whose certificate chains to one you trust. ${since} ${out.revocation === 'good' ? 'Embedded revocation data says it was not revoked.' : out.revocation === 'revoked' ? 'Embedded revocation data says a certificate was REVOKED.' : out.revocation === 'inconclusive' ? 'The embedded revocation data does not settle whether it was revoked.' : 'Revocation was not checked.'}`;
  } else {
    out.verdict = 'valid-untrusted';
    out.summary = `${since} It was signed by ${signer?.commonName}, but the signer's identity is not trusted${chain.status === 'expired' ? ' (the certificate expired)' : ''}.`;
  }
  return out;
}

/** PDF dates (D:YYYYMMDDHHmmSS...), as written in /M. */
function parseSigDate(text: string): Date | null {
  const m = /^D:(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?(?:([+\-Z])(\d{2})?'?(\d{2})?'?)?/.exec(text.trim());
  if (!m) return null;
  const base = Date.UTC(Number(m[1]), Number(m[2] ?? '1') - 1, Number(m[3] ?? '1'), Number(m[4] ?? '0'), Number(m[5] ?? '0'), Number(m[6] ?? '0'));
  const off = m[7] === '+' || m[7] === '-' ? (m[7] === '+' ? -1 : 1) * (Number(m[8] ?? '0') * 60 + Number(m[9] ?? '0')) * 60000 : 0;
  const d = new Date(base + off);
  return Number.isNaN(d.getTime()) ? null : d;
}

void PDFName;
