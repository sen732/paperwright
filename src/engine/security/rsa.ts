/**
 * RSA key transport (PKCS #1 v1.5 encryption) with big integers. The web crypto API offers only OAEP for RSA encryption, but
 * the public-key security handler of PDF and the CMS enveloped data it uses carry keys wrapped with `rsaEncryption`.
 * Decryption runs offline on the reader's own machine, so there is no remote party that could probe it for padding errors;
 * all failures still look the same.
 */

import { TAG, bitStringBytes, isUniversal, parseAsn1, type Asn1 } from '../signature/der';

const big = (b: Uint8Array): bigint => {
  let v = 0n;
  for (const x of b) v = (v << 8n) | BigInt(x);
  return v;
};
const bytesOf = (v: bigint, length: number): Uint8Array => {
  const out = new Uint8Array(length);
  for (let i = length - 1; i >= 0; i--) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
};
function modPow(base: bigint, exponent: bigint, modulus: bigint): bigint {
  let result = 1n;
  let b = base % modulus;
  let e = exponent;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % modulus;
    b = (b * b) % modulus;
    e >>= 1n;
  }
  return result;
}
const intOf = (n: Asn1): bigint => big(n.value);

export interface RsaPublicKey {
  n: bigint;
  e: bigint;
  /** Modulus length in bytes. */
  size: number;
}
export interface RsaPrivateKey extends RsaPublicKey {
  d: bigint;
  p: bigint;
  q: bigint;
  dp: bigint;
  dq: bigint;
  qinv: bigint;
}

/** The RSA public key inside a SubjectPublicKeyInfo. */
export function rsaPublicKey(spki: Uint8Array): RsaPublicKey {
  const root = parseAsn1(spki);
  const bits = root.children[1];
  if (!bits) throw new Error('rsa: not a public key');
  const key = parseAsn1(bitStringBytes(bits));
  const [n, e] = key.children;
  if (!n || !e || !isUniversal(n, TAG.INTEGER)) throw new Error('rsa: not an RSA public key');
  const modulus = intOf(n);
  return { n: modulus, e: intOf(e), size: Math.ceil(modulus.toString(16).length / 2) };
}

/** The RSA private key inside a PKCS #8 structure. */
export function rsaPrivateKey(pkcs8: Uint8Array): RsaPrivateKey {
  const root = parseAsn1(pkcs8);
  const octet = root.children[2];
  if (!octet) throw new Error('rsa: not a private key');
  const key = parseAsn1(octet.value);
  const c = key.children.slice(1, 9).map(intOf);
  if (c.length < 8) throw new Error('rsa: not an RSA private key');
  const [n, e, d, p, q, dp, dq, qinv] = c as [bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint];
  return { n, e, d, p, q, dp, dq, qinv, size: Math.ceil(n.toString(16).length / 2) };
}

const nonZeroRandom = (length: number): Uint8Array => {
  const out = new Uint8Array(length);
  let filled = 0;
  while (filled < length) {
    const chunk = globalThis.crypto.getRandomValues(new Uint8Array(length * 2));
    for (const x of chunk) if (x !== 0 && filled < length) out[filled++] = x;
  }
  return out;
};

/** RSAES-PKCS1-v1_5 encryption of a short message (a content-encryption key). */
export function rsaEncrypt(key: RsaPublicKey, message: Uint8Array): Uint8Array {
  if (message.length > key.size - 11) throw new Error('rsa: message too long');
  const block = new Uint8Array(key.size);
  block[1] = 2;
  block.set(nonZeroRandom(key.size - message.length - 3), 2);
  block.set(message, key.size - message.length);
  return bytesOf(modPow(big(block), key.e, key.n), key.size);
}

/** RSAES-PKCS1-v1_5 decryption; null when the padding is not valid (the same answer whatever is wrong). */
export function rsaDecrypt(key: RsaPrivateKey, data: Uint8Array): Uint8Array | null {
  if (data.length !== key.size) return null;
  const c = big(data);
  if (c >= key.n) return null;
  // The Chinese remainder theorem: two half-size exponentiations instead of one full-size one.
  const m1 = modPow(c, key.dp, key.p);
  const m2 = modPow(c, key.dq, key.q);
  const h = (key.qinv * (((m1 - m2) % key.p) + key.p)) % key.p;
  const block = bytesOf(m2 + h * key.q, key.size);
  let ok = block[0] === 0 && block[1] === 2;
  let at = -1;
  for (let i = 2; i < block.length; i++) {
    if (block[i] === 0 && at < 0) at = i;
  }
  ok = ok && at >= 10;
  return ok ? block.slice(at + 1) : null;
}
