/** CMS enveloped data and RSA key transport, checked against OpenSSL in both directions. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { buildEnvelopedData, openEnvelopedData, parseEnvelopedData } from '../../src/engine/security/enveloped';
import { rsaDecrypt, rsaEncrypt, rsaPrivateKey, rsaPublicKey } from '../../src/engine/security/rsa';
import { cleanup, makeRecipient, type Recipient } from '../support/recipients';

let a: Recipient;
let b: Recipient;
before(() => {
  a = makeRecipient('Alice Recipient');
  b = makeRecipient('Bob Recipient', 3072);
});
after(() => cleanup(a, b));
const content = Uint8Array.from({ length: 24 }, (_, i) => i * 7 + 1);

describe('RSA key transport', () => {
  it('encrypts and decrypts, with keys of 2048 and 3072 bits', () => {
    for (const r of [a, b]) {
      const secret = Uint8Array.from({ length: 32 }, (_, i) => 255 - i);
      const wrapped = rsaEncrypt(rsaPublicKey(r.certificate.spki), secret);
      assert.equal(wrapped.length, rsaPublicKey(r.certificate.spki).size);
      assert.deepEqual(rsaDecrypt(rsaPrivateKey(r.pkcs8), wrapped), secret);
    }
  });
  it('a different key, a damaged block or a wrong length gives null, not a wrong answer', () => {
    const wrapped = rsaEncrypt(rsaPublicKey(a.certificate.spki), content);
    assert.equal(rsaDecrypt(rsaPrivateKey(b.pkcs8), wrapped), null);
    const bad = wrapped.slice();
    bad[10] = (bad[10] ?? 0) ^ 1;
    assert.equal(rsaDecrypt(rsaPrivateKey(a.pkcs8), bad), null);
    assert.equal(rsaDecrypt(rsaPrivateKey(a.pkcs8), wrapped.subarray(1)), null);
  });
  it('OpenSSL decrypts what this writes (raw PKCS#1 v1.5)', () => {
    const wrapped = rsaEncrypt(rsaPublicKey(a.certificate.spki), content);
    fs.writeFileSync(path.join(a.dir, 'w.bin'), wrapped);
    const r = spawnSync('openssl', ['pkeyutl', '-decrypt', '-inkey', a.keyPem, '-in', path.join(a.dir, 'w.bin')]);
    assert.equal(r.status, 0, String(r.stderr));
    assert.deepEqual(new Uint8Array(r.stdout), content);
  });
  it('this decrypts what OpenSSL writes', () => {
    fs.writeFileSync(path.join(a.dir, 'm.bin'), content);
    const r = spawnSync('openssl', ['pkeyutl', '-encrypt', '-pubin', '-inkey', path.join(a.dir, 'pub.pem'), '-in', path.join(a.dir, 'm.bin')]);
    void r;
    const pub = spawnSync('openssl', ['x509', '-in', a.certPem, '-pubkey', '-noout'], { encoding: 'utf8' });
    fs.writeFileSync(path.join(a.dir, 'pub.pem'), pub.stdout);
    const enc = spawnSync('openssl', ['pkeyutl', '-encrypt', '-pubin', '-inkey', path.join(a.dir, 'pub.pem'), '-in', path.join(a.dir, 'm.bin')]);
    assert.equal(enc.status, 0, String(enc.stderr));
    assert.deepEqual(rsaDecrypt(rsaPrivateKey(a.pkcs8), new Uint8Array(enc.stdout)), content);
  });
});

describe('CMS enveloped data', () => {
  for (const cipher of ['aes256', 'aes128'] as const) {
    it(`written here (${cipher}), opened by OpenSSL with the recipient's key`, async () => {
      const blob = await buildEnvelopedData(content, a.certificate, cipher);
      fs.writeFileSync(path.join(a.dir, 'e.der'), blob);
      // to a binary file: OpenSSL's standard output is in text mode on Windows (0x0A becomes 0D 0A)
      const r = spawnSync('openssl', ['cms', '-decrypt', '-binary', '-inform', 'DER', '-in', path.join(a.dir, 'e.der'), '-inkey', a.keyPem, '-recip', a.certPem, '-out', path.join(a.dir, `plain-${cipher}.bin`)]);
      assert.equal(r.status, 0, String(r.stderr));
      assert.deepEqual(new Uint8Array(fs.readFileSync(path.join(a.dir, `plain-${cipher}.bin`))), content);
      // Another recipient's key does not open it.
      const wrong = spawnSync('openssl', ['cms', '-decrypt', '-inform', 'DER', '-in', path.join(a.dir, 'e.der'), '-inkey', b.keyPem, '-recip', b.certPem]);
      assert.notEqual(wrong.status, 0);
    });
  }
  for (const alg of ['-aes-256-cbc', '-aes-128-cbc', '-aes-192-cbc', '-des3'] as const) {
    it(`written by OpenSSL (${alg}), opened here`, async () => {
      fs.writeFileSync(path.join(a.dir, 'm.bin'), content);
      const r = spawnSync('openssl', ['cms', '-encrypt', alg, '-binary', '-outform', 'DER', '-in', path.join(a.dir, 'm.bin'), '-out', path.join(a.dir, 'o.der'), a.certPem], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      const blob = new Uint8Array(fs.readFileSync(path.join(a.dir, 'o.der')));
      assert.deepEqual(await openEnvelopedData(blob, a.certificate, a.pkcs8), content);
      assert.equal(await openEnvelopedData(blob, b.certificate, b.pkcs8), null, 'not a recipient');
    });
  }
  it('OpenSSL enveloped data with two recipients opens for each of them', async () => {
    fs.writeFileSync(path.join(a.dir, 'm.bin'), content);
    const r = spawnSync('openssl', ['cms', '-encrypt', '-aes-256-cbc', '-binary', '-outform', 'DER', '-in', path.join(a.dir, 'm.bin'), '-out', path.join(a.dir, 'two.der'), a.certPem, b.certPem], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const blob = new Uint8Array(fs.readFileSync(path.join(a.dir, 'two.der')));
    assert.equal(parseEnvelopedData(blob).recipients.length, 2);
    assert.deepEqual(await openEnvelopedData(blob, a.certificate, a.pkcs8), content);
    assert.deepEqual(await openEnvelopedData(blob, b.certificate, b.pkcs8), content);
  });
  it('damaged or foreign data is refused cleanly', async () => {
    const blob = await buildEnvelopedData(content, a.certificate);
    assert.throws(() => parseEnvelopedData(blob.subarray(0, 20)));
    assert.throws(() => parseEnvelopedData(Uint8Array.of(1, 2, 3)));
    const damaged = blob.slice();
    damaged[damaged.length - 5] = (damaged[damaged.length - 5] ?? 0) ^ 0xff;
    const out = await openEnvelopedData(damaged, a.certificate, a.pkcs8).catch(() => null);
    assert.ok(out === null || out.length !== content.length || out.some((v, i) => v !== content[i]), 'a damaged blob does not give back the original');
  });
});
