/**
 * The PDF standard security handler (ISO 32000-1 section 7.6, ISO 32000-2): computing and checking the keys, and encrypting or
 * decrypting strings and streams. Reads revisions 2 to 6 (RC4 40/128-bit, AES-128, AES-256); writes AES-256 (revision 6) and
 * AES-128 (revision 4).
 */

import { makeError, type PaperwrightError } from '../../shared/errors';
import { aesCbcRaw, aesDecrypt, aesEncrypt, concat, equalBytes, md5, randomBytes, rc4, sha, type ShaName } from './primitives';

export interface Permissions {
  print: boolean;
  modify: boolean;
  copy: boolean;
  annotate: boolean;
  fillForms: boolean;
  accessibility: boolean;
  assemble: boolean;
  printHighQuality: boolean;
}
export const ALL_PERMISSIONS: Permissions = { print: true, modify: true, copy: true, annotate: true, fillForms: true, accessibility: true, assemble: true, printHighQuality: true };

const BIT = { print: 3, modify: 4, copy: 5, annotate: 6, fillForms: 9, accessibility: 10, assemble: 11, printHighQuality: 12 } as const;
export function permissionBits(p: Permissions): number {
  let v = 0xfffff0c0;
  for (const [k, bit] of Object.entries(BIT)) if (p[k as keyof Permissions]) v |= 1 << (bit - 1);
  return v | 0;
}
export function permissionsOf(bits: number): Permissions {
  const out = {} as Permissions;
  for (const [k, bit] of Object.entries(BIT)) out[k as keyof Permissions] = (bits & (1 << (bit - 1))) !== 0;
  return out;
}

const PAD = Uint8Array.from([0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41, 0x64, 0x00, 0x4e, 0x56, 0xff, 0xfa, 0x01, 0x08, 0x2e, 0x2e, 0x00, 0xb6, 0xd0, 0x68, 0x3e, 0x80, 0x2f, 0x0c, 0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a]);
const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s.normalize('NFC'));
/** Passwords for revisions 5 and 6 are UTF-8, at most 127 bytes. */
const pw6 = (s: string): Uint8Array => utf8(s).subarray(0, 127);
/** Passwords for older revisions are Latin-1 bytes padded to 32. */
function pw4(s: string): Uint8Array {
  const raw = Uint8Array.from(Array.from(s, (c) => c.charCodeAt(0) & 255));
  return concat(raw, PAD).subarray(0, 32);
}
const le32 = (n: number): Uint8Array => Uint8Array.from([n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255]);

export type Method = 'None' | 'RC4' | 'AESV2' | 'AESV3';
export interface EncryptionInfo {
  v: number;
  r: number;
  keyBits: number;
  o: Uint8Array;
  u: Uint8Array;
  oe?: Uint8Array;
  ue?: Uint8Array;
  perms?: Uint8Array;
  p: number;
  encryptMetadata: boolean;
  /** Public-key security handler: the recipients' enveloped-data blobs (then /O, /U are empty and there is no password). */
  pub?: { recipients: Uint8Array[] };
  stmMethod: Method;
  strMethod: Method;
  id0: Uint8Array;
}

// ---------------------- revision 6 hash (algorithm 2.B) ----------------------
async function hash6(password: Uint8Array, salt: Uint8Array, udata: Uint8Array, r: number): Promise<Uint8Array> {
  let k = await sha('SHA-256', concat(password, salt, udata));
  if (r < 6) return k;
  for (let round = 1; ; round++) {
    const unit = concat(password, k, udata);
    const k1 = new Uint8Array(unit.length * 64);
    for (let i = 0; i < 64; i++) k1.set(unit, i * unit.length);
    const e = await aesCbcRaw(k.subarray(0, 16), k.subarray(16, 32), k1, false);
    let mod = 0;
    for (let i = 0; i < 16; i++) mod = (mod * 256 + (e[i] as number)) % 3;
    const name: ShaName = mod === 0 ? 'SHA-256' : mod === 1 ? 'SHA-384' : 'SHA-512';
    k = await sha(name, e);
    if (round >= 64 && (e[e.length - 1] as number) <= round - 32) break;
  }
  return k.subarray(0, 32);
}

// --------------------------- revisions 2 to 4 -------------------------------
function fileKey4(info: EncryptionInfo, userPad: Uint8Array): Uint8Array {
  const n = info.r === 2 ? 5 : info.keyBits / 8;
  let h = md5(concat(userPad, info.o.subarray(0, 32), le32(info.p), info.id0, info.r >= 4 && !info.encryptMetadata ? Uint8Array.from([255, 255, 255, 255]) : new Uint8Array(0)));
  if (info.r >= 3) for (let i = 0; i < 50; i++) h = md5(h.subarray(0, n));
  return h.subarray(0, n);
}
function userHash4(info: EncryptionInfo, key: Uint8Array): Uint8Array {
  if (info.r === 2) return rc4(key, PAD);
  let x = rc4(key, md5(concat(PAD, info.id0)));
  for (let i = 1; i <= 19; i++) x = rc4(Uint8Array.from(key, (b) => b ^ i), x);
  return x;
}
function ownerKey4(info: EncryptionInfo, ownerPassword: string): Uint8Array {
  let h = md5(pw4(ownerPassword));
  if (info.r >= 3) for (let i = 0; i < 50; i++) h = md5(h);
  return h.subarray(0, info.r === 2 ? 5 : info.keyBits / 8);
}

export interface Authorized {
  key: Uint8Array;
  /** Which password opened the document: the owner password gives full control whatever the permission bits say. */
  as: 'user' | 'owner';
}

/** Checks the password (user or owner) and returns the file key. */
export async function authorize(info: EncryptionInfo, password: string): Promise<Authorized | null> {
  if (info.r >= 5) {
    const pw = pw6(password);
    const vs = info.u.subarray(32, 40);
    const ks = info.u.subarray(40, 48);
    const u48 = info.u.subarray(0, 48);
    const ownerVs = info.o.subarray(32, 40);
    if (equalBytes((await hash6(pw, ownerVs, u48, info.r)).subarray(0, 32), info.o.subarray(0, 32)) && info.oe) {
      const ik = await hash6(pw, info.o.subarray(40, 48), u48, info.r);
      return { key: await aesCbcRaw(ik, new Uint8Array(16), info.oe.subarray(0, 32), true), as: 'owner' };
    }
    if (equalBytes((await hash6(pw, vs, new Uint8Array(0), info.r)).subarray(0, 32), info.u.subarray(0, 32)) && info.ue) {
      const ik = await hash6(pw, ks, new Uint8Array(0), info.r);
      return { key: await aesCbcRaw(ik, new Uint8Array(16), info.ue.subarray(0, 32), true), as: 'user' };
    }
    return null;
  }
  const check = (userPad: Uint8Array): Uint8Array | null => {
    const key = fileKey4(info, userPad);
    const u = userHash4(info, key);
    return equalBytes(u.subarray(0, info.r === 2 ? 32 : 16), info.u.subarray(0, info.r === 2 ? 32 : 16)) ? key : null;
  };
  const asUser = check(pw4(password));
  if (asUser) return { key: asUser, as: 'user' };
  // The owner password: it unlocks the user password that is stored (encrypted) in /O.
  const ok = ownerKey4(info, password);
  let userPad = info.o.subarray(0, 32);
  if (info.r === 2) userPad = rc4(ok, userPad);
  else for (let i = 19; i >= 0; i--) userPad = rc4(Uint8Array.from(ok, (b) => b ^ i), userPad);
  const asOwner = check(userPad);
  return asOwner ? { key: asOwner, as: 'owner' } : null;
}

// ----------------------------- per-object keys ------------------------------
function objectKey(info: EncryptionInfo, key: Uint8Array, method: Method, num: number, gen: number): Uint8Array {
  if (method === 'AESV3') return key;
  const extra = concat(Uint8Array.from([num & 255, (num >>> 8) & 255, (num >>> 16) & 255, gen & 255, (gen >>> 8) & 255]), method === 'AESV2' ? Uint8Array.from([0x73, 0x41, 0x6c, 0x54]) : new Uint8Array(0));
  return md5(concat(key, extra)).subarray(0, Math.min(key.length + 5, 16));
}
export async function decryptData(info: EncryptionInfo, key: Uint8Array, method: Method, num: number, gen: number, data: Uint8Array): Promise<Uint8Array> {
  if (method === 'None') return data;
  const k = objectKey(info, key, method, num, gen);
  if (method === 'RC4') return rc4(k, data);
  return aesDecrypt(k, data);
}
export async function encryptData(info: EncryptionInfo, key: Uint8Array, method: Method, num: number, gen: number, data: Uint8Array): Promise<Uint8Array> {
  if (method === 'None') return data;
  const k = objectKey(info, key, method, num, gen);
  if (method === 'RC4') return rc4(k, data);
  return aesEncrypt(k, data);
}

// -------------------------------- creating ----------------------------------
export interface NewEncryption {
  info: EncryptionInfo;
  key: Uint8Array;
}
export async function createEncryption(options: { userPassword: string; ownerPassword: string; permissions: Permissions; strength: 'aes256' | 'aes128'; id0: Uint8Array; encryptMetadata?: boolean }): Promise<NewEncryption> {
  const p = permissionBits(options.permissions);
  const encryptMetadata = options.encryptMetadata !== false;
  if (options.strength === 'aes256') {
    const key = randomBytes(32);
    const upw = pw6(options.userPassword);
    const opw = pw6(options.ownerPassword);
    const uvs = randomBytes(8), uks = randomBytes(8), ovs = randomBytes(8), oks = randomBytes(8);
    const u = concat(await hash6(upw, uvs, new Uint8Array(0), 6), uvs, uks);
    const ue = await aesCbcRaw(await hash6(upw, uks, new Uint8Array(0), 6), new Uint8Array(16), key, false);
    const o = concat(await hash6(opw, ovs, u, 6), ovs, oks);
    const oe = await aesCbcRaw(await hash6(opw, oks, u, 6), new Uint8Array(16), key, false);
    const permsPlain = concat(le32(p), Uint8Array.from([255, 255, 255, 255, encryptMetadata ? 0x54 : 0x46, 0x61, 0x64, 0x62]), randomBytes(4));
    const perms = await aesCbcRaw(key, new Uint8Array(16), permsPlain, false);
    return { key, info: { v: 5, r: 6, keyBits: 256, o, u, oe, ue, perms, p, encryptMetadata, stmMethod: 'AESV3', strMethod: 'AESV3', id0: options.id0 } };
  }
  const info: EncryptionInfo = { v: 4, r: 4, keyBits: 128, o: new Uint8Array(32), u: new Uint8Array(32), p, encryptMetadata, stmMethod: 'AESV2', strMethod: 'AESV2', id0: options.id0 };
  // Algorithm 3: /O from the owner password (the user password, encrypted).
  const ok = ownerKey4(info, options.ownerPassword);
  let o = rc4(ok, pw4(options.userPassword));
  for (let i = 1; i <= 19; i++) o = rc4(Uint8Array.from(ok, (b) => b ^ i), o);
  info.o = o;
  const key = fileKey4(info, pw4(options.userPassword));
  info.u = concat(userHash4(info, key), randomBytes(16));
  return { key, info };
}

export function badPassword(): PaperwrightError {
  return makeError('incorrect-password');
}
