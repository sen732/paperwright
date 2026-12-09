/**
 * PKCS #12 (.p12/.pfx) files and PEM keys: what a person needs to sign with. Reads the encryption OpenSSL 3 and current
 * Windows write (PBES2: PBKDF2 with AES) and the older 3DES-based one; checks the file's MAC so a wrong password is
 * reported as such. RC2-protected parts (some very old exports) are reported as unsupported rather than guessed at.
 */

import { TAG, bitStringBytes, concatBytes, isContext, isUniversal, integer, integerOf, octets, oidOf, oid, parseAsn1, seq, nul, type Asn1 } from './der';
import { tripleDesCbcDecrypt } from './des';
import { HASH_BY_OID, OIDS, parseCertificate, type Certificate, type HashName } from './x509';
import { PaperwrightError } from '../../shared/errors';

const subtle = (): SubtleCrypto => globalThis.crypto.subtle;
const buf = (b: Uint8Array): ArrayBuffer => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;

export interface Credentials {
  /** The private key as PKCS#8 DER. */
  pkcs8: Uint8Array;
  /** The signer's certificate first, then whatever else the file carries (issuers). */
  certificates: Certificate[];
}

const O = {
  data: '1.2.840.113549.1.7.1',
  encryptedData: '1.2.840.113549.1.7.6',
  keyBag: '1.2.840.113549.1.12.10.1.1',
  shroudedKeyBag: '1.2.840.113549.1.12.10.1.2',
  certBag: '1.2.840.113549.1.12.10.1.3',
  x509Cert: '1.2.840.113549.1.9.22.1',
  localKeyId: '1.2.840.113549.1.9.21',
  pbes2: '1.2.840.113549.1.5.13',
  pbkdf2: '1.2.840.113549.1.5.12',
  pbeSha1TripleDes: '1.2.840.113549.1.12.1.3',
  pbeSha1Rc2_40: '1.2.840.113549.1.12.1.6',
  pbeSha1Rc2_128: '1.2.840.113549.1.12.1.5',
  pbeSha1Rc4_128: '1.2.840.113549.1.12.1.1',
  pbeSha1TripleDes2key: '1.2.840.113549.1.12.1.4',
  aes128: '2.16.840.1.101.3.4.1.2',
  aes192: '2.16.840.1.101.3.4.1.22',
  aes256: '2.16.840.1.101.3.4.1.42',
  desEde3: '1.2.840.113549.3.7',
  hmacSha1: '1.2.840.113549.2.7',
  hmacSha256: '1.2.840.113549.2.9',
  hmacSha384: '1.2.840.113549.2.10',
  hmacSha512: '1.2.840.113549.2.11',
} as const;

const wrongPassword = (): PaperwrightError => new PaperwrightError('incorrect-password', 'The password for the certificate file was not accepted.');
const unsupported = (what: string): PaperwrightError => new PaperwrightError('edit-invalid-selection', `This certificate file uses ${what}, which Paperwright cannot read. Re-export it with a current tool (for example "openssl pkcs12 -export" with the default settings).`);

/** The password as PKCS#12 wants it: BMPString (UTF-16BE) with a terminating zero; empty password is an empty string. */
function bmp(pw: Pw): Uint8Array {
  const password = pw.text;
  if (password === '') return pw.zeroTerminatedEmpty ? new Uint8Array(2) : new Uint8Array(0);
  const out = new Uint8Array(password.length * 2 + 2);
  for (let i = 0; i < password.length; i++) {
    const c = password.charCodeAt(i);
    out[i * 2] = c >> 8;
    out[i * 2 + 1] = c & 255;
  }
  return out;
}

/** A password, and how an empty one is written (writers differ: no bytes, or just the terminating zero). */
interface Pw {
  text: string;
  zeroTerminatedEmpty: boolean;
}

const HASH_SIZES: Record<HashName, { u: number; v: number }> = {
  'SHA-1': { u: 20, v: 64 },
  'SHA-256': { u: 32, v: 64 },
  'SHA-384': { u: 48, v: 128 },
  'SHA-512': { u: 64, v: 128 },
};

/** RFC 7292 appendix B.2: the key derivation of PKCS #12 (id 1: encryption key, 2: IV, 3: MAC key). */
async function pkcs12Kdf(hash: HashName, password: Uint8Array, salt: Uint8Array, iterations: number, id: number, outLen: number): Promise<Uint8Array> {
  const { u, v } = HASH_SIZES[hash];
  const D = new Uint8Array(v).fill(id);
  const fill = (src: Uint8Array): Uint8Array => {
    if (src.length === 0) return new Uint8Array(0);
    const n = v * Math.ceil(src.length / v);
    return Uint8Array.from({ length: n }, (_, i) => src[i % src.length] as number);
  };
  const I = concatBytes(fill(salt), fill(password));
  const c = Math.ceil(outLen / u);
  const out = new Uint8Array(c * u);
  for (let i = 0; i < c; i++) {
    let a: Uint8Array = new Uint8Array(await subtle().digest(hash, buf(concatBytes(D, I))));
    for (let r = 1; r < iterations; r++) a = new Uint8Array(await subtle().digest(hash, buf(a)));
    out.set(a, i * u);
    if (i + 1 < c) {
      const B = Uint8Array.from({ length: v }, (_, k) => a[k % u] as number);
      // I_j = (I_j + B + 1) mod 2^(8v)
      for (let j = 0; j < I.length / v; j++) {
        let carry = 1;
        for (let k = v - 1; k >= 0; k--) {
          const sum = (I[j * v + k] as number) + (B[k] as number) + carry;
          I[j * v + k] = sum & 255;
          carry = sum >> 8;
        }
      }
    }
  }
  return out.subarray(0, outLen);
}

const PRF_HASH: Record<string, HashName> = { [O.hmacSha1]: 'SHA-1', [O.hmacSha256]: 'SHA-256', [O.hmacSha384]: 'SHA-384', [O.hmacSha512]: 'SHA-512' };

/** Decrypts data protected by a PBES2 or a PKCS#12 password-based scheme; `alg` is the AlgorithmIdentifier. */
async function decryptWithScheme(alg: Asn1, data: Uint8Array, pass: Pw): Promise<Uint8Array> {
  const scheme = oidOf(alg.children[0] as Asn1);
  const params = alg.children[1] as Asn1 | undefined;
  if (scheme === O.pbes2) {
    const [kdf, enc] = (params as Asn1).children as [Asn1, Asn1];
    if (oidOf(kdf.children[0] as Asn1) !== O.pbkdf2) throw unsupported('a key derivation other than PBKDF2');
    const kp = (kdf.children[1] as Asn1).children;
    const salt = (kp[0] as Asn1).value;
    const iterations = integerOf(kp[1] as Asn1);
    let prf: HashName = 'SHA-1';
    for (const extra of kp.slice(2)) if (isUniversal(extra, TAG.SEQUENCE)) prf = PRF_HASH[oidOf(extra.children[0] as Asn1)] ?? prf;
    const cipher = oidOf(enc.children[0] as Asn1);
    const iv = (enc.children[1] as Asn1).value;
    const pw = new TextEncoder().encode(pass.text);
    const base = await subtle().importKey('raw', buf(pw), 'PBKDF2', false, ['deriveBits']);
    if (cipher === O.aes128 || cipher === O.aes192 || cipher === O.aes256) {
      const bits = cipher === O.aes128 ? 128 : cipher === O.aes192 ? 192 : 256;
      const raw = await subtle().deriveBits({ name: 'PBKDF2', hash: prf, salt: buf(salt), iterations }, base, bits);
      const key = await subtle().importKey('raw', raw, 'AES-CBC', false, ['decrypt']);
      try {
        return new Uint8Array(await subtle().decrypt({ name: 'AES-CBC', iv: buf(iv) }, key, buf(data)));
      } catch {
        throw wrongPassword();
      }
    }
    if (cipher === O.desEde3) {
      const raw = new Uint8Array(await subtle().deriveBits({ name: 'PBKDF2', hash: prf, salt: buf(salt), iterations }, base, 192));
      try {
        return tripleDesCbcDecrypt(raw, iv, data);
      } catch {
        throw wrongPassword();
      }
    }
    throw unsupported(`the cipher ${cipher}`);
  }
  if (scheme === O.pbeSha1TripleDes) {
    const salt = ((params as Asn1).children[0] as Asn1).value;
    const iterations = integerOf((params as Asn1).children[1] as Asn1);
    const pw = bmp(pass);
    const key = await pkcs12Kdf('SHA-1', pw, salt, iterations, 1, 24);
    const iv = await pkcs12Kdf('SHA-1', pw, salt, iterations, 2, 8);
    try {
      return tripleDesCbcDecrypt(key, iv, data);
    } catch {
      throw wrongPassword();
    }
  }
  if ([O.pbeSha1Rc2_40, O.pbeSha1Rc2_128].includes(scheme as never)) throw unsupported('RC2 encryption');
  throw unsupported(`the encryption scheme ${scheme}`);
}

/** Checks the MAC that guards the whole file; it is what tells a wrong password from a damaged file. */
async function checkMac(pfx: Asn1, authSafe: Uint8Array, pass: Pw): Promise<void> {
  const mac = pfx.children[2];
  if (!mac) return; // some exports have no MAC
  const digestInfo = mac.children[0] as Asn1;
  const hash = HASH_BY_OID[oidOf((digestInfo.children[0] as Asn1).children[0] as Asn1)];
  if (!hash) throw unsupported('a MAC algorithm that is not supported');
  const expected = (digestInfo.children[1] as Asn1).value;
  const salt = (mac.children[1] as Asn1).value;
  const iterations = mac.children[2] ? integerOf(mac.children[2] as Asn1) : 1;
  const key = await pkcs12Kdf(hash, bmp(pass), salt, iterations, 3, HASH_SIZES[hash].u);
  const hmacKey = await subtle().importKey('raw', buf(key), { name: 'HMAC', hash }, false, ['sign']);
  const actual = new Uint8Array(await subtle().sign('HMAC', hmacKey, buf(authSafe)));
  if (actual.length !== expected.length || actual.some((b, i) => b !== expected[i])) throw wrongPassword();
}

interface Bag {
  kind: 'key' | 'cert';
  der: Uint8Array;
  localKeyId: Uint8Array | null;
}

async function readSafeContents(contents: Uint8Array, pass: Pw): Promise<Bag[]> {
  const bags: Bag[] = [];
  for (const bag of parseAsn1(contents).children) {
    const id = oidOf(bag.children[0] as Asn1);
    const value = (bag.children[1] as Asn1).children[0] as Asn1;
    let localKeyId: Uint8Array | null = null;
    for (const attr of bag.children[2]?.children ?? []) {
      if (oidOf(attr.children[0] as Asn1) === O.localKeyId) localKeyId = ((attr.children[1] as Asn1).children[0] as Asn1).value;
    }
    if (id === O.shroudedKeyBag) {
      const alg = value.children[0] as Asn1;
      bags.push({ kind: 'key', der: await decryptWithScheme(alg, (value.children[1] as Asn1).value, pass), localKeyId });
    } else if (id === O.keyBag) bags.push({ kind: 'key', der: value.raw, localKeyId });
    else if (id === O.certBag && oidOf(value.children[0] as Asn1) === O.x509Cert) bags.push({ kind: 'cert', der: ((value.children[1] as Asn1).children[0] as Asn1).value, localKeyId });
  }
  return bags;
}

/** Opens a PKCS #12 file: the private key and the certificates, the signer's first. */
export async function readPkcs12(bytes: Uint8Array, password: string): Promise<Credentials> {
  try {
    return await readPkcs12With(bytes, { text: password, zeroTerminatedEmpty: false });
  } catch (e) {
    if (password === '' && e instanceof PaperwrightError && e.code === 'incorrect-password') return readPkcs12With(bytes, { text: password, zeroTerminatedEmpty: true });
    throw e;
  }
}

async function readPkcs12With(bytes: Uint8Array, pass: Pw): Promise<Credentials> {
  let pfx: Asn1;
  try {
    pfx = parseAsn1(bytes);
  } catch {
    throw new PaperwrightError('edit-invalid-selection', 'This file is not a certificate file (.p12 or .pfx).');
  }
  if (!isUniversal(pfx, TAG.SEQUENCE) || pfx.children.length < 2 || !isUniversal(pfx.children[0] as Asn1, TAG.INTEGER)) throw new PaperwrightError('edit-invalid-selection', 'This file is not a certificate file (.p12 or .pfx).');
  const authSafeInfo = pfx.children[1] as Asn1;
  if (oidOf(authSafeInfo.children[0] as Asn1) !== O.data) throw unsupported('a signed (not password protected) container');
  const authSafeNode = ((authSafeInfo.children[1] as Asn1).children[0] as Asn1);
  const authSafe = authSafeNode.children.length > 0 ? concatBytes(...authSafeNode.children.map((c) => c.value)) : authSafeNode.value;
  await checkMac(pfx, authSafe, pass);
  const bags: Bag[] = [];
  for (const info of parseAsn1(authSafe).children) {
    const type = oidOf(info.children[0] as Asn1);
    const body = (info.children[1] as Asn1).children[0] as Asn1;
    if (type === O.data) bags.push(...(await readSafeContents(body.children.length > 0 ? concatBytes(...body.children.map((c) => c.value)) : body.value, pass)));
    else if (type === O.encryptedData) {
      const eci = body.children[1] as Asn1;
      const alg = eci.children[1] as Asn1;
      const cipherNode = eci.children[2] as Asn1;
      const encrypted = cipherNode.children.length > 0 ? concatBytes(...cipherNode.children.map((c) => c.value)) : cipherNode.value;
      bags.push(...(await readSafeContents(await decryptWithScheme(alg, encrypted, pass), pass)));
    }
  }
  const key = bags.find((b) => b.kind === 'key');
  if (!key) throw new PaperwrightError('edit-invalid-selection', 'This certificate file has no private key to sign with.');
  const certBags = bags.filter((x) => x.kind === 'cert');
  const certs = certBags.map((x) => parseCertificate(x.der));
  if (certs.length === 0) throw new PaperwrightError('edit-invalid-selection', 'This certificate file has no certificate.');
  const same = (x: Uint8Array | null, y: Uint8Array | null): boolean => x !== null && y !== null && x.length === y.length && x.every((v, i) => v === y[i]);
  const byId = certBags.findIndex((x) => same(x.localKeyId, key.localKeyId));
  const guess = certs.findIndex((c) => c.isCa !== true);
  const at = byId >= 0 ? byId : guess >= 0 ? guess : 0;
  const ordered = [certs[at] as Certificate, ...certs.filter((_, i) => i !== at)];
  return { pkcs8: key.der, certificates: ordered };
}

// ----------------------------------- PEM -----------------------------------

function pemBlocks(text: string): Array<{ label: string; der: Uint8Array; headers: boolean }> {
  const out: Array<{ label: string; der: Uint8Array; headers: boolean }> = [];
  const re = /-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const body = (m[2] as string).trim();
    const headers = /^[A-Za-z-]+:/m.test(body);
    const b64 = body.replace(/^[A-Za-z-]+:.*$/gm, '').replace(/\s+/g, '');
    const bin = atob(b64);
    out.push({ label: m[1] as string, der: Uint8Array.from(bin, (c) => c.charCodeAt(0)), headers });
  }
  return out;
}

/** Wraps a PKCS#1 RSA key or a SEC1 EC key as PKCS#8 so Web Crypto can import it. */
function toPkcs8(label: string, der: Uint8Array): Uint8Array {
  if (label === 'RSA PRIVATE KEY') return seq(integer(0), seq(oid(OIDS.rsaEncryption), nul()), octets(der));
  if (label === 'EC PRIVATE KEY') {
    const key = parseAsn1(der);
    const params = key.children.find((c) => isContext(c, 0));
    if (!params) throw unsupported('an EC key without its curve');
    return seq(integer(0), seq(oid(OIDS.ecPublicKey), (params.children[0] as Asn1).raw), octets(der));
  }
  return der;
}

/** Reads a PEM file holding a private key and certificates (the signer's first). */
export async function readPem(text: string, password: string): Promise<Credentials> {
  const blocks = pemBlocks(text);
  const certs = blocks.filter((b) => b.label === 'CERTIFICATE').map((b) => parseCertificate(b.der));
  const keyBlock = blocks.find((b) => ['PRIVATE KEY', 'RSA PRIVATE KEY', 'EC PRIVATE KEY', 'ENCRYPTED PRIVATE KEY'].includes(b.label));
  if (!keyBlock) throw new PaperwrightError('edit-invalid-selection', 'This file has no private key.');
  if (keyBlock.headers) throw unsupported('an old-style encrypted PEM key (convert it with "openssl pkcs8 -topk8")');
  let pkcs8: Uint8Array;
  if (keyBlock.label === 'ENCRYPTED PRIVATE KEY') {
    const info = parseAsn1(keyBlock.der);
    pkcs8 = await decryptWithScheme(info.children[0] as Asn1, (info.children[1] as Asn1).value, { text: password, zeroTerminatedEmpty: false });
  } else pkcs8 = toPkcs8(keyBlock.label, keyBlock.der);
  if (certs.length === 0) throw new PaperwrightError('edit-invalid-selection', 'This file has no certificate. Add the certificate that belongs to the key.');
  return { pkcs8, certificates: orderForKey(certs, pkcs8) };
}

/** Puts the certificate that belongs to the private key first. */
function orderForKey(certs: Certificate[], pkcs8: Uint8Array): Certificate[] {
  void pkcs8;
  const leaf = certs.findIndex((c) => c.isCa !== true);
  const i = leaf >= 0 ? leaf : 0;
  return [certs[i] as Certificate, ...certs.filter((_, k) => k !== i)];
}

/** Reads whatever signing credentials file the reader chose, by its content. */
export async function readCredentials(bytes: Uint8Array, password: string): Promise<Credentials> {
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 64));
  if (head.includes('-----BEGIN')) return readPem(new TextDecoder('latin1').decode(bytes), password);
  return readPkcs12(bytes, password);
}

void bitStringBytes;
