/** X.509 certificates: reading them, naming them, and checking one certificate's signature with another's key. */

import { TAG, bitStringBytes, concatBytes, integerHex, isContext, isUniversal, oidOf, parseAsn1, textOf, timeOf, type Asn1 } from './der';
import { sha } from '../security/primitives';

export const OIDS = {
  rsaEncryption: '1.2.840.113549.1.1.1',
  sha1WithRsa: '1.2.840.113549.1.1.5',
  sha256WithRsa: '1.2.840.113549.1.1.11',
  sha384WithRsa: '1.2.840.113549.1.1.12',
  sha512WithRsa: '1.2.840.113549.1.1.13',
  rsaPss: '1.2.840.113549.1.1.10',
  mgf1: '1.2.840.113549.1.1.8',
  ecPublicKey: '1.2.840.10045.2.1',
  ecdsaSha1: '1.2.840.10045.4.1',
  ecdsaSha256: '1.2.840.10045.4.3.2',
  ecdsaSha384: '1.2.840.10045.4.3.3',
  ecdsaSha512: '1.2.840.10045.4.3.4',
  p256: '1.2.840.10045.3.1.7',
  p384: '1.3.132.0.34',
  p521: '1.3.132.0.35',
  sha1: '1.3.14.3.2.26',
  sha256: '2.16.840.1.101.3.4.2.1',
  sha384: '2.16.840.1.101.3.4.2.2',
  sha512: '2.16.840.1.101.3.4.2.3',
  basicConstraints: '2.5.29.19',
  keyUsage: '2.5.29.15',
  extKeyUsage: '2.5.29.37',
  subjectKeyId: '2.5.29.14',
  authorityKeyId: '2.5.29.35',
} as const;

export type HashName = 'SHA-1' | 'SHA-256' | 'SHA-384' | 'SHA-512';
export const HASH_BY_OID: Record<string, HashName> = {
  [OIDS.sha1]: 'SHA-1',
  [OIDS.sha256]: 'SHA-256',
  [OIDS.sha384]: 'SHA-384',
  [OIDS.sha512]: 'SHA-512',
};

const NAME_OIDS: Record<string, string> = {
  '2.5.4.3': 'CN',
  '2.5.4.4': 'SN',
  '2.5.4.5': 'serialNumber',
  '2.5.4.6': 'C',
  '2.5.4.7': 'L',
  '2.5.4.8': 'ST',
  '2.5.4.10': 'O',
  '2.5.4.11': 'OU',
  '2.5.4.12': 'T',
  '2.5.4.42': 'GN',
  '1.2.840.113549.1.9.1': 'E',
  '0.9.2342.19200300.100.1.25': 'DC',
};

export interface Certificate {
  /** The whole certificate in DER. */
  der: Uint8Array;
  tbs: Uint8Array;
  serialHex: string;
  issuerDer: Uint8Array;
  subjectDer: Uint8Array;
  issuer: string;
  subject: string;
  /** The common name, or the whole subject when there is none. */
  commonName: string;
  notBefore: Date;
  notAfter: Date;
  spki: Uint8Array;
  keyAlgorithm: string;
  curve: string | null;
  signatureAlgorithm: string;
  signatureParameters: Asn1 | null;
  signature: Uint8Array;
  isCa: boolean | null;
  pathLength: number | null;
  /** keyUsage bits by name; null when the extension is absent. */
  keyUsage: Set<string> | null;
  extendedKeyUsage: string[] | null;
  subjectKeyId: Uint8Array | null;
  authorityKeyId: Uint8Array | null;
  selfIssued: boolean;
}

const KEY_USAGE_NAMES = ['digitalSignature', 'nonRepudiation', 'keyEncipherment', 'dataEncipherment', 'keyAgreement', 'keyCertSign', 'cRLSign', 'encipherOnly', 'decipherOnly'];

export function nameToString(name: Asn1): string {
  const parts: string[] = [];
  for (const rdn of name.children) {
    for (const atv of rdn.children) {
      const type = oidOf(atv.children[0] as Asn1);
      parts.push(`${NAME_OIDS[type] ?? type}=${textOf(atv.children[1] as Asn1)}`);
    }
  }
  return parts.join(', ');
}
function nameValue(name: Asn1, oid: string): string | null {
  for (const rdn of name.children) for (const atv of rdn.children) if (oidOf(atv.children[0] as Asn1) === oid) return textOf(atv.children[1] as Asn1);
  return null;
}

const same = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

export function parseCertificate(der: Uint8Array): Certificate {
  const root = parseAsn1(der);
  if (!isUniversal(root, TAG.SEQUENCE) || root.children.length < 3) throw new Error('certificate: not a certificate');
  const tbsNode = root.children[0] as Asn1;
  const sigAlg = root.children[1] as Asn1;
  const sigBits = root.children[2] as Asn1;
  let i = 0;
  const tbs = tbsNode.children;
  if (isContext(tbs[0] as Asn1, 0)) i++; // version
  const serial = tbs[i++] as Asn1;
  i++; // the signature algorithm inside the TBS part
  const issuer = tbs[i++] as Asn1;
  const validity = tbs[i++] as Asn1;
  const subject = tbs[i++] as Asn1;
  const spki = tbs[i++] as Asn1;
  const keyAlgNode = (spki.children[0] as Asn1).children;
  const keyAlgorithm = oidOf(keyAlgNode[0] as Asn1);
  const curve = keyAlgorithm === OIDS.ecPublicKey && keyAlgNode[1] && isUniversal(keyAlgNode[1], TAG.OID) ? oidOf(keyAlgNode[1]) : null;
  const cert: Certificate = {
    der,
    tbs: tbsNode.raw,
    serialHex: integerHex(serial),
    issuerDer: issuer.raw,
    subjectDer: subject.raw,
    issuer: nameToString(issuer),
    subject: nameToString(subject),
    commonName: nameValue(subject, '2.5.4.3') ?? nameToString(subject),
    notBefore: timeOf(validity.children[0] as Asn1),
    notAfter: timeOf(validity.children[1] as Asn1),
    spki: spki.raw,
    keyAlgorithm,
    curve,
    signatureAlgorithm: oidOf((sigAlg.children[0] as Asn1)),
    signatureParameters: sigAlg.children[1] ?? null,
    signature: bitStringBytes(sigBits),
    isCa: null,
    pathLength: null,
    keyUsage: null,
    extendedKeyUsage: null,
    subjectKeyId: null,
    authorityKeyId: null,
    selfIssued: same(issuer.raw, subject.raw),
  };
  const extensions = tbs.slice(i).find((n) => isContext(n, 3));
  for (const ext of extensions?.children[0]?.children ?? []) {
    const id = oidOf(ext.children[0] as Asn1);
    const valueNode = ext.children[ext.children.length - 1] as Asn1;
    let inner: Asn1;
    try {
      inner = parseAsn1(valueNode.value);
    } catch {
      continue;
    }
    if (id === OIDS.basicConstraints) {
      cert.isCa = false;
      for (const c of inner.children) {
        if (c.tag === 1 && c.cls === 0) cert.isCa = c.value[0] !== 0;
        else if (c.tag === TAG.INTEGER && c.cls === 0) cert.pathLength = c.value.reduce((a, b) => a * 256 + b, 0);
      }
    } else if (id === OIDS.keyUsage) {
      const bits = bitStringBytes(inner);
      const set = new Set<string>();
      KEY_USAGE_NAMES.forEach((n, bit) => {
        if (((bits[bit >> 3] ?? 0) & (0x80 >> (bit & 7))) !== 0) set.add(n);
      });
      cert.keyUsage = set;
    } else if (id === OIDS.extKeyUsage) cert.extendedKeyUsage = inner.children.map(oidOf);
    else if (id === OIDS.subjectKeyId) cert.subjectKeyId = inner.value;
    else if (id === OIDS.authorityKeyId) {
      const k = inner.children.find((c) => isContext(c, 0));
      if (k) cert.authorityKeyId = k.value;
    }
  }
  return cert;
}

export async function fingerprint(cert: Certificate): Promise<string> {
  return Array.from(await sha('SHA-256', cert.der), (b) => b.toString(16).padStart(2, '0')).join(':');
}

// ---------------------------- signature checking -----------------------------

export interface SignatureAlgorithm {
  kind: 'rsa-pkcs1' | 'rsa-pss' | 'ecdsa';
  hash: HashName;
  saltLength?: number;
}

/** The scheme named by a signature (or combined signature-and-hash) algorithm identifier. */
export function signatureScheme(oid: string, parameters: Asn1 | null, digestOid?: string): SignatureAlgorithm {
  const hashFromDigest = digestOid ? HASH_BY_OID[digestOid] : undefined;
  switch (oid) {
    case OIDS.sha1WithRsa:
      return { kind: 'rsa-pkcs1', hash: 'SHA-1' };
    case OIDS.sha256WithRsa:
      return { kind: 'rsa-pkcs1', hash: 'SHA-256' };
    case OIDS.sha384WithRsa:
      return { kind: 'rsa-pkcs1', hash: 'SHA-384' };
    case OIDS.sha512WithRsa:
      return { kind: 'rsa-pkcs1', hash: 'SHA-512' };
    case OIDS.rsaEncryption:
      if (!hashFromDigest) throw new Error('signature: the hash is not known');
      return { kind: 'rsa-pkcs1', hash: hashFromDigest };
    case OIDS.ecdsaSha1:
      return { kind: 'ecdsa', hash: 'SHA-1' };
    case OIDS.ecdsaSha256:
      return { kind: 'ecdsa', hash: 'SHA-256' };
    case OIDS.ecdsaSha384:
      return { kind: 'ecdsa', hash: 'SHA-384' };
    case OIDS.ecdsaSha512:
      return { kind: 'ecdsa', hash: 'SHA-512' };
    case OIDS.rsaPss: {
      let hash: HashName = 'SHA-1';
      let salt = 20;
      for (const p of parameters?.children ?? []) {
        if (isContext(p, 0)) hash = HASH_BY_OID[oidOf((p.children[0] as Asn1).children[0] as Asn1)] ?? hash;
        else if (isContext(p, 2)) salt = (p.children[0] as Asn1).value.reduce((a, b) => a * 256 + b, 0);
      }
      return { kind: 'rsa-pss', hash, saltLength: salt };
    }
    default:
      throw new Error(`signature: the algorithm ${oid} is not supported`);
  }
}

const CURVES: Record<string, { name: 'P-256' | 'P-384' | 'P-521'; size: number }> = {
  [OIDS.p256]: { name: 'P-256', size: 32 },
  [OIDS.p384]: { name: 'P-384', size: 48 },
  [OIDS.p521]: { name: 'P-521', size: 66 },
};

/** ECDSA signatures are a DER pair of integers in certificates and CMS; WebCrypto wants r and s side by side. */
function ecdsaRaw(der: Uint8Array, size: number): Uint8Array {
  const pair = parseAsn1(der);
  const out = new Uint8Array(size * 2);
  pair.children.slice(0, 2).forEach((n, k) => {
    let v = n.value;
    while (v.length > size && v[0] === 0) v = v.subarray(1);
    if (v.length > size) throw new Error('signature: ECDSA value too long');
    out.set(v, k * size + (size - v.length));
  });
  return out;
}

const view = (b: Uint8Array): ArrayBuffer => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;

/** Checks `signature` over `data` with the public key in `spki`. */
export async function verifyWithKey(spki: Uint8Array, keyAlgorithm: string, curve: string | null, scheme: SignatureAlgorithm, data: Uint8Array, signature: Uint8Array): Promise<boolean> {
  const subtle = globalThis.crypto.subtle;
  if (scheme.kind === 'ecdsa') {
    const c = curve ? CURVES[curve] : undefined;
    if (keyAlgorithm !== OIDS.ecPublicKey || !c) throw new Error('signature: the key is not a supported elliptic curve key');
    const key = await subtle.importKey('spki', view(spki), { name: 'ECDSA', namedCurve: c.name }, false, ['verify']);
    return subtle.verify({ name: 'ECDSA', hash: scheme.hash }, key, view(ecdsaRaw(signature, c.size)), view(data));
  }
  if (keyAlgorithm !== OIDS.rsaEncryption && keyAlgorithm !== OIDS.rsaPss) throw new Error('signature: the key is not a supported RSA key');
  if (scheme.kind === 'rsa-pss') {
    const key = await subtle.importKey('spki', view(spki), { name: 'RSA-PSS', hash: scheme.hash }, false, ['verify']);
    return subtle.verify({ name: 'RSA-PSS', saltLength: scheme.saltLength ?? 20 }, key, view(signature), view(data));
  }
  const key = await subtle.importKey('spki', view(spki), { name: 'RSASSA-PKCS1-v1_5', hash: scheme.hash }, false, ['verify']);
  return subtle.verify('RSASSA-PKCS1-v1_5', key, view(signature), view(data));
}

/** Whether `issuer`'s key made the signature on `cert`. */
export async function certificateSignedBy(cert: Certificate, issuer: Certificate): Promise<boolean> {
  try {
    return await verifyWithKey(issuer.spki, issuer.keyAlgorithm, issuer.curve, signatureScheme(cert.signatureAlgorithm, cert.signatureParameters), cert.tbs, cert.signature);
  } catch {
    return false;
  }
}

export const concat = concatBytes;
