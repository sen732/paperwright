/**
 * OCSP responses and CRLs: reading them and checking them against a certificate and its issuer. "Checking" here means
 * exactly: the data is about this certificate (OCSP certificate id / CRL issuer name), it was signed by the certificate's
 * issuer or a responder the issuer authorised, and it says good / revoked. Whether the issuer itself is trusted, whether
 * the data is fresh enough for a purpose, and whether it was embedded in the document are separate questions answered elsewhere.
 */

import { TAG, bitStringBytes, integerHex, isContext, isUniversal, oidOf, parseAsn1, timeOf, type Asn1 } from './der';
import { HASH_BY_OID, OIDS, certificateSignedBy, parseCertificate, signatureScheme, verifyWithKey, type Certificate, type HashName } from './x509';

const OID_OCSP_BASIC = '1.3.6.1.5.5.7.48.1.1';
const OID_OCSP_SIGNING = '1.3.6.1.5.5.7.3.9';
const OID_CRL_DELTA = '2.5.29.27';
const OID_CRL_IDP = '2.5.29.28';

const eq = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);
const digest = async (h: HashName, data: Uint8Array): Promise<Uint8Array> => new Uint8Array(await globalThis.crypto.subtle.digest(h, data as BufferSource));

export interface OcspSingle {
  hash: HashName | null;
  nameHash: Uint8Array;
  keyHash: Uint8Array;
  serialHex: string;
  status: 'good' | 'revoked' | 'unknown';
  revokedAt?: Date;
  thisUpdate: Date;
  nextUpdate?: Date;
}
export interface Ocsp {
  der: Uint8Array;
  /** 'successful' or the error status the responder gave. */
  responseStatus: string;
  producedAt?: Date;
  responderName?: Uint8Array;
  responderKeyHash?: Uint8Array;
  responses: OcspSingle[];
  certificates: Certificate[];
  tbs?: Uint8Array;
  signatureAlgorithm?: string;
  signatureParameters?: Asn1 | null;
  signature?: Uint8Array;
}

const STATUS = ['successful', 'malformedRequest', 'internalError', 'tryLater', 'unused', 'sigRequired', 'unauthorized'];

export function parseOcsp(der: Uint8Array): Ocsp {
  const root = parseAsn1(der);
  if (!isUniversal(root, TAG.SEQUENCE) || root.children.length < 1) throw new Error('OCSP: not a response');
  const first = root.children[0] as Asn1;
  if (!isUniversal(first, 10) || first.value.length !== 1) throw new Error('OCSP: not a response');
  const status = STATUS[first.value[0] ?? 255] ?? 'unknown';
  const out: Ocsp = { der, responseStatus: status, responses: [], certificates: [] };
  const bytes = root.children[1];
  if (status !== 'successful' || !bytes || !isContext(bytes, 0)) return out;
  const rb = (bytes.children[0] as Asn1).children;
  if (oidOf(rb[0] as Asn1) !== OID_OCSP_BASIC) throw new Error('OCSP: not a basic response');
  const basic = parseAsn1((rb[1] as Asn1).value);
  const [tbs, alg, sig, certs] = basic.children as [Asn1, Asn1, Asn1, Asn1 | undefined];
  out.tbs = tbs.raw;
  out.signatureAlgorithm = oidOf(alg.children[0] as Asn1);
  out.signatureParameters = alg.children[1] ?? null;
  out.signature = bitStringBytes(sig);
  if (certs && isContext(certs, 0)) {
    for (const c of (certs.children[0] as Asn1).children) {
      try {
        out.certificates.push(parseCertificate(c.raw));
      } catch {
        /* an unreadable certificate is simply not usable */
      }
    }
  }
  let i = 0;
  const t = tbs.children;
  if (isContext(t[0] as Asn1, 0)) i++;
  const rid = t[i++] as Asn1;
  if (isContext(rid, 1)) out.responderName = (rid.children[0] as Asn1).raw;
  else if (isContext(rid, 2)) out.responderKeyHash = (rid.children[0] as Asn1).value;
  else throw new Error('OCSP: unreadable responder');
  out.producedAt = timeOf(t[i++] as Asn1);
  for (const r of (t[i++] as Asn1).children) {
    const [id, st, tu, nx] = r.children as [Asn1, Asn1, Asn1, Asn1 | undefined];
    const [alg2, nh, kh, ser] = id.children as [Asn1, Asn1, Asn1, Asn1];
    const single: OcspSingle = {
      hash: HASH_BY_OID[oidOf(alg2.children[0] as Asn1)] ?? null,
      nameHash: nh.value,
      keyHash: kh.value,
      serialHex: integerHex(ser),
      status: isContext(st, 0) ? 'good' : isContext(st, 1) ? 'revoked' : 'unknown',
      thisUpdate: timeOf(tu),
    };
    if (single.status === 'revoked' && st.children[0]) single.revokedAt = timeOf(st.children[0]);
    if (nx && isContext(nx, 0)) single.nextUpdate = timeOf(nx.children[0] as Asn1);
    out.responses.push(single);
  }
  return out;
}

export interface Crl {
  der: Uint8Array;
  issuerDer: Uint8Array;
  thisUpdate: Date;
  nextUpdate?: Date;
  revoked: Map<string, Date>;
  /** A delta CRL lists only changes since a base list, and so cannot show that a certificate is not revoked. */
  delta: boolean;
  /** The list says it covers only some certificates (issuing distribution point), which this reader does not evaluate. */
  partitioned: boolean;
  tbs: Uint8Array;
  signatureAlgorithm: string;
  signatureParameters: Asn1 | null;
  signature: Uint8Array;
}

export function parseCrl(der: Uint8Array): Crl {
  const root = parseAsn1(der);
  if (!isUniversal(root, TAG.SEQUENCE) || root.children.length < 3) throw new Error('CRL: not a revocation list');
  const [tbs, alg, sig] = root.children as [Asn1, Asn1, Asn1];
  const t = tbs.children;
  let i = 0;
  if (isUniversal(t[0] as Asn1, TAG.INTEGER)) i++;
  i++; // the algorithm inside the list
  const issuer = t[i++] as Asn1;
  const thisUpdate = timeOf(t[i++] as Asn1);
  let nextUpdate: Date | undefined;
  const maybeNext = t[i];
  if (maybeNext && (maybeNext.tag === TAG.UTC || maybeNext.tag === TAG.GENERALIZED) && maybeNext.cls === 0) {
    nextUpdate = timeOf(maybeNext);
    i++;
  }
  const revoked = new Map<string, Date>();
  const list = t[i];
  if (list && isUniversal(list, TAG.SEQUENCE)) {
    for (const e of list.children) revoked.set(integerHex(e.children[0] as Asn1), timeOf(e.children[1] as Asn1));
    i++;
  }
  let delta = false;
  let partitioned = false;
  const exts = t[i];
  if (exts && isContext(exts, 0)) {
    for (const ext of (exts.children[0] as Asn1).children) {
      const id = oidOf(ext.children[0] as Asn1);
      if (id === OID_CRL_DELTA) delta = true;
      if (id === OID_CRL_IDP) partitioned = true;
    }
  }
  return { der, issuerDer: issuer.raw, thisUpdate, ...(nextUpdate ? { nextUpdate } : {}), revoked, delta, partitioned, tbs: tbs.raw, signatureAlgorithm: oidOf(alg.children[0] as Asn1), signatureParameters: alg.children[1] ?? null, signature: bitStringBytes(sig) };
}

/** Reads DER, or PEM (one or more blocks of the given label words), into DER blobs. */
export function derBlobs(bytes: Uint8Array, labels: RegExp): Uint8Array[] {
  const text = new TextDecoder('latin1').decode(bytes);
  if (!text.includes('-----BEGIN')) return [bytes];
  const out: Uint8Array[] = [];
  for (const m of text.matchAll(/-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/g)) {
    if (!labels.test(m[1] as string)) continue;
    const bin = atob((m[2] as string).replace(/\s+/g, ''));
    out.push(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
  }
  return out;
}

export interface Finding {
  /** The certificate this is about. */
  subject: string;
  source: 'ocsp' | 'crl';
  /** The data names this certificate, and its signature was made by the issuer or an authorised responder. Says nothing about trust. */
  verified: boolean;
  status: 'good' | 'revoked' | 'unknown';
  revokedAt?: Date;
  thisUpdate?: Date;
  nextUpdate?: Date;
  producedAt?: Date;
  /** Who signed the data. */
  signedBy?: string;
  problem?: string;
}

async function responderFor(ocsp: Ocsp, issuer: Certificate, pool: readonly Certificate[]): Promise<{ cert: Certificate | null; problem?: string }> {
  const matches = async (c: Certificate): Promise<boolean> => (ocsp.responderName ? eq(c.subjectDer, ocsp.responderName) : ocsp.responderKeyHash ? eq(await digest('SHA-1', bitStringBytes(parseAsn1(c.spki).children[1] as Asn1)), ocsp.responderKeyHash) : false);
  if (await matches(issuer)) return { cert: issuer };
  for (const c of [...ocsp.certificates, ...pool]) {
    if (!(await matches(c))) continue;
    if (!(await certificateSignedBy(c, issuer))) continue;
    if (!(c.extendedKeyUsage ?? []).includes(OID_OCSP_SIGNING)) return { cert: null, problem: 'the responder certificate is not authorised to sign OCSP responses' };
    return { cert: c };
  }
  return { cert: null, problem: 'the response was not signed by the certificate\'s issuer or by a responder the issuer authorised' };
}

export async function checkOcsp(ocsp: Ocsp, cert: Certificate, issuer: Certificate, pool: readonly Certificate[]): Promise<Finding | null> {
  const nameHashed = new Map<HashName, Uint8Array>();
  let single: OcspSingle | undefined;
  for (const r of ocsp.responses) {
    if (!r.hash || r.serialHex !== cert.serialHex) continue;
    const key = bitStringBytes(parseAsn1(issuer.spki).children[1] as Asn1);
    const nh = nameHashed.get(r.hash) ?? (await digest(r.hash, issuer.subjectDer));
    nameHashed.set(r.hash, nh);
    if (eq(nh, r.nameHash) && eq(await digest(r.hash, key), r.keyHash)) {
      single = r;
      break;
    }
  }
  if (!single) return null; // about some other certificate
  const base: Finding = { subject: cert.commonName, source: 'ocsp', verified: false, status: single.status, thisUpdate: single.thisUpdate, ...(single.nextUpdate ? { nextUpdate: single.nextUpdate } : {}), ...(ocsp.producedAt ? { producedAt: ocsp.producedAt } : {}), ...(single.revokedAt ? { revokedAt: single.revokedAt } : {}) };
  if (ocsp.responseStatus !== 'successful' || !ocsp.tbs || !ocsp.signature || !ocsp.signatureAlgorithm) return { ...base, problem: `the responder did not answer successfully (${ocsp.responseStatus})` };
  const responder = await responderFor(ocsp, issuer, pool);
  if (!responder.cert) return { ...base, problem: responder.problem ?? 'no responder' };
  try {
    const ok = await verifyWithKey(responder.cert.spki, responder.cert.keyAlgorithm, responder.cert.curve, signatureScheme(ocsp.signatureAlgorithm, ocsp.signatureParameters ?? null), ocsp.tbs, ocsp.signature);
    if (!ok) return { ...base, problem: "the response's signature is not valid" };
  } catch (e) {
    return { ...base, problem: (e as Error).message };
  }
  return { ...base, verified: true, signedBy: responder.cert.commonName };
}

export async function checkCrl(crl: Crl, cert: Certificate, issuer: Certificate): Promise<Finding | null> {
  if (!eq(crl.issuerDer, cert.issuerDer)) return null;
  const base: Finding = { subject: cert.commonName, source: 'crl', verified: false, status: crl.revoked.has(cert.serialHex) ? 'revoked' : 'good', thisUpdate: crl.thisUpdate, ...(crl.nextUpdate ? { nextUpdate: crl.nextUpdate } : {}), ...(crl.revoked.get(cert.serialHex) ? { revokedAt: crl.revoked.get(cert.serialHex) as Date } : {}) };
  if (!eq(crl.issuerDer, issuer.subjectDer)) return { ...base, problem: 'the list was not issued by this certificate\'s issuer' };
  if (issuer.keyUsage && !issuer.keyUsage.has('cRLSign')) return { ...base, problem: 'the issuer\'s certificate is not meant for signing revocation lists' };
  try {
    const ok = await verifyWithKey(issuer.spki, issuer.keyAlgorithm, issuer.curve, signatureScheme(crl.signatureAlgorithm, crl.signatureParameters), crl.tbs, crl.signature);
    if (!ok) return { ...base, problem: "the list's signature is not valid" };
  } catch (e) {
    return { ...base, problem: (e as Error).message };
  }
  const out: Finding = { ...base, verified: true, signedBy: issuer.commonName };
  // A list that does not name the certificate shows it is not revoked only when the list covers everything.
  if (base.status === 'good' && (crl.delta || crl.partitioned)) return { ...out, status: 'unknown', problem: crl.delta ? 'a delta list cannot show that a certificate is not revoked' : 'the list covers only some certificates, which is not evaluated' };
  return out;
}

void OIDS;
