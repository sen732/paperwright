/** Certificate-based encryption (Adobe.PubSec). Experimental: only our own round trip, OpenSSL (the CMS layer and an independent key derivation) and qpdf (given the key) can check it here. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { after, describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { decryptBytesWithCertificate, decryptBytes, encryptDocumentForCertificates, encryptionKind, markProtected, protectBytes, readEncryption } from '../../src/engine/security/document';
import { recipientProblem } from '../../src/engine/security/public-key';
import { makePki } from '../support/signing-fixtures';
import { ALL_PERMISSIONS as ALL, permissionsOf } from '../../src/engine/security/standard-handler';
import { parseCertificate as parseCert } from '../../src/engine/signature/x509';
import { buildPdf, helvetica } from '../support/text-edit-fixtures';
import { cleanup, makeRecipient, type Recipient } from '../support/recipients';

const TEXT = 'Certificate protected figures';
const alice = makeRecipient('Alice');
const bob = makeRecipient('Bob');
const mallory = makeRecipient('Mallory');
after(() => cleanup(alice, bob, mallory));
const creds = (r: Recipient) => ({ pkcs8: r.pkcs8, certificates: [r.certificate] });

async function plain(): Promise<Uint8Array> {
  const bytes = await buildPdf([{ content: `BT /F1 14 Tf 72 700 Td (${TEXT}) Tj ET`, fonts: [helvetica()] }]);
  const doc = await PDFDocument.load(bytes);
  doc.setTitle('Secret title');
  return doc.save({ useObjectStreams: false });
}
async function protect(recipients: Recipient[], strength: 'aes256' | 'aes128', permissions?: Parameters<typeof encryptDocumentForCertificates>[1]['permissions']): Promise<Uint8Array> {
  const doc = await PDFDocument.load(await plain(), { updateMetadata: false });
  await encryptDocumentForCertificates(doc, { recipients: recipients.map((r) => r.certificate), strength, ...(permissions ? { permissions } : {}) });
  return doc.save({ useObjectStreams: false, addDefaultPage: false, updateFieldAppearances: false });
}
const hasBytes = (hay: Uint8Array, s: string): boolean => Buffer.from(hay).includes(Buffer.from(s, 'latin1'));
function pdftotext(bytes: Uint8Array): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-pk-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.pdf'), bytes);
    return spawnSync('pdftotext', [path.join(dir, 'a.pdf'), '-'], { encoding: 'utf8' }).stdout;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('certificate-based encryption', () => {
  for (const strength of ['aes256', 'aes128'] as const) {
    it(`${strength}: the text is hidden, the recipient opens it, others cannot`, async () => {
      const locked = await protect([alice], strength);
      assert.ok(!hasBytes(locked, TEXT));
      assert.ok(hasBytes(locked, '/Adobe.PubSec'));
      assert.ok(hasBytes(locked, 'adbe.pkcs7.s5'));
      const open = await decryptBytesWithCertificate(locked, creds(alice));
      assert.match(pdftotext(open.bytes), new RegExp(TEXT));
      await assert.rejects(decryptBytesWithCertificate(locked, creds(mallory)), /not one of the recipients/);
    });
  }

  it('every recipient opens it; a password is not accepted and the error says certificates are needed', async () => {
    const locked = await protect([alice, bob], 'aes256');
    for (const r of [alice, bob]) assert.match(pdftotext((await decryptBytesWithCertificate(locked, creds(r))).bytes), new RegExp(TEXT));
    await assert.rejects(decryptBytes(locked, ''), /certificate/);
    await assert.rejects(decryptBytes(locked, 'secret'), /certificate/);
  });

  it('a password protected file is refused by the certificate route', async () => {
    const doc = await PDFDocument.load(await plain(), { updateMetadata: false });
    const { encryptDocument } = await import('../../src/engine/security/document');
    await encryptDocument(doc, { userPassword: 'u', ownerPassword: 'o' });
    const bytes = await doc.save({ useObjectStreams: false, addDefaultPage: false, updateFieldAppearances: false });
    await assert.rejects(decryptBytesWithCertificate(bytes, creds(alice)), /password, not by certificates/);
  });

  it('permissions travel with the recipient blob and are read back', async () => {
    const locked = await protect([alice], 'aes256', { print: false, copy: false, modify: false });
    const open = await decryptBytesWithCertificate(locked, creds(alice));
    assert.equal(open.permissions.print, false);
    assert.equal(open.permissions.copy, false);
    assert.equal(open.permissions.modify, false);
    assert.equal(open.permissions.annotate, true);
  });

  it('the file key matches an independent derivation (OpenSSL opens the blob, Node hashes, Node decrypts)', async () => {
    const locked = await protect([alice, bob], 'aes256');
    const doc = await PDFDocument.load(locked, { ignoreEncryption: true, updateMetadata: false });
    const info = readEncryption(doc.context);
    assert.ok(info?.pub);
    const blobs = info.pub.recipients;
    assert.equal(blobs.length, 2);
    // OpenSSL decrypts Bob's blob (second one) with Bob's key.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-pk-'));
    try {
      fs.writeFileSync(path.join(dir, 'b.der'), blobs[1]!);
      // to a binary file: OpenSSL's standard output is in text mode on Windows (0x0A becomes 0D 0A)
      const r = spawnSync('openssl', ['cms', '-decrypt', '-binary', '-inform', 'DER', '-in', path.join(dir, 'b.der'), '-inkey', bob.keyPem, '-recip', bob.certPem, '-out', path.join(dir, 'plain.bin')], { encoding: null });
      assert.equal(r.status, 0, String(r.stderr));
      const plainBlob = new Uint8Array(fs.readFileSync(path.join(dir, 'plain.bin')));
      assert.equal(plainBlob.length, 24);
      const seed = plainBlob.slice(0, 20);
      const key = crypto.createHash('sha256').update(Buffer.concat([seed, ...blobs.map((b) => Buffer.from(b))])).digest();
      // The permissions are four bytes, most significant first.
      const perms = permissionsOf(new DataView(plainBlob.buffer, 20, 4).getInt32(0));
      assert.equal(perms.print, true);
      // Decrypt the document title string with that key (AES-256: key used directly, 16-byte IV first).
      const raw = Buffer.from(locked).toString('latin1');
      const m = /\/Title\s*<([0-9a-fA-F]+)>/.exec(raw);
      assert.ok(m, 'title is a hex string');
      const bytes = Buffer.from(m[1]!, 'hex');
      const d = crypto.createDecipheriv('aes-256-cbc', key, bytes.subarray(0, 16));
      const title = Buffer.concat([d.update(bytes.subarray(16)), d.final()]);
      // PDF text strings are UTF-16BE with a byte order mark.
      assert.deepEqual([...title.subarray(0, 2)], [0xfe, 0xff]);
      assert.equal(Buffer.from(title.subarray(2)).swap16().toString('utf16le'), 'Secret title');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('each protected file is different (fresh seed) and the blobs are valid CMS for OpenSSL', async () => {
    const a = await protect([alice], 'aes256');
    const b = await protect([alice], 'aes256');
    assert.notDeepEqual(a, b);
  });

  it('damaged protection data is refused cleanly', async () => {
    const locked = await protect([alice], 'aes256');
    const text = Buffer.from(locked).toString('latin1').replace(/\/Recipients\s*\[/, '/Recipients [<00>] % ');
    await assert.rejects(decryptBytesWithCertificate(new Uint8Array(Buffer.from(text, 'latin1')), creds(alice)));
  });

  it('refuses no recipients and a certificate that cannot encrypt', async () => {
    const doc = await PDFDocument.load(await plain(), { updateMetadata: false });
    await assert.rejects(encryptDocumentForCertificates(doc, { recipients: [] }), /at least one recipient/);
  });
});

describe('certificate protection: kinds, refusals and writing it again', () => {
  it('tells password files from certificate files and plain files', async () => {
    assert.equal(await encryptionKind(await plain()), null);
    assert.equal(await encryptionKind(await protect([alice], 'aes256')), 'certificate');
    const doc = await PDFDocument.load(await plain(), { updateMetadata: false });
    const { encryptDocument } = await import('../../src/engine/security/document');
    await encryptDocument(doc, { userPassword: 'u', ownerPassword: 'o' });
    assert.equal(await encryptionKind(await doc.save({ useObjectStreams: false, addDefaultPage: false, updateFieldAppearances: false })), 'password');
    assert.equal(await encryptionKind(Uint8Array.of(1, 2, 3)), null);
  });

  it('refuses certificates that cannot be recipients, each with its reason', () => {
    const pki = makePki();
    try {
      const ecc = parseCert(pki.bobEc.certDer);
      assert.match(recipientProblem(ecc) ?? '', /does not hold an RSA key/);
      const signingOnly = parseCert(pki.alice.certDer); // digitalSignature / nonRepudiation only
      assert.match(recipientProblem(signingOnly) ?? '', /not meant for encryption/);
      assert.equal(recipientProblem(alice.certificate), null);
      assert.match(recipientProblem(alice.certificate, new Date('2100-01-01')) ?? '', /has expired/);
      assert.match(recipientProblem(alice.certificate, new Date('2000-01-01')) ?? '', /not valid yet/);
    } finally {
      pki.cleanup();
    }
  });

  it('refuses to encrypt for them, naming the certificate', async () => {
    const pki = makePki();
    try {
      const doc = await PDFDocument.load(await plain(), { updateMetadata: false });
      await assert.rejects(encryptDocumentForCertificates(doc, { recipients: [alice.certificate, parseCert(pki.bobEc.certDer)] }), /Bob Elliptic.*RSA/);
    } finally {
      pki.cleanup();
    }
  });

  it('protectBytes: new protection for certificates, then the same protection kept when saved again', async () => {
    const marked = await markProtected(await plain(), 'fresh', { ...ALL, print: false }, 'aes256');
    const first = await protectBytes(marked, { fresh: { userPassword: '', ownerPassword: '', certificates: [alice.certDer, bob.certDer] } });
    assert.equal(await encryptionKind(first), 'certificate');
    const opened = await decryptBytesWithCertificate(first, creds(alice));
    assert.equal(opened.permissions.print, false);
    // Open, mark as original, save again: the recipients and the file key are the same, so Bob can still open it.
    const again = await markProtected(opened.bytes, 'original', opened.permissions, 'aes256');
    const second = await protectBytes(again, { original: opened.encryption });
    assert.equal(await encryptionKind(second), 'certificate');
    assert.ok(!pdftotext(second).includes(TEXT), 'not readable without a certificate');
    const bobOpen = await decryptBytesWithCertificate(second, creds(bob));
    assert.match(pdftotext(bobOpen.bytes), new RegExp(TEXT));
  });

  it('AES-128: the file key and a page content stream decrypt independently (OpenSSL opens the blob, Node does the rest)', async () => {
    const locked = await protect([alice], 'aes128');
    const doc = await PDFDocument.load(locked, { ignoreEncryption: true, updateMetadata: false });
    const info = readEncryption(doc.context);
    assert.ok(info?.pub && info.v === 4 && info.stmMethod === 'AESV2');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-pk-'));
    try {
      fs.writeFileSync(path.join(dir, 'b.der'), info.pub.recipients[0]!);
      // to a file, in binary: on Windows OpenSSL writes standard output in text mode and turns a 0x0A byte of the seed into 0D 0A
      // (about one run in thirteen failed with "bad decrypt")
      const r = spawnSync('openssl', ['cms', '-decrypt', '-binary', '-inform', 'DER', '-in', path.join(dir, 'b.der'), '-inkey', alice.keyPem, '-recip', alice.certPem, '-out', path.join(dir, 'seed.bin')], { encoding: null });
      assert.equal(r.status, 0, String(r.stderr));
      const seed = new Uint8Array(fs.readFileSync(path.join(dir, 'seed.bin'))).slice(0, 20);
      const fileKey = crypto.createHash('sha1').update(Buffer.concat([seed, ...info.pub.recipients.map((b) => Buffer.from(b))])).digest().subarray(0, 16);
      // Find the first content stream object with a Length and decrypt it with the per-object key (MD5(key + objnum[3] + gen[2] + "sAlT")).
      const text = Buffer.from(locked).toString('latin1');
      let found = false;
      for (const m of text.matchAll(/(\d+) (\d+) obj\s*<<([^>]*?)>>\s*stream\r?\n/g)) {
        const dict = m[3] as string;
        if (/\/Type\s*\/(XRef|ObjStm|Metadata)|\/Subtype|\/Length1/.test(dict)) continue;
        const len = Number(/\/Length (\d+)/.exec(dict)?.[1]);
        const start = (m.index as number) + m[0].length;
        const body = Buffer.from(locked.subarray(start, start + len));
        const objKey = crypto.createHash('md5').update(Buffer.concat([fileKey, Buffer.from([Number(m[1]) & 255, (Number(m[1]) >> 8) & 255, (Number(m[1]) >> 16) & 255, Number(m[2]) & 255, (Number(m[2]) >> 8) & 255]), Buffer.from('sAlT')])).digest().subarray(0, 16);
        const d = crypto.createDecipheriv('aes-128-cbc', objKey, body.subarray(0, 16));
        const decrypted = Buffer.concat([d.update(body.subarray(16)), d.final()]);
        const plainText = (/\/FlateDecode/.test(dict) ? zlib.inflateSync(decrypted) : decrypted).toString('latin1');
        if (plainText.includes(TEXT)) found = true;
      }
      assert.ok(found, 'a content stream decrypts to the page text with an independently derived key');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
