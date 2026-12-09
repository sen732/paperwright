/** Making the CMS signature a PDF carries: signed attributes, the signature value, and the certificates. */

import { TAG, concatBytes, ctx, integer, nul, octets, oid, oidOf, parseAsn1, seq, set, tlv, utcTime } from './der';
import { CMS_OIDS } from './cms';
import { OIDS, type Certificate, type HashName } from './x509';
import { sha } from '../security/primitives';
import { PaperwrightError } from '../../shared/errors';

const subtle = (): SubtleCrypto => globalThis.crypto.subtle;
const buf = (b: Uint8Array): ArrayBuffer => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;

const DIGEST_OID: Record<HashName, string> = { 'SHA-1': OIDS.sha1, 'SHA-256': OIDS.sha256, 'SHA-384': OIDS.sha384, 'SHA-512': OIDS.sha512 };
const RSA_OID: Record<HashName, string> = { 'SHA-1': OIDS.sha1WithRsa, 'SHA-256': OIDS.sha256WithRsa, 'SHA-384': OIDS.sha384WithRsa, 'SHA-512': OIDS.sha512WithRsa };
const ECDSA_OID: Record<HashName, string> = { 'SHA-1': OIDS.ecdsaSha1, 'SHA-256': OIDS.ecdsaSha256, 'SHA-384': OIDS.ecdsaSha384, 'SHA-512': OIDS.ecdsaSha512 };
const CURVE: Record<string, { name: 'P-256' | 'P-384' | 'P-521'; size: number; hash: HashName }> = {
  [OIDS.p256]: { name: 'P-256', size: 32, hash: 'SHA-256' },
  [OIDS.p384]: { name: 'P-384', size: 48, hash: 'SHA-384' },
  [OIDS.p521]: { name: 'P-521', size: 66, hash: 'SHA-512' },
};

export interface SigningKey {
  hash: HashName;
  /** AlgorithmIdentifier of the signature, DER. */
  signatureAlgorithm: Uint8Array;
  sign(data: Uint8Array): Promise<Uint8Array>;
}

const derInteger = (raw: Uint8Array): Uint8Array => {
  let i = 0;
  while (i < raw.length - 1 && raw[i] === 0) i++;
  return integer(raw.subarray(i));
};

/** Prepares the private key (PKCS#8) of `cert` for signing. Only SHA-2 hashes are offered for new signatures. */
export async function importSigningKey(pkcs8: Uint8Array, cert: Certificate, hash: HashName = 'SHA-256'): Promise<SigningKey> {
  if (hash === 'SHA-1') throw new PaperwrightError('edit-invalid-selection', 'SHA-1 is too weak to sign with. Choose SHA-256 or stronger.');
  try {
    if (cert.keyAlgorithm === OIDS.rsaEncryption) {
      const key = await subtle().importKey('pkcs8', buf(pkcs8), { name: 'RSASSA-PKCS1-v1_5', hash }, false, ['sign']);
      return { hash, signatureAlgorithm: seq(oid(RSA_OID[hash]), nul()), sign: async (data) => new Uint8Array(await subtle().sign('RSASSA-PKCS1-v1_5', key, buf(data))) };
    }
    if (cert.keyAlgorithm === OIDS.ecPublicKey && cert.curve && CURVE[cert.curve]) {
      const c = CURVE[cert.curve] as { name: 'P-256' | 'P-384' | 'P-521'; size: number; hash: HashName };
      const h: HashName = hash === 'SHA-256' ? c.hash : hash; // the hash follows the curve unless a stronger one is asked for
      const key = await subtle().importKey('pkcs8', buf(pkcs8), { name: 'ECDSA', namedCurve: c.name }, false, ['sign']);
      return {
        hash: h,
        signatureAlgorithm: seq(oid(ECDSA_OID[h])),
        sign: async (data) => {
          const raw = new Uint8Array(await subtle().sign({ name: 'ECDSA', hash: h }, key, buf(data)));
          return seq(derInteger(raw.subarray(0, c.size)), derInteger(raw.subarray(c.size)));
        },
      };
    }
  } catch (e) {
    throw new PaperwrightError('edit-invalid-selection', `The private key could not be used for signing (${(e as Error).message}).`, { cause: e });
  }
  throw new PaperwrightError('edit-invalid-selection', 'This kind of key cannot be used for signing yet (RSA and the P-256, P-384 and P-521 curves are supported).');
}

const attr = (type: string, value: Uint8Array): Uint8Array => seq(oid(type), set(value));
/** DER requires the members of a SET to be sorted by their encoding. */
const sortedSet = (items: Uint8Array[]): Uint8Array => {
  const sorted = [...items].sort((a, b) => {
    for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return (a[i] as number) - (b[i] as number);
    return a.length - b.length;
  });
  return set(...sorted);
};

export interface CmsOptions {
  /** The signature covers `digest` (the hash of the signed ranges, made with `key.hash`). */
  digest: Uint8Array;
  key: SigningKey;
  /** The signer's certificate first, then its issuers. */
  certificates: Certificate[];
  signingTime: Date;
  /** Adds the signing-certificate-v2 attribute CAdES (PAdES) asks for. */
  cades?: boolean;
}

/** A detached CMS SignedData holding one signature. */
export async function buildCms(o: CmsOptions): Promise<Uint8Array> {
  const signer = o.certificates[0] as Certificate;
  const digestAlg = seq(oid(DIGEST_OID[o.key.hash]), nul());
  const attrs: Uint8Array[] = [attr(CMS_OIDS.contentType, oid(CMS_OIDS.data)), attr(CMS_OIDS.signingTime, utcTime(o.signingTime)), attr(CMS_OIDS.messageDigest, octets(o.digest))];
  if (o.cades) {
    const certHash = await sha(o.key.hash === 'SHA-256' ? 'SHA-256' : o.key.hash, signer.der);
    const algPart = o.key.hash === 'SHA-256' ? new Uint8Array(0) : digestAlg; // SHA-256 is the default and is left out
    attrs.push(attr(CMS_OIDS.signingCertificateV2, seq(seq(seq(algPart, octets(certHash))))));
  }
  const signedAttrs = sortedSet(attrs); // tag 0x31: what is signed
  const signature = await o.key.sign(signedAttrs);
  const signedAttrsField = Uint8Array.from(signedAttrs);
  signedAttrsField[0] = 0xa0; // written as [0] IMPLICIT
  const signerInfo = seq(
    integer(1),
    seq(ctxIssuer(signer), integer(hexBytes(signer.serialHex))),
    digestAlg,
    signedAttrsField,
    o.key.signatureAlgorithm,
    octets(signature),
  );
  const signedData = seq(integer(1), set(digestAlg), seq(oid(CMS_OIDS.data)), ctx(0, concatBytes(...o.certificates.map((c) => c.der))), set(signerInfo));
  return seq(oid(CMS_OIDS.signedData), ctx(0, signedData));
}

const ctxIssuer = (cert: Certificate): Uint8Array => cert.issuerDer;
const hexBytes = (hex: string): Uint8Array => Uint8Array.from({ length: Math.ceil(hex.length / 2) }, (_, i) => parseInt(hex.padStart(Math.ceil(hex.length / 2) * 2, '0').slice(i * 2, i * 2 + 2), 16));

void tlv;
void TAG;
void oidOf;
void parseAsn1;
