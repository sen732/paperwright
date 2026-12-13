/**
 * Password protection of whole documents: `encryptDocument` marks a pdf-lib document to be written encrypted, and
 * `decryptBytes` removes the encryption from a file given the password. Neither keeps passwords or keys after the call.
 */

import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFStream, PDFString, type PDFContext, type PDFObject } from 'pdf-lib';
import { PaperwrightError, makeError } from '../../shared/errors';
import { N, arrayOf, dictOf, nameOf, numberOf, resolve } from '../edit/pdf-objects';
import type { Credentials } from '../signature/pkcs12';
import type { Certificate } from '../signature/x509';
import { PUBSEC_FILTER, createPublicKeyEncryption, openPublicKey } from './public-key';
import { parseCertificate } from '../signature/x509';
import { concat, equalBytes, randomBytes } from './primitives';
import { ALL_PERMISSIONS, authorize, permissionBits as permissionBitsOf, createEncryption, decryptData, encryptData, permissionsOf, type EncryptionInfo, type Method, type Permissions } from './standard-handler';

export interface EncryptOptions {
  userPassword: string;
  ownerPassword: string;
  permissions?: Partial<Permissions>;
  strength?: 'aes256' | 'aes128';
}

const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const fromHex = (s: string): Uint8Array => {
  const clean = s.replace(/\s/g, '');
  const even = clean.length % 2 ? `${clean}0` : clean;
  const out = new Uint8Array(even.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(even.slice(i * 2, i * 2 + 2), 16);
  return out;
};
/** The raw bytes of a PDF string object (hex strings decoded, literal strings as written). */
function rawBytes(s: PDFString | PDFHexString): Uint8Array {
  if (s instanceof PDFHexString) return fromHex(s.asString());
  return s.asBytes();
}
const isString = (o: PDFObject | undefined): o is PDFString | PDFHexString => o instanceof PDFString || o instanceof PDFHexString;

/** Replaces every string inside the object (not following references) with `map(bytes)`. */
async function mapStrings(object: PDFObject, map: (b: Uint8Array) => Promise<Uint8Array>, seen = new Set<PDFObject>()): Promise<void> {
  if (seen.has(object)) return;
  seen.add(object);
  if (object instanceof PDFDict) {
    for (const [key, value] of [...object.entries()]) {
      if (isString(value)) object.set(key, PDFHexString.of(hex(await map(rawBytes(value)))));
      else await mapStrings(value, map, seen);
    }
  } else if (object instanceof PDFArray) {
    for (let i = 0; i < object.size(); i++) {
      const value = object.get(i);
      if (isString(value)) object.set(i, PDFHexString.of(hex(await map(rawBytes(value)))));
      else await mapStrings(value, map, seen);
    }
  }
}

function streamBytes(stream: PDFStream): Uint8Array {
  return stream instanceof PDFRawStream ? stream.contents : stream.getContents();
}
const hasCryptFilter = (ctx: PDFContext, dict: PDFDict): boolean => {
  const f = resolve(ctx, dict.get(N('Filter')));
  const names = f instanceof PDFArray ? f.asArray().map((x) => nameOf(ctx, x)?.decodeText()) : [nameOf(ctx, f)?.decodeText()];
  return names.includes('Crypt');
};

/** What is needed to write a document encrypted exactly like the file it came from (the same file key and /Encrypt entries, so every password and permission is kept). */
export interface OriginalEncryption {
  info: EncryptionInfo;
  key: Uint8Array;
}

function cfm(method: Method): string {
  return method === 'RC4' ? 'V2' : method;
}

/** The /Encrypt dictionary for `info`, written the way the standard security handler expects it. */
function encryptDictionary(ctx: PDFContext, info: EncryptionInfo): PDFDict {
  const cfLength = (m: Method): number => (m === 'AESV3' ? 32 : m === 'AESV2' ? 16 : info.keyBits / 8);
  if (info.pub) {
    // Public-key handler, SubFilter s5: one crypt filter that carries the recipients.
    return ctx.obj({
      Filter: PUBSEC_FILTER,
      SubFilter: 'adbe.pkcs7.s5',
      V: info.v,
      Length: info.keyBits,
      CF: { DefaultCryptFilter: { Type: 'CryptFilter', CFM: cfm(info.stmMethod), Length: cfLength(info.stmMethod), AuthEvent: 'DocOpen', Recipients: info.pub.recipients.map((r) => PDFHexString.of(hex(r))), ...(info.encryptMetadata ? {} : { EncryptMetadata: false }) } },
      StmF: 'DefaultCryptFilter',
      StrF: 'DefaultCryptFilter',
      ...(info.encryptMetadata ? {} : { EncryptMetadata: false }),
    } as never) as unknown as PDFDict;
  }
  const base: Record<string, unknown> = {
    Filter: 'Standard',
    V: info.v,
    R: info.r,
    ...(info.v >= 2 ? { Length: info.keyBits } : {}),
    P: info.p,
    O: PDFHexString.of(hex(info.o)),
    U: PDFHexString.of(hex(info.u)),
    // Each written only when the original had it: qpdf 12 writes empty /OE and /UE (and no
    // /Perms) even for revision 4, so the three entries are not always present together.
    ...(info.oe ? { OE: PDFHexString.of(hex(info.oe)) } : {}),
    ...(info.ue ? { UE: PDFHexString.of(hex(info.ue)) } : {}),
    ...(info.perms ? { Perms: PDFHexString.of(hex(info.perms)) } : {}),
  };
  if (info.v >= 4) {
    const cf: Record<string, unknown> = {};
    const nameOfMethod = (m: Method, preferred: string): string => {
      if (m === 'None') return 'Identity';
      cf[preferred] = { AuthEvent: 'DocOpen', CFM: cfm(m), Length: cfLength(m) };
      return preferred;
    };
    const stm = nameOfMethod(info.stmMethod, 'StdCF');
    const str = info.strMethod === info.stmMethod ? stm : nameOfMethod(info.strMethod, 'StrCF');
    base.CF = cf;
    base.StmF = stm;
    base.StrF = str;
    if (!info.encryptMetadata) base.EncryptMetadata = false;
  }
  return ctx.obj(base as never) as unknown as PDFDict;
}

/** Makes the document encrypted with the given encryption when it is saved (the caller saves without object streams). */
export async function applyEncryption(doc: PDFDocument, info: EncryptionInfo, key: Uint8Array): Promise<void> {
  const ctx = doc.context;
  if (ctx.trailerInfo.Encrypt) throw new PaperwrightError('edit-invalid-selection', 'This document is already password protected.');
  if (info.id0.length > 0) {
    // The keys of the older revisions are tied to the first file identifier.
    const id = arrayOf(ctx, ctx.trailerInfo.ID);
    const current = id && id.size() > 0 && isString(id.get(0)) ? rawBytes(id.get(0) as PDFString | PDFHexString) : null;
    if (!current || !equalBytes(current, info.id0)) {
      const second = id && id.size() > 1 && isString(id.get(1)) ? rawBytes(id.get(1) as PDFString | PDFHexString) : info.id0;
      ctx.trailerInfo.ID = ctx.obj([PDFHexString.of(hex(info.id0)), PDFHexString.of(hex(second))]);
    }
  }
  const metadataRef = doc.catalog.get(N('Metadata'));
  for (const [ref, object] of ctx.enumerateIndirectObjects()) {
    const num = ref.objectNumber;
    const gen = ref.generationNumber;
    const strings = (b: Uint8Array): Promise<Uint8Array> => encryptData(info, key, info.strMethod, num, gen, b);
    if (object instanceof PDFStream) {
      await mapStrings(object.dict, strings);
      const type = nameOf(ctx, object.dict.get(N('Type')))?.decodeText();
      const skip = type === 'XRef' || hasCryptFilter(ctx, object.dict) || (!info.encryptMetadata && (type === 'Metadata' || ref === metadataRef));
      if (skip) continue;
      const data = await encryptData(info, key, info.stmMethod, num, gen, streamBytes(object));
      ctx.assign(ref, PDFRawStream.of(object.dict, data));
    } else await mapStrings(object, strings);
  }
  ctx.trailerInfo.Encrypt = ctx.register(encryptDictionary(ctx, info));
}

/** Makes the document encrypted with new passwords when it is saved (the caller saves without object streams). */
export async function encryptDocument(doc: PDFDocument, options: EncryptOptions): Promise<void> {
  const ctx = doc.context;
  if (ctx.trailerInfo.Encrypt) throw new PaperwrightError('edit-invalid-selection', 'This document is already password protected.');
  if (options.userPassword.length > 127 || options.ownerPassword.length > 127) throw new PaperwrightError('edit-invalid-selection', 'The password is too long (127 characters at most).');
  if (options.ownerPassword === '') throw new PaperwrightError('edit-invalid-selection', 'Give an owner password: it is what keeps the permissions in force.');
  const permissions: Permissions = { ...ALL_PERMISSIONS, ...options.permissions };
  let id = arrayOf(ctx, ctx.trailerInfo.ID);
  let id0: Uint8Array;
  if (id && id.size() > 0 && isString(id.get(0))) id0 = rawBytes(id.get(0) as PDFString | PDFHexString);
  else {
    id0 = randomBytes(16);
    id = ctx.obj([PDFHexString.of(hex(id0)), PDFHexString.of(hex(id0))]);
    ctx.trailerInfo.ID = id;
  }
  const { info, key } = await createEncryption({ userPassword: options.userPassword, ownerPassword: options.ownerPassword, permissions, strength: options.strength ?? 'aes256', id0 });
  await applyEncryption(doc, info, key);
}

export interface CertificateEncryptOptions {
  recipients: Certificate[];
  permissions?: Partial<Permissions>;
  strength?: 'aes256' | 'aes128';
}

/** Makes the document encrypted for the given certificates when it is saved (the caller saves without object streams). */
export async function encryptDocumentForCertificates(doc: PDFDocument, options: CertificateEncryptOptions): Promise<void> {
  const ctx = doc.context;
  if (ctx.trailerInfo.Encrypt) throw new PaperwrightError('edit-invalid-selection', 'This document is already protected.');
  const permissions: Permissions = { ...ALL_PERMISSIONS, ...options.permissions };
  if (!isString(arrayOf(ctx, ctx.trailerInfo.ID)?.get(0))) {
    const id0 = randomBytes(16);
    ctx.trailerInfo.ID = ctx.obj([PDFHexString.of(hex(id0)), PDFHexString.of(hex(id0))]);
  }
  const { info, key } = await createPublicKeyEncryption({ recipients: options.recipients, permissions, strength: options.strength ?? 'aes256' });
  await applyEncryption(doc, info, key);
}

// -------------------------------- reading ------------------------------------

function methodOf(ctx: PDFContext, enc: PDFDict, which: 'StmF' | 'StrF', v: number): Method {
  if (v < 4) return 'RC4';
  const name = nameOf(ctx, enc.get(N(which)))?.decodeText() ?? 'Identity';
  if (name === 'Identity') return 'None';
  const cf = dictOf(ctx, dictOf(ctx, enc.get(N('CF')))?.get(N(name)));
  const cfm = nameOf(ctx, cf?.get(N('CFM')))?.decodeText();
  return cfm === 'AESV2' ? 'AESV2' : cfm === 'AESV3' ? 'AESV3' : cfm === 'V2' ? 'RC4' : 'None';
}

export interface EncryptionSummary {
  encrypted: boolean;
  /** 'RC4 40-bit', 'AES-256', ... */
  method?: string;
  permissions?: Permissions;
}

/** The /Encrypt information of a public-key protected file: the recipients (from the crypt filter for s5, from /Recipients for s3 and s4) and the methods. */
function readPublicKeyEncryption(ctx: PDFContext, enc: PDFDict): EncryptionInfo {
  const damaged = (): PaperwrightError => new PaperwrightError('edit-invalid-selection', 'The protection information of this document is damaged.');
  const v = numberOf(ctx, enc.get(N('V'))) ?? 0;
  if (![1, 2, 3, 4, 5].includes(v)) throw new PaperwrightError('edit-invalid-selection', 'This document uses a protection version that Paperwright does not support.');
  const sub = nameOf(ctx, enc.get(N('SubFilter')))?.decodeText();
  if (!sub || !['adbe.pkcs7.s3', 'adbe.pkcs7.s4', 'adbe.pkcs7.s5'].includes(sub)) throw new PaperwrightError('edit-invalid-selection', 'This document uses a certificate protection format that Paperwright does not support.');
  const blobsOf = (holder: PDFDict | undefined): Uint8Array[] => {
    const list = arrayOf(ctx, holder?.get(N('Recipients')));
    const out: Uint8Array[] = [];
    for (let i = 0; list && i < list.size(); i++) {
      const s = resolve(ctx, list.get(i));
      if (isString(s)) out.push(rawBytes(s));
    }
    return out;
  };
  let recipients: Uint8Array[];
  let stm: Method;
  let str: Method;
  let em: PDFObject | undefined;
  if (sub === 'adbe.pkcs7.s5') {
    const stmName = nameOf(ctx, enc.get(N('StmF')))?.decodeText() ?? 'DefaultCryptFilter';
    const cf = dictOf(ctx, dictOf(ctx, enc.get(N('CF')))?.get(N(stmName)));
    recipients = blobsOf(cf);
    stm = methodOf(ctx, enc, 'StmF', Math.max(v, 4));
    str = methodOf(ctx, enc, 'StrF', Math.max(v, 4));
    em = resolve(ctx, cf?.get(N('EncryptMetadata')) ?? enc.get(N('EncryptMetadata')));
  } else {
    recipients = blobsOf(enc);
    stm = 'RC4';
    str = 'RC4';
  }
  if (recipients.length === 0) throw damaged();
  const keyBits = v === 5 ? 256 : v === 4 ? 128 : numberOf(ctx, enc.get(N('Length'))) ?? 40;
  if (keyBits % 8 !== 0 || keyBits < 40 || keyBits > 256) throw damaged();
  const metadataOff = em instanceof Object && 'value' in em && (em as { value?: unknown }).value === false;
  return { v, r: 0, keyBits, o: new Uint8Array(0), u: new Uint8Array(0), p: 0, encryptMetadata: !metadataOff, pub: { recipients }, stmMethod: stm, strMethod: str, id0: new Uint8Array(0) };
}

export function readEncryption(ctx: PDFContext): EncryptionInfo | null {
  const ref = ctx.trailerInfo.Encrypt;
  const enc = dictOf(ctx, ref);
  if (!enc) return null;
  if (nameOf(ctx, enc.get(N('Filter')))?.decodeText() === PUBSEC_FILTER) return readPublicKeyEncryption(ctx, enc);
  if (nameOf(ctx, enc.get(N('Filter')))?.decodeText() !== 'Standard') throw new PaperwrightError('edit-invalid-selection', 'This document uses a password system that Paperwright does not support (only the standard one is supported).');
  const v = numberOf(ctx, enc.get(N('V'))) ?? 0;
  const r = numberOf(ctx, enc.get(N('R'))) ?? 0;
  if (![1, 2, 4, 5].includes(v) || r < 2 || r > 6) throw new PaperwrightError('edit-invalid-selection', 'This document uses a password version that Paperwright does not support.');
  const bytesOf = (key: string): Uint8Array | undefined => {
    const s = resolve(ctx, enc.get(N(key)));
    return isString(s) ? rawBytes(s) : undefined;
  };
  const o = bytesOf('O');
  const u = bytesOf('U');
  if (!o || !u) throw new PaperwrightError('edit-invalid-selection', 'The password information of this document is damaged.');
  const idArray = arrayOf(ctx, ctx.trailerInfo.ID);
  const first = idArray && idArray.size() > 0 ? resolve(ctx, idArray.get(0)) : undefined;
  const em = resolve(ctx, enc.get(N('EncryptMetadata')));
  const info: EncryptionInfo = {
    v,
    r,
    keyBits: v === 1 ? 40 : v === 5 ? 256 : v === 4 ? 128 : numberOf(ctx, enc.get(N('Length'))) ?? 40,
    o,
    u,
    p: numberOf(ctx, enc.get(N('P'))) ?? 0,
    encryptMetadata: !(em instanceof Object && 'value' in em && (em as { value?: unknown }).value === false) && String(em) !== 'false',
    stmMethod: methodOf(ctx, enc, 'StmF', v),
    strMethod: methodOf(ctx, enc, 'StrF', v),
    id0: isString(first) ? rawBytes(first) : new Uint8Array(0),
  };
  const oe = bytesOf('OE');
  const ue = bytesOf('UE');
  const perms = bytesOf('Perms');
  if (oe) info.oe = oe;
  if (ue) info.ue = ue;
  if (perms) info.perms = perms;
  if (info.keyBits % 8 !== 0 || info.keyBits < 40 || info.keyBits > 256) throw new PaperwrightError('edit-invalid-selection', 'The password information of this document is damaged.');
  return info;
}


const latin1 = (b: Uint8Array): string => {
  let out = '';
  for (let i = 0; i < b.length; i += 8192) out += String.fromCharCode(...b.subarray(i, Math.min(b.length, i + 8192)));
  return out;
};
async function inflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Files that keep their objects in object streams: the parser cannot read those streams while they are encrypted, so each one is
 * decrypted in the bytes first (the parser reads objects one after another and does not depend on the old offsets). Returns the
 * rewritten bytes and the numbers of the objects that live inside object streams (they are not encrypted one by one).
 */
async function decryptObjectStreams(bytes: Uint8Array, info: EncryptionInfo, key: Uint8Array): Promise<{ bytes: Uint8Array; inside: Set<number> }> {
  const text = latin1(bytes);
  const re = /(\d+)[ \t\r\n]+(\d+)[ \t\r\n]+obj[ \t\r\n]*<<((?:(?!stream|endobj)[\s\S])*?)>>[ \t\r\n]*stream(\r\n|\n|\r)/g;
  const parts: Uint8Array[] = [];
  const inside = new Set<number>();
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const dictText = m[3] as string;
    if (!/\/Type\s*\/ObjStm/.test(dictText)) continue;
    const num = Number(m[1]);
    const gen = Number(m[2]);
    const start = m.index + m[0].length;
    let end = text.indexOf('endstream', start);
    const direct = /\/Length\s+(\d+)(?!\s+\d+\s+R)/.exec(dictText);
    if (direct && start + Number(direct[1]) <= text.length && /^\s*endstream/.test(text.slice(start + Number(direct[1]), start + Number(direct[1]) + 12))) end = start + Number(direct[1]);
    else if (end >= 0) end = text.lastIndexOf('\n', end) > start ? text.lastIndexOf('\n', end) : end;
    if (end < 0) throw new PaperwrightError('edit-invalid-selection', 'An object stream of this password protected file is damaged.');
    const plain = await decryptData(info, key, info.stmMethod, num, gen, bytes.subarray(start, end));
    if (/\/Filter\s*(\[\s*)?\/FlateDecode/.test(dictText) === false && /\/Filter/.test(dictText)) throw new PaperwrightError('edit-invalid-selection', 'This password protected file uses an unusual compression of its object streams.');
    const body = /\/Filter/.test(dictText) ? await inflate(plain) : plain;
    const count = Number(/\/N\s+(\d+)/.exec(dictText)?.[1] ?? 0);
    const header = latin1(body.subarray(0, Math.min(body.length, 20 + count * 24))).split(/\s+/).filter(Boolean);
    for (let i = 0; i < count; i++) inside.add(Number(header[i * 2]));
    const newDict = /\/Length\s+\d+(\s+\d+\s+R)?/.test(dictText) ? dictText.replace(/\/Length\s+\d+(\s+\d+\s+R)?/, `/Length ${plain.length}`) : `${dictText} /Length ${plain.length}`;
    const headText = `${num} ${gen} obj\n<<${newDict}>>\nstream\n`;
    parts.push(bytes.subarray(last, m.index), Uint8Array.from(headText, (c) => c.charCodeAt(0)), plain);
    last = end;
    re.lastIndex = end;
  }
  if (parts.length === 0) return { bytes, inside };
  parts.push(bytes.subarray(last));
  return { bytes: concat(...parts), inside };
}

export interface Decrypted {
  bytes: Uint8Array;
  /** The permissions the file asked for (they are not enforced here: that is the reader's decision). */
  permissions: Permissions;
  openedAs: 'user' | 'owner';
  /** The file's own encryption and key: writing with it keeps every password and permission exactly as they were. */
  encryption: OriginalEncryption;
  /** 'RC4 40-bit', 'AES-256', ... */
  method: string;
}

/** Removes the encryption from a file. Throws `password-required` when a password is needed and `incorrect-password` when it is wrong. */
export async function decryptBytes(bytes: Uint8Array, password: string): Promise<Decrypted> {
  return decryptCore(bytes, async (info) => {
    if (info.pub) throw new PaperwrightError('edit-invalid-selection', 'This document is protected for specific certificates, not by a password. Open it with your certificate file.', { cause: 'certificate-required' });
    const auth = await authorize(info, password);
    if (!auth) throw makeError(password === '' ? 'password-required' : 'incorrect-password');
    return auth;
  });
}

/** Removes the encryption from a file protected for certificates, with the credentials (private key and certificate) of one recipient. */
export async function decryptBytesWithCertificate(bytes: Uint8Array, credentials: Credentials): Promise<Decrypted> {
  return decryptCore(bytes, async (info) => {
    if (!info.pub) throw new PaperwrightError('edit-invalid-selection', 'This document is protected by a password, not by certificates.');
    const opened = await openPublicKey(info, credentials);
    if (!opened) throw new PaperwrightError('edit-invalid-selection', 'This certificate is not one of the recipients of this document, or its private key does not match.', { cause: 'not-a-recipient' });
    info.p = permissionBitsOf(opened.permissions);
    return { key: opened.key, as: 'user' as const };
  });
}

async function decryptCore(bytes: Uint8Array, authorise: (info: EncryptionInfo) => Promise<{ key: Uint8Array; as: 'user' | 'owner' }>): Promise<Decrypted> {
  let doc: PDFDocument;
  try {
    doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false, throwOnInvalidObject: false });
  } catch (e) {
    throw new PaperwrightError('edit-invalid-selection', 'This protected file could not be read (it may store its objects in a way that cannot be unlocked yet).', { cause: e });
  }
  let ctx = doc.context;
  const info = readEncryption(ctx);
  if (!info) throw new PaperwrightError('edit-invalid-selection', 'This document is not protected.');
  const auth = await authorise(info);
  const rewritten = await decryptObjectStreams(bytes, info, auth.key);
  if (rewritten.bytes !== bytes) {
    doc = await PDFDocument.load(rewritten.bytes, { ignoreEncryption: true, updateMetadata: false, throwOnInvalidObject: false });
    ctx = doc.context;
  }
  const encRef = ctx.trailerInfo.Encrypt;
  const metadataRef = doc.catalog.get(N('Metadata'));
  for (const [ref, object] of ctx.enumerateIndirectObjects()) {
    if (ref === encRef || rewritten.inside.has(ref.objectNumber)) continue;
    const num = ref.objectNumber;
    const gen = ref.generationNumber;
    const strings = (b: Uint8Array): Promise<Uint8Array> => decryptData(info, auth.key, info.strMethod, num, gen, b);
    if (object instanceof PDFStream) {
      await mapStrings(object.dict, strings);
      const type = nameOf(ctx, object.dict.get(N('Type')))?.decodeText();
      const skip = type === 'XRef' || hasCryptFilter(ctx, object.dict) || (!info.encryptMetadata && (type === 'Metadata' || ref === metadataRef));
      if (skip) continue;
      const data = await decryptData(info, auth.key, info.stmMethod, num, gen, streamBytes(object));
      ctx.assign(ref, PDFRawStream.of(object.dict, data));
    } else await mapStrings(object, strings);
  }
  // A file that could not be unlocked completely must not come out looking like an empty one.
  let pages = 0;
  try {
    pages = doc.getPageCount();
  } catch {
    pages = 0;
  }
  if (pages === 0) throw new PaperwrightError('edit-invalid-selection', 'This password protected file could not be unlocked completely.');
  if (encRef instanceof PDFRef) ctx.delete(encRef);
  delete ctx.trailerInfo.Encrypt;
  const out = await doc.save({ useObjectStreams: false, addDefaultPage: false, updateFieldAppearances: false });
  return { bytes: out, permissions: permissionsOf(info.p), openedAs: auth.as, encryption: { info, key: auth.key }, method: methodName(info) };
}

function methodName(info: EncryptionInfo): string {
  if (info.pub) return `${info.stmMethod === 'AESV3' ? 'AES-256' : info.stmMethod === 'AESV2' ? 'AES-128' : `RC4 ${info.keyBits}-bit`}, certificate`;
  return info.stmMethod === 'AESV3' ? 'AES-256' : info.stmMethod === 'AESV2' ? 'AES-128' : `RC4 ${info.keyBits}-bit`;
}

export function describeEncryption(ctx: PDFContext): EncryptionSummary {
  const info = readEncryption(ctx);
  if (!info) return { encrypted: false };
  return { encrypted: true, method: methodName(info), permissions: permissionsOf(info.p) };
}

/** Whether the file is password protected (it only looks at the file structure, never at a password). */
export async function isEncrypted(bytes: Uint8Array): Promise<boolean> {
  const tail = new TextDecoder('latin1').decode(bytes.subarray(Math.max(0, bytes.length - 4096)));
  if (!/\/Encrypt\b/.test(tail)) return false;
  try {
    const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false, throwOnInvalidObject: false });
    return Boolean(doc.context.trailerInfo.Encrypt);
  } catch {
    return false;
  }
}

/** The catalog entry that says "write this document encrypted when it is saved". It is removed when the file is written. */
const MARKER = 'PaperwrightProtect';

/**
 * How a document is to be protected when it is written. `original` keeps the encryption of the file it came from (same
 * key, same passwords, same permissions); `fresh` encrypts with new passwords. Both can be held at once, because
 * undoing "Protect…" or "Remove password" switches between them. Passwords and keys live in memory only.
 */
export interface ProtectionState {
  original?: OriginalEncryption;
  /** New protection: passwords, or (with `certificates`, as DER) protection for those recipients, in which case the passwords are unused. */
  fresh?: { userPassword: string; ownerPassword: string; certificates?: Uint8Array[] };
}
export type ProtectionMode = 'original' | 'fresh';

export async function markProtected(bytes: Uint8Array, mode: ProtectionMode, permissions: Permissions, strength: 'aes256' | 'aes128'): Promise<Uint8Array> {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  doc.catalog.set(N(MARKER), doc.context.obj({ M: mode, P: permissionBitsOf(permissions), S: strength }));
  return doc.save({ useObjectStreams: false, addDefaultPage: false, updateFieldAppearances: false });
}

export interface ProtectionMarker {
  mode: ProtectionMode;
  permissions: Permissions;
  strength: 'aes256' | 'aes128';
}

/** What the document asks for when it is written (`null`: no protection). */
export async function readMarker(bytes: Uint8Array): Promise<ProtectionMarker | null> {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const marker = dictOf(doc.context, doc.catalog.get(N(MARKER)));
  if (!marker) return null;
  return {
    mode: nameOf(doc.context, marker.get(N('M')))?.decodeText() === 'original' ? 'original' : 'fresh',
    permissions: permissionsOf(numberOf(doc.context, marker.get(N('P'))) ?? permissionBitsOf(ALL_PERMISSIONS)),
    strength: nameOf(doc.context, marker.get(N('S')))?.decodeText() === 'aes128' ? 'aes128' : 'aes256',
  };
}

/** A copy for another document: closing one document wipes its keys, which must not break the other. */
export function cloneProtection(state: ProtectionState | null | undefined): ProtectionState | null {
  if (!state) return null;
  return {
    ...(state.original ? { original: { info: state.original.info, key: state.original.key.slice() } } : {}),
    ...(state.fresh ? { fresh: { ...state.fresh } } : {}),
  };
}

/**
 * Writes the document the way its marker says. A document without a marker comes back unchanged. A document that asks
 * for protection the state cannot provide is refused: it is never written unprotected by accident.
 */
export async function protectBytes(bytes: Uint8Array, state: ProtectionState | null | undefined, forceMode?: ProtectionMode): Promise<Uint8Array> {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const marker = dictOf(doc.context, doc.catalog.get(N(MARKER)));
  if (!marker && !forceMode) return bytes;
  const mode: ProtectionMode = forceMode ?? (nameOf(doc.context, marker?.get(N('M')))?.decodeText() === 'original' ? 'original' : 'fresh');
  doc.catalog.delete(N(MARKER));
  if (mode === 'original') {
    if (!state?.original) throw new PaperwrightError('edit-invalid-selection', 'The document should be saved with its original password protection, but that protection is not available. Nothing was written.');
    await applyEncryption(doc, state.original.info, state.original.key);
  } else {
    if (!state?.fresh) throw new PaperwrightError('edit-invalid-selection', 'The document should be saved password protected, but its passwords are not available. Nothing was written.');
    const permissions = permissionsOf(numberOf(doc.context, marker?.get(N('P'))) ?? permissionBitsOf(ALL_PERMISSIONS));
    const strength = nameOf(doc.context, marker?.get(N('S')))?.decodeText() === 'aes128' ? 'aes128' : 'aes256';
    if (state.fresh.certificates && state.fresh.certificates.length > 0) await encryptDocumentForCertificates(doc, { recipients: state.fresh.certificates.map((c) => parseCertificate(c)), permissions, strength });
    else await encryptDocument(doc, { userPassword: state.fresh.userPassword, ownerPassword: state.fresh.ownerPassword, permissions, strength });
  }
  return doc.save({ useObjectStreams: false, addDefaultPage: false, updateFieldAppearances: false });
}

/** Overwrites a key in memory once the document is closed. */
export function wipeProtection(state: ProtectionState | null | undefined): void {
  state?.original?.key.fill(0);
  if (state) {
    delete state.original;
    delete state.fresh;
  }
}

/** How a protected file is unlocked: with a password, or with the private key of one of its recipient certificates. Null when it is not protected (or not readable). */
export async function encryptionKind(bytes: Uint8Array): Promise<'password' | 'certificate' | null> {
  try {
    const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false, throwOnInvalidObject: false });
    const info = readEncryption(doc.context);
    return info ? (info.pub ? 'certificate' : 'password') : null;
  } catch {
    return null;
  }
}
