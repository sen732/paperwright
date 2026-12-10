/** CMS (PKCS #7) signed data as PDF signatures use it: reading it, and checking the signature and a signature timestamp. */

import { TAG, concatBytes, integerHex, isContext, isUniversal, oidOf, parseAsn1, timeOf, type Asn1 } from './der';
import { HASH_BY_OID, parseCertificate, signatureScheme, verifyWithKey, type Certificate, type HashName } from './x509';
import { sha } from '../security/primitives';

export const CMS_OIDS = {
  signedData: '1.2.840.113549.1.7.2',
  data: '1.2.840.113549.1.7.1',
  contentType: '1.2.840.113549.1.9.3',
  messageDigest: '1.2.840.113549.1.9.4',
  signingTime: '1.2.840.113549.1.9.5',
  timestampToken: '1.2.840.113549.1.9.16.2.14',
  tstInfo: '1.2.840.113549.1.9.16.1.4',
  signingCertificateV2: '1.2.840.113549.1.9.16.2.47',
  revocationArchival: '1.2.840.113583.1.1.8',
} as const;

export interface SignerIdentifier {
  issuerDer?: Uint8Array;
  serialHex?: string;
  subjectKeyId?: Uint8Array;
}
export interface ParsedSigner {
  sid: SignerIdentifier;
  digestOid: string;
  signedAttrs: Asn1 | null;
  signatureAlgorithmOid: string;
  signatureParameters: Asn1 | null;
  signature: Uint8Array;
  unsignedAttrs: Asn1 | null;
}
export interface ParsedCms {
  certificates: Certificate[];
  signers: ParsedSigner[];
  contentType: string;
  /** The content when it is inside the signature (not the case for detached PDF signatures). */
  content: Uint8Array | null;
  /** The length of the signature itself within the bytes it was read from (the rest is padding). */
  length: number;
}

export function parseCms(bytes: Uint8Array): ParsedCms {
  const root = parseAsn1(bytes);
  const [type, wrapped] = root.children;
  if (!type || oidOf(type) !== CMS_OIDS.signedData || !wrapped || !isContext(wrapped, 0)) throw new Error('signature: not CMS signed data');
  const sd = (wrapped.children[0] as Asn1).children;
  let i = 1; // version
  i++; // digest algorithms
  const encap = sd[i++] as Asn1;
  const certificates: Certificate[] = [];
  let signerSet: Asn1 | undefined;
  for (; i < sd.length; i++) {
    const n = sd[i] as Asn1;
    if (isContext(n, 0)) {
      for (const c of n.children) {
        try {
          certificates.push(parseCertificate(c.raw));
        } catch {
          /* an attribute certificate or something unreadable: not needed */
        }
      }
    } else if (isUniversal(n, TAG.SET)) signerSet = n;
  }
  if (!signerSet) throw new Error('signature: no signer');
  const signers: ParsedSigner[] = signerSet.children.map((si) => {
    const c = si.children;
    let k = 1;
    const sidNode = c[k++] as Asn1;
    const sid: SignerIdentifier = {};
    if (isContext(sidNode, 0)) sid.subjectKeyId = sidNode.value;
    else {
      sid.issuerDer = (sidNode.children[0] as Asn1).raw;
      sid.serialHex = integerHex(sidNode.children[1] as Asn1);
    }
    const digestOid = oidOf((c[k++] as Asn1).children[0] as Asn1);
    let signedAttrs: Asn1 | null = null;
    if (isContext(c[k] as Asn1, 0)) signedAttrs = c[k++] as Asn1;
    const sigAlg = c[k++] as Asn1;
    const signature = (c[k++] as Asn1).value;
    const unsignedAttrs = c[k] && isContext(c[k] as Asn1, 1) ? (c[k] as Asn1) : null;
    return { sid, digestOid, signedAttrs, signatureAlgorithmOid: oidOf(sigAlg.children[0] as Asn1), signatureParameters: sigAlg.children[1] ?? null, signature, unsignedAttrs };
  });
  const contentNode = encap.children[1];
  const content = contentNode && isContext(contentNode, 0) ? ((contentNode.children[0] as Asn1).children.length > 0 ? concatBytes(...(contentNode.children[0] as Asn1).children.map((x) => x.value)) : (contentNode.children[0] as Asn1).value) : null;
  return { certificates, signers, contentType: oidOf(encap.children[0] as Asn1), content, length: root.raw.length };
}

function attribute(attrs: Asn1 | null, oid: string): Asn1[] | null {
  for (const a of attrs?.children ?? []) if (oidOf(a.children[0] as Asn1) === oid) return (a.children[1] as Asn1).children;
  return null;
}

/** The certificate that made the signature, found by the identifier inside the signer information. */
export function findSignerCertificate(certs: readonly Certificate[], sid: SignerIdentifier): Certificate | null {
  for (const c of certs) {
    if (sid.subjectKeyId && c.subjectKeyId && sid.subjectKeyId.length === c.subjectKeyId.length && sid.subjectKeyId.every((b, i) => b === (c.subjectKeyId as Uint8Array)[i])) return c;
    if (sid.issuerDer && sid.serialHex === c.serialHex && sid.issuerDer.length === c.issuerDer.length && sid.issuerDer.every((b, i) => b === c.issuerDer[i])) return c;
  }
  return null;
}

export interface CmsCheck {
  /** The signature value is correct for the signed attributes (or content) and the content digest matches. */
  valid: boolean;
  problem?: string;
  signer?: Certificate;
  certificates: Certificate[];
  digest: HashName;
  signingTime?: Date;
  timestamp?: TimestampCheck;
  /** A /SigningCertificateV2 attribute was present (it is not checked against the certificate). */
  hasSigningCertificateAttribute: boolean;
  hasRevocationArchive: boolean;
  /** The Adobe revocation-information attribute (OCSP responses and CRLs the signer embedded), as read. */
  revocationArchive: Asn1 | null;
}
export interface TimestampCheck {
  valid: boolean;
  problem?: string;
  time?: Date;
  signer?: Certificate;
  certificates: Certificate[];
}

const equal = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/** Checks the signature over `content` (the bytes that were signed), whether or not it is the first signer. */
export async function checkCms(der: Uint8Array, content: Uint8Array | null): Promise<CmsCheck> {
  let cms: ParsedCms;
  try {
    cms = parseCms(der);
  } catch (e) {
    return { valid: false, problem: (e as Error).message, certificates: [], digest: 'SHA-256', hasSigningCertificateAttribute: false, hasRevocationArchive: false, revocationArchive: null };
  }
  const signer = cms.signers[0];
  const base = { certificates: cms.certificates, hasSigningCertificateAttribute: false, hasRevocationArchive: false, revocationArchive: null as Asn1 | null };
  if (!signer) return { ...base, valid: false, problem: 'the signature has no signer', digest: 'SHA-256' };
  const digest = HASH_BY_OID[signer.digestOid];
  if (!digest) return { ...base, valid: false, problem: `the digest algorithm ${signer.digestOid} is not supported`, digest: 'SHA-256' };
  const cert = findSignerCertificate(cms.certificates, signer.sid);
  const attrsOf = signer.signedAttrs;
  const result: CmsCheck = { ...base, valid: false, digest, hasSigningCertificateAttribute: attribute(attrsOf, CMS_OIDS.signingCertificateV2) !== null, hasRevocationArchive: attribute(attrsOf, CMS_OIDS.revocationArchival) !== null, revocationArchive: attribute(attrsOf, CMS_OIDS.revocationArchival)?.[0] ?? null };
  if (!cert) return { ...result, problem: "the signer's certificate is not in the signature" };
  result.signer = cert;
  const signed = content ?? cms.content;
  if (!signed) return { ...result, problem: 'there is nothing to check the signature against' };
  let toVerify: Uint8Array;
  if (signer.signedAttrs) {
    const md = attribute(signer.signedAttrs, CMS_OIDS.messageDigest)?.[0];
    if (!md) return { ...result, problem: 'the signed attributes carry no message digest' };
    if (!equal(md.value, await sha(digest, signed))) return { ...result, problem: 'the signed content does not match the digest in the signature' };
    const ct = attribute(signer.signedAttrs, CMS_OIDS.contentType)?.[0];
    if (ct && oidOf(ct) !== cms.contentType) return { ...result, problem: 'the content type attribute does not match' };
    const time = attribute(signer.signedAttrs, CMS_OIDS.signingTime)?.[0];
    if (time) {
      try {
        result.signingTime = timeOf(time);
      } catch {
        /* an unreadable claimed time is simply not shown */
      }
    }
    // The attributes are signed as a SET, although they are written with a context tag.
    toVerify = Uint8Array.from(signer.signedAttrs.raw);
    toVerify[0] = 0x31;
  } else toVerify = signed;
  try {
    const scheme = signatureScheme(signer.signatureAlgorithmOid, signer.signatureParameters, signer.digestOid);
    const ok = await verifyWithKey(cert.spki, cert.keyAlgorithm, cert.curve, scheme, toVerify, signer.signature);
    if (!ok) return { ...result, problem: 'the signature does not match: the document or the signature was changed' };
  } catch (e) {
    return { ...result, problem: (e as Error).message };
  }
  result.valid = true;
  const token = attribute(signer.unsignedAttrs, CMS_OIDS.timestampToken)?.[0];
  if (token) result.timestamp = await checkTimestamp(token.raw, signer.signature, digest);
  return result;
}

async function checkTimestamp(token: Uint8Array, signatureValue: Uint8Array, _signerDigest: HashName): Promise<TimestampCheck> {
  void _signerDigest;
  try {
    const cms = parseCms(token);
    const content = cms.content;
    if (!content || cms.contentType !== CMS_OIDS.tstInfo) return { valid: false, problem: 'the timestamp is not a timestamp token', certificates: cms.certificates };
    const info = parseAsn1(content).children;
    const imprint = (info[2] as Asn1).children;
    const hash = HASH_BY_OID[oidOf((imprint[0] as Asn1).children[0] as Asn1)];
    if (!hash) return { valid: false, problem: 'the timestamp uses an unsupported hash', certificates: cms.certificates };
    if (!equal((imprint[1] as Asn1).value, await sha(hash, signatureValue))) return { valid: false, problem: 'the timestamp does not belong to this signature', certificates: cms.certificates };
    const time = timeOf(info[4] as Asn1);
    const check = await checkCms(token, null);
    if (!check.valid) return { valid: false, problem: `the timestamp's own signature is not valid (${check.problem})`, certificates: cms.certificates, time };
    return { valid: true, time, certificates: cms.certificates, ...(check.signer ? { signer: check.signer } : {}) };
  } catch (e) {
    return { valid: false, problem: `the timestamp could not be read (${(e as Error).message})`, certificates: [] };
  }
}
