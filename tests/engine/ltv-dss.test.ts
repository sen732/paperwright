/**
 * Long-term validation data (DSS). Five things are kept apart and each is tested apart: the data is embedded, the data is
 * cryptographically checked, the chain is trusted, revocation is established by checked data, and nothing is independently
 * verified inside Paperwright. OpenSSL makes the OCSP responses and CRLs and gives its own verdict on each; pypdf, qpdf and
 * pdfsig read what Paperwright writes.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { addValidationData, sortValidationFiles } from '../../src/engine/signature/ltv-write';
import { parseOcsp } from '../../src/engine/signature/revocation';
import { archivedRevocation, readValidationStore } from '../../src/engine/signature/ltv';
import { verifySignatures, type SignatureReport } from '../../src/engine/signature/inspect';
import { readPkcs12 } from '../../src/engine/signature/pkcs12';
import { ctx as asn1ctx, seq, parseAsn1 } from '../../src/engine/signature/der';
import { signPdf } from '../../src/engine/signature/sign-pdf';
import { crl, makeResponder, ocspResponse, opensslCrlVerdict, opensslOcspVerdict, revoke, rogueOcsp } from '../support/revocation-fixtures';
import { makePki, type Pki } from '../support/signing-fixtures';
import { buildPdf, helvetica } from '../support/text-edit-fixtures';

let pki: Pki;
before(() => {
  pki = makePki();
});
after(() => pki?.cleanup());

const creds = (who: typeof pki.alice) => readPkcs12(who.p12, who.p12Password);
async function signed(who: typeof pki.alice, options: { certify?: 1 | 2 | 3; objectStreams?: boolean } = {}): Promise<Uint8Array> {
  const base = await buildPdf([{ content: 'BT /F1 12 Tf 72 740 Td (Contract) Tj ET', fonts: [helvetica()] }]);
  const file = await (await PDFDocument.load(base)).save({ useObjectStreams: options.objectStreams === true });
  return (await signPdf(file, { credentials: await creds(who), ...(options.certify ? { certify: options.certify } : {}) })).bytes;
}
const report = async (bytes: Uint8Array, index = 0): Promise<SignatureReport> => (await verifySignatures(bytes, { trusted: [pki.caCertDer] }))[index] as SignatureReport;
const same = (a: Uint8Array, b: Uint8Array): boolean => a.length <= b.length && a.every((x, i) => x === b[i]);
function tmp<T>(bytes: Uint8Array, work: (file: string, dir: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-ltv-'));
  try {
    const file = path.join(dir, 'a.pdf');
    fs.writeFileSync(file, bytes);
    return work(file, dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const flip = (bytes: Uint8Array, from: number): Uint8Array => {
  const c = Uint8Array.from(bytes);
  c[from] = (c[from] as number) ^ 0x55;
  return c;
};

describe('a signed file with no validation data', () => {
  it('says nothing is embedded, nothing checked, and revocation not checked', async () => {
    const r = await report(await signed(pki.alice));
    assert.equal(r.revocation, 'not-checked');
    assert.equal(r.validation?.embedded.present, false);
    assert.equal(r.validation?.embedded.ocsps, 0);
    assert.equal(r.validation?.dataChecked.ocsp.total, 0);
    assert.equal(r.validation?.independentlyVerified, false);
    assert.equal(r.trust, 'trusted');
    assert.match(r.summary, /Revocation was not checked/);
  });
});

describe('embedding and checking an OCSP response', () => {
  it('good response: embedded, checked, revocation good, trust untouched, earlier bytes unchanged, signature intact', async () => {
    const original = await signed(pki.alice);
    const response = ocspResponse(pki, 'alice.pem');
    assert.deepEqual(opensslOcspVerdict(pki, response, 'alice.pem').status, 'good'); // the independent oracle agrees
    assert.equal(opensslOcspVerdict(pki, response, 'alice.pem').verified, true);
    const added = await addValidationData(original, { ocsps: [response] });
    assert.ok(same(original, added.bytes), 'an incremental update: the original bytes are untouched');
    assert.equal(added.added.ocsps, 1);
    const r = await report(added.bytes);
    assert.equal(r.integrity, true);
    assert.equal(r.coversWholeFile, false);
    assert.equal(r.laterChanges, 'validation-data');
    assert.equal(r.verdict, 'valid');
    assert.equal(r.revocation, 'good');
    assert.equal(r.validation?.embedded.present, true);
    assert.equal(r.validation?.embedded.ocsps, 1);
    assert.equal(r.validation?.embedded.vriEntry, true);
    assert.equal(r.validation?.embedded.addedAfterSigning, true);
    assert.deepEqual(r.validation?.dataChecked.ocsp, { total: 1, verified: 1 });
    assert.equal(r.validation?.independentlyVerified, false);
    assert.match(r.summary, /not revoked/);
  });

  it('good revocation data does not make an untrusted signer trusted', async () => {
    const original = await signed(pki.alice);
    const added = await addValidationData(original, { ocsps: [ocspResponse(pki, 'alice.pem')] });
    const r = (await verifySignatures(added.bytes, { trusted: [] }))[0] as SignatureReport; // the reader trusts nobody
    assert.equal(r.revocation, 'good');
    assert.notEqual(r.trust, 'trusted');
    assert.equal(r.verdict, 'valid-untrusted');
    assert.ok(r.validation?.notes.some((n) => /not against a trusted root/.test(n)));
  });

  it('revoked response: revocation is revoked and the summary says so', async () => {
    // Carol's certificate is revoked in the shared CA database; other tests use other identities.
    revoke(pki, 'carol.pem', 'int');
    const bytes = await signed(pki.viaIntermediate);
    const response = ocspResponse(pki, 'carol.pem', { issuer: 'int' });
    assert.equal(opensslOcspVerdict(pki, response, 'carol.pem', 'int', ['-CAfile', 'int.pem']).status, 'revoked');
    const int = pki.intermediateDer;
    const added = await addValidationData(bytes, { ocsps: [response], certificates: [int] });
    const r = await report(added.bytes);
    assert.equal(r.revocation, 'revoked');
    assert.ok(r.validation?.coverage.some((c) => c.finding?.status === 'revoked'));
  });

  it('a response signed by a look-alike authority is embedded but NOT checked: revocation is inconclusive, never good', async () => {
    const original = await signed(pki.bobEc);
    const forged = rogueOcsp(pki, 'bob.pem');
    const added = await addValidationData(original, { ocsps: [forged] });
    const r = await report(added.bytes);
    assert.equal(r.validation?.embedded.ocsps, 1);
    assert.equal(r.validation?.dataChecked.ocsp.verified, 0);
    assert.equal(r.revocation, 'inconclusive');
  });

  it('a response with a damaged signature is not checked', async () => {
    const original = await signed(pki.alice);
    const good = ocspResponse(pki, 'alice.pem');
    const tbs = parseOcsp(good).tbs as Uint8Array;
    const at = Buffer.from(good).indexOf(Buffer.from(tbs));
    const bad = flip(good, at + tbs.length - 12); // inside the signed part (the update times)
    const text = (await addValidationData(original, { ocsps: [bad] }).catch((e: Error) => e)) as Error | Awaited<ReturnType<typeof addValidationData>>;
    if (text instanceof Error) return; // refused as unreadable: also fine
    const r = await report(text.bytes);
    assert.notEqual(r.revocation, 'good');
  });

  it('a response about another certificate does not cover this one', async () => {
    const original = await signed(pki.alice);
    const other = ocspResponse(pki, 'bob.pem');
    const added = await addValidationData(original, { ocsps: [other] });
    const r = await report(added.bytes);
    assert.equal(r.revocation, 'inconclusive');
    assert.ok(r.validation?.notes.some((n) => /No revocation data covers/.test(n)));
  });

  it('a response made before the signing time cannot show the certificate was valid when signing', async () => {
    const stale = ocspResponse(pki, 'alice.pem');
    await new Promise((r) => setTimeout(r, 2200));
    const original = await signed(pki.alice);
    const added = await addValidationData(original, { ocsps: [stale] });
    const r = await report(added.bytes);
    assert.equal(r.revocation, 'inconclusive');
    assert.ok(r.validation?.coverage.some((c) => /older than the signing time/.test(c.finding?.problem ?? '')));
  });

  it('a delegated responder needs the OCSP-signing usage', async () => {
    const original = await signed(pki.alice);
    const withUsage = makeResponder(pki, 'resp-ok', true);
    const without = makeResponder(pki, 'resp-bad', false);
    const ok = await addValidationData(original, { ocsps: [ocspResponse(pki, 'alice.pem', { responder: withUsage })] });
    assert.equal((await report(ok.bytes)).revocation, 'good');
    assert.equal(opensslOcspVerdict(pki, ocspResponse(pki, 'alice.pem', { responder: withUsage }), 'alice.pem').verified, true);
    const bad = await addValidationData(original, { ocsps: [ocspResponse(pki, 'alice.pem', { responder: without })] });
    const r = await report(bad.bytes);
    assert.equal(r.revocation, 'inconclusive');
    assert.ok(r.validation?.coverage.some((c) => /not authorised to sign OCSP/.test(c.finding?.problem ?? '')) || r.validation?.dataChecked.ocsp.verified === 0);
  });
});

describe('embedding and checking a CRL', () => {
  it('a CRL that does not list the certificate says good, once its signature checks', async () => {
    const original = await signed(pki.alice);
    const list = crl(pki);
    assert.equal(opensslCrlVerdict(pki, list).verified, true);
    const added = await addValidationData(original, { crls: [list] });
    const r = await report(added.bytes);
    assert.deepEqual(r.validation?.dataChecked.crl, { total: 1, verified: 1 });
    assert.equal(r.revocation, 'good');
    assert.equal(r.validation?.coverage[0]?.finding?.source, 'crl');
  });

  it('a CRL that lists the certificate says revoked', async () => {
    const original = await signed(pki.alice);
    revoke(pki, 'alice.pem');
    const list = crl(pki);
    const added = await addValidationData(original, { crls: [list] });
    const r = await report(added.bytes);
    assert.equal(r.revocation, 'revoked');
  });

  it('a damaged CRL is not trusted', async () => {
    const original = await signed(pki.bobEc);
    const list = crl(pki);
    const bad = flip(list, list.length - 10);
    const added = await addValidationData(original, { crls: [bad] });
    const r = await report(added.bytes);
    assert.notEqual(r.revocation, 'good');
    assert.equal(r.validation?.dataChecked.crl.verified, 0);
  });
});

describe('writing the document security store', () => {
  it('is read by pypdf, passes qpdf --check and keeps pdfsig satisfied', async () => {
    const original = await signed(pki.bobEc);
    const added = await addValidationData(original, { ocsps: [ocspResponse(pki, 'bob.pem')], crls: [crl(pki)] });
    tmp(added.bytes, (file) => {
      const py = spawnSync('python3', ['-c', `
import sys
from pypdf import PdfReader
r = PdfReader(sys.argv[1])
dss = r.trailer['/Root']['/DSS']
print(len(dss.get('/OCSPs', [])), len(dss.get('/CRLs', [])), len(dss.get('/Certs', [])), len(dss['/VRI']))
d = dss['/OCSPs'][0].get_object().get_data()
print(d[:2].hex())
`, file], { encoding: 'utf8' });
      assert.equal(py.status, 0, py.stderr);
      const [counts, head] = py.stdout.trim().split('\n') as [string, string];
      const [o, c, certs, vri] = counts.split(' ').map(Number) as [number, number, number, number];
      assert.equal(o, 1);
      assert.equal(c, 1);
      assert.ok(certs >= 1);
      assert.equal(vri, 1);
      assert.equal(head, '3082'); // DER sequence
      const q = spawnSync('qpdf', ['--check', file], { encoding: 'utf8' });
      assert.equal(q.status === 0 || q.status === 3, true, q.stdout + q.stderr);
      assert.match(q.stdout, /No syntax or stream encoding errors found/);
      const s = spawnSync('pdfsig', [file], { encoding: 'utf8' });
      assert.match(s.stdout + s.stderr, /Signature Validation: Signature is Valid|Signature is Valid/);
    });
  });

  it('adds to an existing store without duplicating, and keeps a VRI entry per signature', async () => {
    const original = await signed(pki.bobEc);
    const response = ocspResponse(pki, 'bob.pem');
    const first = await addValidationData(original, { ocsps: [response] });
    const certsBefore = (await readValidationStore(first.bytes)).certs.length;
    const second = await addValidationData(first.bytes, { crls: [crl(pki)] });
    assert.ok(same(first.bytes, second.bytes));
    const store = await readValidationStore(second.bytes);
    assert.equal(store.ocsps.length, 1);
    assert.equal(store.crls.length, 1);
    assert.equal(store.certs.length, certsBefore);
    assert.equal(store.vri.size, 1);
    const entry = [...store.vri.values()][0];
    assert.equal(entry?.ocsps.length, 1);
    assert.equal(entry?.crls.length, 1);
    await assert.rejects(addValidationData(second.bytes, { ocsps: [response] }), /already in the document/);
  });

  it('works on files whose cross-reference is a stream', async () => {
    const original = await signed(pki.bobEc, { objectStreams: true });
    const added = await addValidationData(original, { ocsps: [ocspResponse(pki, 'bob.pem')] });
    assert.ok(same(original, added.bytes));
    assert.equal((await readValidationStore(added.bytes)).ocsps.length, 1);
    assert.equal((await report(added.bytes)).integrity, true);
    tmp(added.bytes, (file) => assert.equal(spawnSync('qpdf', ['--check', file]).status === 0, true));
  });

  it('two signatures: each gets its own entry; the first stays valid', async () => {
    const first = await signed(pki.alice);
    const both = (await signPdf(first, { credentials: await creds(pki.bobEc) })).bytes;
    const added = await addValidationData(both, { ocsps: [ocspResponse(pki, 'bob.pem')] });
    const store = await readValidationStore(added.bytes);
    assert.equal(store.vri.size, 2);
    const reports = await verifySignatures(added.bytes, { trusted: [pki.caCertDer] });
    assert.ok(reports.every((r) => r.integrity));
    const only = await addValidationData(both, { ocsps: [ocspResponse(pki, 'bob.pem')], fieldName: reports[1]?.fieldName as string });
    assert.equal((await readValidationStore(only.bytes)).vri.size, 1);
  });

  it('a certified document stays within its permissions when only validation data is added', async () => {
    const original = await signed(pki.bobEc, { certify: 1 });
    const added = await addValidationData(original, { ocsps: [ocspResponse(pki, 'bob.pem')] });
    const r = await report(added.bytes);
    assert.equal(r.docMdp?.level, 1);
    assert.equal(r.docMdp?.status, 'respected');
    assert.equal(r.verdict, 'valid');
  });

  it('refuses unsigned files, unreadable data, unsuccessful responses and encrypted files', async () => {
    const plain = await (await PDFDocument.load(await buildPdf([{ content: 'BT /F1 12 Tf 72 740 Td (x) Tj ET', fonts: [helvetica()] }]))).save();
    await assert.rejects(addValidationData(plain, { certificates: [pki.alice.certDer] }), /no signature/);
    const original = await signed(pki.bobEc);
    await assert.rejects(addValidationData(original, { certificates: [Uint8Array.of(1, 2, 3)] }), /not a readable X.509/);
    await assert.rejects(addValidationData(original, { ocsps: [Uint8Array.of(0x30, 3, 0x0a, 1, 3)] }), /not a usable response/);
    await assert.rejects(addValidationData(original, { crls: [Uint8Array.of(1, 2, 3)] }), /not readable/);
    await assert.rejects(addValidationData(original, { includeSignatureCertificates: false }), /no validation data/i);
    await assert.rejects(addValidationData(original, { certificates: [pki.alice.certDer], fieldName: 'nope' }), /no signed signature/);
  });
});

describe('revocation data inside the signature', () => {
  it('reads Adobe-style archived OCSP responses and CRLs', () => {
    const response = ocspResponse(pki, 'bob.pem');
    const list = crl(pki);
    const attr = seq(asn1ctx(0, seq(list)), asn1ctx(1, seq(response)));
    const got = archivedRevocation(parseAsn1(attr));
    assert.equal(got.crls.length, 1);
    assert.equal(got.ocsps.length, 1);
    assert.deepEqual(Array.from(got.ocsps[0] as Uint8Array), Array.from(response));
  });
});

describe('sorting chosen files', () => {
  it('tells certificates, OCSP responses and CRLs apart, in DER or PEM, and counts the rest', () => {
    const pem = (label: string, der: Uint8Array): Uint8Array => new TextEncoder().encode(`-----BEGIN ${label}-----\n${Buffer.from(der).toString('base64')}\n-----END ${label}-----\n`);
    const sorted = sortValidationFiles([pki.alice.certDer, pem('CERTIFICATE', pki.caCertDer), ocspResponse(pki, 'bob.pem'), crl(pki), pem('X509 CRL', crl(pki)), Uint8Array.of(1, 2, 3)]);
    assert.equal(sorted.certificates.length, 2);
    assert.equal(sorted.ocsps.length, 1);
    assert.equal(sorted.crls.length, 2);
    assert.equal(sorted.unrecognised, 1);
  });
});
