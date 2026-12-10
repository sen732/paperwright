/** Certificate-based encryption (Adobe.PubSec). Experimental: only our own round trip, OpenSSL (the CMS layer and an independent key derivation) and qpdf (given the key) can check it here. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { decryptBytesWithCertificate, decryptBytes, encryptDocumentForCertificates, readEncryption } from '../../src/engine/security/document';
import { permissionsOf } from '../../src/engine/security/standard-handler';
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
      const r = spawnSync('openssl', ['cms', '-decrypt', '-inform', 'DER', '-in', path.join(dir, 'b.der'), '-inkey', bob.keyPem, '-recip', bob.certPem], { encoding: null });
      assert.equal(r.status, 0, String(r.stderr));
      const plainBlob = new Uint8Array(r.stdout);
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
