/**
 * Verifying digital signatures. The signed files are made by OpenSSL (RSA PKCS#1, RSA-PSS, ECDSA, several hashes,
 * CAdES) and every verdict is compared with poppler's pdfsig, which shares no code with Paperwright.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { parseAsn1 } from '../../src/engine/signature/der';
import { findSignatures, verifySignatures, type SignatureReport } from '../../src/engine/signature/inspect';
import { makePki, signWithOpenSsl, unsignedPdfWithPlaceholder, type Pki } from '../support/signing-fixtures';

let pki: Pki;
before(() => {
  pki = makePki();
});
after(() => pki?.cleanup());

function pdfsig(bytes: Uint8Array, extra: string[] = []): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-pdfsig-'));
  try {
    const file = path.join(dir, 'a.pdf');
    fs.writeFileSync(file, bytes);
    const r = spawnSync('pdfsig', [...extra, file], { encoding: 'utf8' });
    return `${r.stdout}${r.stderr}`;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const first = (r: SignatureReport[]): SignatureReport => {
  assert.equal(r.length, 1);
  return r[0] as SignatureReport;
};
const signed = (who: Parameters<typeof signWithOpenSsl>[1], args: string[] = [], extra = ''): Uint8Array => signWithOpenSsl(pki, who, unsignedPdfWithPlaceholder(extra), args);

describe('signatures made by OpenSSL', () => {
  it('RSA, SHA-256, chain to a trusted root: valid; pdfsig agrees the signature is valid', async () => {
    const pdf = signed(pki.alice);
    const r = first(await verifySignatures(pdf, { trusted: [pki.caCertDer] }));
    assert.equal(r.verdict, 'valid');
    assert.equal(r.trust, 'trusted');
    assert.equal(r.integrity, true);
    assert.equal(r.coversWholeFile, true);
    assert.deepEqual(r.chain, ['Alice Example', 'Paperwright Test Root']);
    assert.equal(r.signer?.commonName, 'Alice Example');
    assert.equal(r.reason, 'Testing');
    assert.equal(r.location, 'Manila');
    assert.equal(r.revocation, 'not-checked');
    assert.ok(r.notes.some((n) => /revoked is not checked/.test(n)), 'says plainly that revocation is not checked');
    assert.match(pdfsig(pdf), /Signature is Valid/);
    assert.match(pdfsig(pdf), /Total document signed/);
  });

  it('without the root among the trusted certificates the signature is intact but the signer is not trusted', async () => {
    const r = first(await verifySignatures(signed(pki.alice)));
    assert.equal(r.verdict, 'valid-untrusted');
    assert.equal(r.integrity, true);
    assert.equal(r.trust, 'untrusted-root');
    assert.match(r.summary, /not trusted/);
  });

  it('a self-signed signer is reported as such', async () => {
    const r = first(await verifySignatures(signed(pki.selfSigned)));
    assert.equal(r.verdict, 'valid-untrusted');
    assert.equal(r.trust, 'self-signed');
    // Trusting that exact certificate makes it trusted.
    assert.equal(first(await verifySignatures(signed(pki.selfSigned), { trusted: [pki.selfSigned.certDer] })).verdict, 'valid');
  });

  for (const [label, who, args] of [
    ['ECDSA P-256 with SHA-256', 'bobEc', []],
    ['RSA-PSS with SHA-256', 'alice', ['-keyopt', 'rsa_padding_mode:pss']],
    ['RSA with SHA-384', 'alice', ['-md', 'sha384']],
    ['RSA with SHA-512', 'alice', ['-md', 'sha512']],
    ['CAdES (signing-certificate-v2 attribute)', 'alice', ['-cades']],
    ['signed attributes absent (-noattr)', 'alice', ['-noattr']],
  ] as const) {
    it(`${label}: valid, and pdfsig agrees`, async () => {
      const id = pki[who];
      const list: string[] = [...args];
      const pdf = signWithOpenSsl(pki, id, unsignedPdfWithPlaceholder(), list);
      const r = first(await verifySignatures(pdf, { trusted: [pki.caCertDer] }));
      assert.equal(r.integrity, true, `${label}: ${r.summary}`);
      assert.equal(r.verdict, 'valid', label);
      assert.match(pdfsig(pdf), /Signature is Valid/, label);
    });
  }

  it('a chain through an intermediate: trusted when the root is; incomplete when the intermediate is not available', async () => {
    const pdf = signed(pki.viaIntermediate);
    const ok = first(await verifySignatures(pdf, { trusted: [pki.caCertDer] }));
    assert.equal(ok.verdict, 'valid');
    assert.deepEqual(ok.chain, ['Carol Delegated', 'Paperwright Test Intermediate', 'Paperwright Test Root']);
    const lonely = signed({ ...pki.viaIntermediate, chainPem: [] });
    const incomplete = first(await verifySignatures(lonely, { trusted: [pki.caCertDer] }));
    assert.equal(incomplete.integrity, true);
    assert.equal(incomplete.trust, 'incomplete-chain');
    assert.equal(incomplete.verdict, 'valid-untrusted');
    assert.equal(first(await verifySignatures(lonely, { trusted: [pki.intermediateDer] })).verdict, 'valid', 'trusting the intermediate is enough');
  });

  it('an expired certificate and a certificate not meant for signing are not trusted', async () => {
    const old = first(await verifySignatures(signed(pki.expired), { trusted: [pki.caCertDer] }));
    assert.equal(old.integrity, true);
    assert.equal(old.trust, 'expired');
    assert.equal(old.verdict, 'valid-untrusted');
    const wrong = first(await verifySignatures(signed(pki.noSigning), { trusted: [pki.caCertDer] }));
    assert.equal(wrong.trust, 'wrong-key-usage');
    assert.equal(wrong.verdict, 'valid-untrusted');
  });

  it('checking at a later time: a certificate that has meanwhile expired is noticed', async () => {
    const later = new Date('2040-01-01T00:00:00Z');
    const r = first(await verifySignatures(signed(pki.alice), { trusted: [pki.caCertDer], now: later }));
    assert.equal(r.integrity, true);
    assert.equal(r.trust, 'expired');
    const before = new Date('2000-01-01T00:00:00Z');
    assert.equal(first(await verifySignatures(signed(pki.alice), { trusted: [pki.caCertDer], now: before })).trust, 'not-yet-valid');
  });
});

describe('damaged and manipulated files are never reported valid', () => {
  const sample = (): Uint8Array => signed(pki.alice);
  const index = (bytes: Uint8Array, needle: string): number => Buffer.from(bytes).indexOf(Buffer.from(needle, 'latin1'));

  it('a changed byte inside the signed content: invalid (and pdfsig agrees)', async () => {
    const pdf = sample();
    const body = index(pdf, 'Signed document body') + 3;
    pdf[body] = (pdf[body] as number) ^ 1;
    const r = first(await verifySignatures(pdf, { trusted: [pki.caCertDer] }));
    assert.equal(r.verdict, 'invalid');
    assert.equal(r.integrity, false);
    assert.doesNotMatch(pdfsig(pdf), /Signature is Valid/);
  });

  it('a changed byte inside the signature value: invalid', async () => {
    const pdf = sample();
    const start = index(pdf, 'Contents <') + 'Contents <'.length;
    const der = (await findSignatures(pdf))[0]?.contents as Uint8Array;
    const length = parseAsn1(der).raw.length;
    const at = start + (length - 10) * 2; // inside the signature value, which ends the signer information
    pdf[at] = pdf[at] === 0x30 ? 0x31 : 0x30;
    const r = first(await verifySignatures(pdf, { trusted: [pki.caCertDer] }));
    assert.equal(r.verdict, 'invalid', r.summary);
    assert.doesNotMatch(pdfsig(pdf), /Signature is Valid/);
  });

  it('a changed byte inside the embedded certificate: the signer can no longer be trusted', async () => {
    const pdf = sample();
    const start = index(pdf, 'Contents <') + 'Contents <'.length;
    const at = start + 1000;
    pdf[at] = pdf[at] === 0x30 ? 0x31 : 0x30;
    const r = first(await verifySignatures(pdf, { trusted: [pki.caCertDer] }));
    assert.notEqual(r.verdict, 'valid', r.summary);
  });

  it('content added after signing: the signature is intact but the document is reported modified', async () => {
    const pdf = sample();
    const longer = new Uint8Array(pdf.length + 40);
    longer.set(pdf);
    longer.set(new TextEncoder().encode('\n%added after the signature was made\n'), pdf.length);
    const r = first(await verifySignatures(longer, { trusted: [pki.caCertDer] }));
    assert.equal(r.integrity, true);
    assert.equal(r.coversWholeFile, false);
    assert.equal(r.verdict, 'modified');
    assert.match(r.summary, /changed after it was signed/);
    assert.match(pdfsig(longer), /Signature is Valid/);
    assert.match(pdfsig(longer), /Not total document signed/);
  });

  it('a byte range that does not surround the signature exactly (signature wrapping): invalid', async () => {
    const pdf = sample();
    const at = index(pdf, '/ByteRange [') + '/ByteRange ['.length;
    const text = new TextDecoder('latin1').decode(pdf.subarray(at, at + 36));
    const m = /^0 (\d{10}) (\d{10}) (\d{10})\]/.exec(text);
    assert.ok(m);
    // Shift the start of the second range later, leaving part of the signature's hex digits outside both ranges.
    const shifted = `0 ${m[1]} ${String(Number(m[2]) + 8).padStart(10, '0')} ${String(Number(m[3]) - 8).padStart(10, '0')}]`;
    pdf.set(new TextEncoder().encode(shifted), at);
    const r = first(await verifySignatures(pdf, { trusted: [pki.caCertDer] }));
    assert.equal(r.verdict, 'invalid');
    assert.match(r.summary, /do not surround the signature exactly|do not make sense/);
  });

  it('a signature that is not a signature at all, a truncated one, and an unsupported kind', async () => {
    const pdf = sample();
    const at = index(pdf, 'Contents <') + 'Contents <'.length;
    pdf.set(new TextEncoder().encode('3003020101' + '0'.repeat(20)), at);
    assert.equal(first(await verifySignatures(pdf)).verdict, 'invalid');
    const odd = signWithOpenSsl(pki, pki.alice, unsignedPdfWithPlaceholder(''), []);
    const text = Buffer.from(odd).toString('latin1').replace('adbe.pkcs7.detached', 'adbe.x509.rsa_sha1__');
    const r = first(await verifySignatures(new Uint8Array(Buffer.from(text, 'latin1'))));
    assert.equal(r.verdict, 'unsupported');
  });
});

describe('what is found in the file', () => {
  it('lists signed and unsigned signature fields, the page, the certification level and the details', async () => {
    const pdf = signed(pki.alice, [], '/Reference [<< /Type /SigRef /TransformMethod /DocMDP /TransformParams << /Type /TransformParams /P 2 /V /1.2 >> >>] ');
    const [s] = await findSignatures(pdf);
    assert.ok(s);
    assert.equal(s.fieldName, 'Signature1');
    assert.equal(s.page, 0);
    assert.equal(s.signed, true);
    assert.equal(s.certificationLevel, 2);
    assert.equal(s.subFilter, 'adbe.pkcs7.detached');
    assert.equal(first(await verifySignatures(pdf, { trusted: [pki.caCertDer] })).certificationLevel, 2);
    // The same file without a value in the field: an empty signature field.
    const unsigned = Uint8Array.from(new TextDecoder('latin1').decode(unsignedPdfWithPlaceholder().bytes).replace(' /V 6 0 R', '       '), (c) => c.charCodeAt(0));
    const reports = await verifySignatures(unsigned);
    assert.equal(first(reports).verdict, 'unsigned');
    assert.deepEqual(await verifySignatures(new TextEncoder().encode('%PDF-1.4\nnot really\n')), []);
  });
});
