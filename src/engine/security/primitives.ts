/**
 * The cryptographic building blocks of the PDF standard security handler. MD5 and RC4 are implemented here (the platform's
 * crypto has neither); AES and SHA-2 use the platform's Web Crypto. Nothing here talks to the network or stores keys.
 */

const subtle = (): SubtleCrypto => {
  const s = globalThis.crypto?.subtle;
  if (!s) throw new Error('This platform has no cryptography support.');
  return s;
};

export const randomBytes = (n: number): Uint8Array => globalThis.crypto.getRandomValues(new Uint8Array(n));
export const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of parts) (out.set(p, o), (o += p.length));
  return out;
};
export const equalBytes = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= (a[i] as number) ^ (b[i] as number);
  return d === 0;
};

// ------------------------------- MD5 --------------------------------------
const K = new Uint32Array(64).map((_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296));
const S = [7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21];
export function md5(data: Uint8Array): Uint8Array {
  const len = data.length;
  const padded = new Uint8Array(((len + 8) >> 6 << 6) + 64);
  padded.set(data);
  padded[len] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, (len << 3) >>> 0, true);
  view.setUint32(padded.length - 4, Math.floor(len / 536870912), true);
  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  const M = new Uint32Array(16);
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) M[i] = view.getUint32(off + i * 4, true);
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F: number, g: number;
      if (i < 16) ((F = (B & C) | (~B & D)), (g = i));
      else if (i < 32) ((F = (D & B) | (~D & C)), (g = (5 * i + 1) % 16));
      else if (i < 48) ((F = B ^ C ^ D), (g = (3 * i + 5) % 16));
      else ((F = C ^ (B | ~D)), (g = (7 * i) % 16));
      F = (F + A + (K[i] as number) + (M[g] as number)) >>> 0;
      A = D;
      D = C;
      C = B;
      B = (B + ((F << (S[i] as number)) | (F >>> (32 - (S[i] as number))))) >>> 0;
    }
    a0 = (a0 + A) >>> 0;
    b0 = (b0 + B) >>> 0;
    c0 = (c0 + C) >>> 0;
    d0 = (d0 + D) >>> 0;
  }
  const out = new Uint8Array(16);
  const ov = new DataView(out.buffer);
  [a0, b0, c0, d0].forEach((v, i) => ov.setUint32(i * 4, v, true));
  return out;
}

// ------------------------------- RC4 --------------------------------------
export function rc4(key: Uint8Array, data: Uint8Array): Uint8Array {
  const s = new Uint8Array(256);
  for (let i = 0; i < 256; i++) s[i] = i;
  for (let i = 0, j = 0; i < 256; i++) {
    j = (j + (s[i] as number) + (key[i % key.length] as number)) & 255;
    [s[i], s[j]] = [s[j] as number, s[i] as number];
  }
  const out = new Uint8Array(data.length);
  for (let n = 0, i = 0, j = 0; n < data.length; n++) {
    i = (i + 1) & 255;
    j = (j + (s[i] as number)) & 255;
    [s[i], s[j]] = [s[j] as number, s[i] as number];
    out[n] = (data[n] as number) ^ (s[((s[i] as number) + (s[j] as number)) & 255] as number);
  }
  return out;
}

// ------------------------------- SHA-2 / AES ------------------------------
export type ShaName = 'SHA-1' | 'SHA-256' | 'SHA-384' | 'SHA-512';
export const sha = async (name: ShaName, data: Uint8Array): Promise<Uint8Array> => new Uint8Array(await subtle().digest(name, data as BufferSource));

const aesKey = (key: Uint8Array, usage: 'encrypt' | 'decrypt'): Promise<CryptoKey> => subtle().importKey('raw', key as BufferSource, 'AES-CBC', false, [usage]);

/** AES-CBC with PKCS#7 padding, as used for strings and streams: a random 16-byte IV is put in front. */
export async function aesEncrypt(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const iv = randomBytes(16);
  const enc = new Uint8Array(await subtle().encrypt({ name: 'AES-CBC', iv: iv as BufferSource }, await aesKey(key, 'encrypt'), data as BufferSource));
  return concat(iv, enc);
}
export async function aesDecrypt(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  if (data.length < 32 || data.length % 16 !== 0) {
    if (data.length === 0) return data;
    if (data.length < 32) throw new Error('encrypted data is too short');
    data = data.subarray(0, data.length - (data.length % 16));
  }
  return new Uint8Array(await subtle().decrypt({ name: 'AES-CBC', iv: data.subarray(0, 16) as BufferSource }, await aesKey(key, 'decrypt'), data.subarray(16) as BufferSource));
}
/** AES-CBC without padding (the data is a whole number of 16-byte blocks) and with a given IV. */
export async function aesCbcRaw(key: Uint8Array, iv: Uint8Array, data: Uint8Array, decrypt: boolean): Promise<Uint8Array> {
  if (data.length % 16 !== 0) throw new Error('data is not a whole number of blocks');
  if (!decrypt) {
    const out = new Uint8Array(await subtle().encrypt({ name: 'AES-CBC', iv: iv as BufferSource }, await aesKey(key, 'encrypt'), data as BufferSource));
    return out.subarray(0, data.length);
  }
  // Add a block that decrypts to valid padding so Web Crypto accepts the data, then drop it again.
  const lastCipher = data.length >= 16 ? data.subarray(data.length - 16) : iv;
  const pad = new Uint8Array(await subtle().encrypt({ name: 'AES-CBC', iv: lastCipher as BufferSource }, await aesKey(key, 'encrypt'), new Uint8Array(0)));
  const out = new Uint8Array(await subtle().decrypt({ name: 'AES-CBC', iv: iv as BufferSource }, await aesKey(key, 'decrypt'), concat(data, pad.subarray(0, 16)) as BufferSource));
  return out.subarray(0, data.length);
}
