/**
 * CMS enveloped data (PKCS #7) as the PDF public-key security handler uses it: one blob per recipient, holding a content
 * key wrapped for that recipient's RSA certificate and the content (the 24-byte seed and permissions) encrypted with it.
 * Writing: key transport (`rsaEncryption`) with AES-128 or AES-256 in CBC mode. Reading: the same, plus AES-192 and 3DES.
 */

import { TAG, concatBytes, ctx, integer, isContext, isUniversal, nul, octets, oid, oidOf, parseAsn1, seq, set, tlv, integerHex, type Asn1 } from '../signature/der';
import { tripleDesCbcDecrypt } from '../signature/des';
import type { Certificate } from '../signature/x509';
import { rsaDecrypt, rsaEncrypt, rsaPrivateKey, rsaPublicKey } from './rsa';

const subtle = (): SubtleCrypto => globalThis.crypto.subtle;
const buf = (b: Uint8Array): ArrayBuffer => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;

const OID = {
  envelopedData: '1.2.840.113549.1.7.3',
  data: '1.2.840.113549.1.7.1',
  rsaEncryption: '1.2.840.113549.1.1.1',
  aes128: '2.16.840.1.101.3.4.1.2',
  aes192: '2.16.840.1.101.3.4.1.22',
  aes256: '2.16.840.1.101.3.4.1.42',
  des3: '1.2.840.113549.3.7',
} as const;

export type ContentCipher = 'aes128' | 'aes256';

async function aesCbc(key: Uint8Array, iv: Uint8Array, data: Uint8Array, encrypt: boolean): Promise<Uint8Array> {
  const k = await subtle().importKey('raw', buf(key), 'AES-CBC', false, [encrypt ? 'encrypt' : 'decrypt']);
  const out = encrypt ? await subtle().encrypt({ name: 'AES-CBC', iv: buf(iv) }, k, buf(data)) : await subtle().decrypt({ name: 'AES-CBC', iv: buf(iv) }, k, buf(data));
  return new Uint8Array(out);
}

/** The enveloped data (a DER ContentInfo) of `content` for one recipient. */
export async function buildEnvelopedData(content: Uint8Array, recipient: Certificate, cipher: ContentCipher = 'aes256'): Promise<Uint8Array> {
  const keyLength = cipher === 'aes256' ? 32 : 16;
  const cek = globalThis.crypto.getRandomValues(new Uint8Array(keyLength));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const encrypted = await aesCbc(cek, iv, content, true);
  const wrapped = rsaEncrypt(rsaPublicKey(recipient.spki), cek);
  const recipientInfo = seq(
    integer(0),
    seq(recipient.issuerDer, integer(hexToBytes(recipient.serialHex))),
    seq(oid(OID.rsaEncryption), nul()),
    octets(wrapped),
  );
  const encryptedContentInfo = seq(oid(OID.data), seq(oid(cipher === 'aes256' ? OID.aes256 : OID.aes128), octets(iv)), tlv(0x80, encrypted));
  const envelopedData = seq(integer(0), set(recipientInfo), encryptedContentInfo);
  return seq(oid(OID.envelopedData), ctx(0, envelopedData));
}

function hexToBytes(hex: string): Uint8Array {
  const h = hex.length % 2 ? `0${hex}` : hex;
  return Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));
}

export interface ParsedRecipient {
  issuerDer?: Uint8Array;
  serialHex?: string;
  subjectKeyId?: Uint8Array;
  keyEncryptionOid: string;
  encryptedKey: Uint8Array;
}
export interface ParsedEnvelopedData {
  recipients: ParsedRecipient[];
  contentCipherOid: string;
  iv: Uint8Array;
  encryptedContent: Uint8Array;
}

export function parseEnvelopedData(bytes: Uint8Array): ParsedEnvelopedData {
  const root = parseAsn1(bytes);
  const [type, wrapped] = root.children;
  if (!type || oidOf(type) !== OID.envelopedData || !wrapped || !isContext(wrapped, 0)) throw new Error('enveloped data: not CMS enveloped data');
  const ed = (wrapped.children[0] as Asn1).children;
  let i = 1;
  if (ed[i] && isContext(ed[i] as Asn1, 0)) i++; // originatorInfo
  const infos = ed[i++] as Asn1;
  const eci = ed[i] as Asn1;
  if (!infos || !isUniversal(infos, TAG.SET) || !eci) throw new Error('enveloped data: unreadable');
  const recipients: ParsedRecipient[] = [];
  for (const ri of infos.children) {
    // Only key transport recipients (a plain SEQUENCE); key agreement, KEK and password recipients are tagged and not supported.
    if (!isUniversal(ri, TAG.SEQUENCE)) continue;
    const c = ri.children;
    const rid = c[1] as Asn1;
    const entry: ParsedRecipient = { keyEncryptionOid: oidOf((c[2] as Asn1).children[0] as Asn1), encryptedKey: (c[3] as Asn1).value };
    if (isContext(rid, 0)) entry.subjectKeyId = rid.value;
    else {
      entry.issuerDer = (rid.children[0] as Asn1).raw;
      entry.serialHex = integerHex(rid.children[1] as Asn1);
    }
    recipients.push(entry);
  }
  const algorithm = eci.children[1] as Asn1;
  const content = eci.children[2] as Asn1;
  if (!algorithm || !content) throw new Error('enveloped data: no content');
  const iv = (algorithm.children[1] as Asn1 | undefined)?.value ?? new Uint8Array(0);
  // The content is [0] IMPLICIT OCTET STRING, possibly written in pieces.
  const encryptedContent = content.constructed ? concatBytes(...content.children.map((x) => x.value)) : content.value;
  return { recipients, contentCipherOid: oidOf(algorithm.children[0] as Asn1), iv, encryptedContent };
}

const stripZeros = (hex: string): string => hex.replace(/^0+/, '') || '0';

/** Whether this recipient entry was made for `cert`. */
export function isRecipient(entry: ParsedRecipient, cert: Certificate): boolean {
  if (entry.subjectKeyId) return !!cert.subjectKeyId && entry.subjectKeyId.length === cert.subjectKeyId.length && entry.subjectKeyId.every((b, k) => b === (cert.subjectKeyId as Uint8Array)[k]);
  return !!entry.issuerDer && !!entry.serialHex && stripZeros(entry.serialHex) === stripZeros(cert.serialHex) && entry.issuerDer.length === cert.issuerDer.length && entry.issuerDer.every((b, k) => b === cert.issuerDer[k]);
}

/** The content of enveloped data, opened with the private key (PKCS #8) of one of its recipients; null when none of the recipients is this certificate or the key does not fit. */
export async function openEnvelopedData(bytes: Uint8Array, cert: Certificate, pkcs8: Uint8Array): Promise<Uint8Array | null> {
  const parsed = parseEnvelopedData(bytes);
  const mine = parsed.recipients.find((r) => isRecipient(r, cert) && r.keyEncryptionOid === OID.rsaEncryption);
  if (!mine) return null;
  const cek = rsaDecrypt(rsaPrivateKey(pkcs8), mine.encryptedKey);
  if (!cek) return null;
  try {
    switch (parsed.contentCipherOid) {
      case OID.aes128:
      case OID.aes192:
      case OID.aes256:
        return await aesCbc(cek, parsed.iv, parsed.encryptedContent, false);
      case OID.des3:
        return tripleDesCbcDecrypt(cek, parsed.iv, parsed.encryptedContent);
      default:
        throw new Error('enveloped data: unsupported content encryption');
    }
  } catch (error) {
    if (error instanceof Error && /unsupported/.test(error.message)) throw error;
    return null;
  }
}
