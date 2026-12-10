/**
 * The public-key security handler (/Filter /Adobe.PubSec): a document is encrypted for the certificates of its recipients and
 * opened with the private key of one of them. Each recipient gets a CMS enveloped-data blob holding a random 20-byte seed and
 * the 4 bytes of permissions (most significant byte first). The file key is the SHA-1 (versions 4 and below) or SHA-256
 * (version 5) of the seed, then every blob in order, then four 0xFF bytes when the metadata is not encrypted; its first 16
 * (AES-128) or 32 (AES-256) bytes encrypt the strings and streams exactly as the standard handler would.
 *
 * Writing: AES-128 (version 4) and AES-256 (version 5) with SubFilter adbe.pkcs7.s5. Reading: s3, s4 and s5 files with RC4 or AES.
 * Written from ISO 32000 and cross-checked with the description of Apache PDFBox's handler; not tested against Acrobat or any
 * other PDF reader (none that can open such files was available), only against OpenSSL for the CMS layer and by round trip.
 */

import { PaperwrightError } from '../../shared/errors';
import type { Credentials } from '../signature/pkcs12';
import { OIDS, type Certificate } from '../signature/x509';
import { buildEnvelopedData, openEnvelopedData } from './enveloped';
import { concat, randomBytes, sha } from './primitives';
import { permissionBits, permissionsOf, type EncryptionInfo, type Permissions } from './standard-handler';

export const PUBSEC_FILTER = 'Adobe.PubSec';

/** The hash that turns seed, recipients and metadata flag into the file key. */
async function fileKey(v: number, keyBits: number, seed: Uint8Array, recipients: Uint8Array[], encryptMetadata: boolean): Promise<Uint8Array> {
  const input = concat(seed, ...recipients, encryptMetadata ? new Uint8Array(0) : Uint8Array.of(255, 255, 255, 255));
  const digest = await sha(v >= 5 ? 'SHA-256' : 'SHA-1', input);
  return digest.slice(0, keyBits / 8);
}

const be32 = (n: number): Uint8Array => Uint8Array.of((n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);

/**
 * Why a certificate cannot be used to protect a document, or null when it can: only RSA keys are supported (no elliptic
 * curve recipients), the key must be meant for encryption, and the certificate must be valid now (a mistyped or lapsed
 * certificate would lock the document for a key nobody can rely on).
 */
export function recipientProblem(cert: Certificate, now: Date = new Date()): string | null {
  if (cert.keyAlgorithm !== OIDS.rsaEncryption) return `The certificate of ${cert.commonName} does not hold an RSA key. Only RSA certificates are supported for protecting documents.`;
  if (cert.keyUsage && !cert.keyUsage.has('keyEncipherment') && !cert.keyUsage.has('dataEncipherment')) return `The certificate of ${cert.commonName} is not meant for encryption.`;
  if (now < cert.notBefore) return `The certificate of ${cert.commonName} is not valid yet.`;
  if (now > cert.notAfter) return `The certificate of ${cert.commonName} has expired.`;
  return null;
}

/** New encryption for `recipients`: the /Encrypt information and the file key. Everyone gets the same permissions. */
export async function createPublicKeyEncryption(options: { recipients: Certificate[]; permissions: Permissions; strength: 'aes256' | 'aes128'; encryptMetadata?: boolean }): Promise<{ info: EncryptionInfo; key: Uint8Array }> {
  if (options.recipients.length === 0) throw new PaperwrightError('edit-invalid-selection', 'Choose at least one recipient certificate.');
  if (options.recipients.length > 100) throw new PaperwrightError('edit-invalid-selection', 'At most 100 recipients can be added.');
  const encryptMetadata = options.encryptMetadata !== false;
  const aes256 = options.strength === 'aes256';
  const p = permissionBits(options.permissions);
  const seed = randomBytes(20);
  const plain = concat(seed, be32(p));
  const blobs: Uint8Array[] = [];
  for (const cert of options.recipients) {
    const problem = recipientProblem(cert);
    if (problem) throw new PaperwrightError('edit-invalid-selection', problem);
    blobs.push(await buildEnvelopedData(plain, cert, aes256 ? 'aes256' : 'aes128'));
  }
  const v = aes256 ? 5 : 4;
  const keyBits = aes256 ? 256 : 128;
  const key = await fileKey(v, keyBits, seed, blobs, encryptMetadata);
  const method = aes256 ? 'AESV3' : 'AESV2';
  return { key, info: { v, r: 0, keyBits, o: new Uint8Array(0), u: new Uint8Array(0), p, encryptMetadata, pub: { recipients: blobs }, stmMethod: method, strMethod: method, id0: new Uint8Array(0) } };
}

/** The file key of a public-key protected document, found with the credentials of one of its recipients; null when they are not among them. */
export async function openPublicKey(info: EncryptionInfo, credentials: Credentials): Promise<{ key: Uint8Array; permissions: Permissions } | null> {
  const recipients = info.pub?.recipients ?? [];
  const certs = credentials.certificates;
  const mine = certs[0];
  if (!mine) return null;
  for (const blob of recipients) {
    let plain: Uint8Array | null = null;
    try {
      plain = await openEnvelopedData(blob, mine, credentials.pkcs8);
    } catch (error) {
      if (error instanceof Error && /unsupported/.test(error.message)) throw new PaperwrightError('edit-invalid-selection', 'This document was encrypted with a content cipher that Paperwright cannot read (RC2). Open it with the software that made it.');
      plain = null;
    }
    if (!plain || plain.length < 24) continue;
    const seed = plain.slice(0, 20);
    const p = new DataView(plain.buffer, plain.byteOffset + 20, 4).getInt32(0);
    const key = await fileKey(info.v, info.keyBits, seed, recipients, info.encryptMetadata);
    return { key, permissions: permissionsOf(p) };
  }
  return null;
}
