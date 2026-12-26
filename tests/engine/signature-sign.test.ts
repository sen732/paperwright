/**
 * Signing. Everything Paperwright signs is checked by software that shares no code with it: pdfsig (poppler), OpenSSL
 * (the CMS structure itself) and qpdf (the file structure). Existing bytes are never rewritten, so earlier signatures
 * survive; later changes are classified.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { PDFDocument, degrees } from 'pdf-lib';
import { encryptDocument } from '../../src/engine/security/document';
import { findSignatures, verifySignatures, type SignatureReport } from '../../src/engine/signature/inspect';
import { readCredentials, readPkcs12 } from '../../src/engine/signature/pkcs12';
import { signPdf } from '../../src/engine/signature/sign-pdf';
import { makePki, unsignedPdfWithPlaceholder, type Identity, type Pki } from '../support/signing-fixtures';

let pki: Pki;
before(() => {
  pki = makePki();
});
after(() => pki?.cleanup());

async function base(streams = false, pages = 1): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) doc.addPage([612, 792]).drawText(`Contract page ${i + 1}`, { x: 72, y: 700 });
  return doc.save({ useObjectStreams: streams });
}
const creds = (who: Identity) => readPkcs12(who.p12, who.p12Password);
function withFile<T>(bytes: Uint8Array, work: (file: string, dir: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-signed-'));
  try {
    const file = path.join(dir, 'a.pdf');
    fs.writeFileSync(file, bytes);
    return work(file, dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const run = (cmd: string, args: string[], bytes: Uint8Array) => withFile(bytes, (f) => spawnSync(cmd, args.map((a) => (a === '@' ? f : a)), { encoding: 'utf8' }));
const pdfsig = (bytes: Uint8Array): string => {
  const r = run('pdfsig', ['@'], bytes);
  return `${r.stdout}${r.stderr}`;
};
const trusted = (): { trusted: Uint8Array[] } => ({ trusted: [pki.caCertDer] });

/**
 * The signature without the zeros that fill its reserved space. Its own DER length says where it ends: one signature in
 * 256 ends in a zero byte itself, so cutting every zero at the end would damage it.
 */
function withoutPadding(padded: Buffer): Buffer {
  const first = padded[1] as number;
  if (first < 0x80) return padded.subarray(0, 2 + first);
  const count = first & 0x7f;
  const end = 2 + count + padded.readUIntBE(2, count);
  assert.ok(padded.subarray(end).every((b) => b === 0), 'only zeros follow the signature');
  return padded.subarray(0, end);
}

/** OpenSSL's own check of the CMS inside the signature against the signed bytes. */
function opensslVerifies(bytes: Uint8Array, caPem: string): string {
  return withFile(bytes, (file, dir) => {
    const text = new TextDecoder('latin1').decode(bytes);
    const m = /\/ByteRange\s*\[(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\]/.exec(text) as RegExpExecArray;
    const [a, b, c, d] = m.slice(1).map(Number) as [number, number, number, number];
    const signed = Buffer.concat([Buffer.from(bytes.subarray(a, a + b)), Buffer.from(bytes.subarray(c, c + d))]);
    const hex = /<([0-9a-fA-F]+)>/.exec(text.slice(a + b, c)) as RegExpExecArray;
    fs.writeFileSync(path.join(dir, 'sig.der'), withoutPadding(Buffer.from(hex[1] as string, 'hex')));
    fs.writeFileSync(path.join(dir, 'signed.bin'), signed);
    fs.writeFileSync(path.join(dir, 'ca.pem'), caPem);
    void file;
    const r = spawnSync('openssl', ['cms', '-verify', '-inform', 'DER', '-in', 'sig.der', '-content', 'signed.bin', '-binary', '-CAfile', 'ca.pem', '-purpose', 'any', '-out', 'verified.bin'], { cwd: dir, encoding: 'utf8' });
    return `${r.status}:${r.stderr}`;
  });
}

describe('signing with Paperwright', () => {
  for (const [label, streams] of [['classic cross-reference table', false], ['cross-reference stream (object streams)', true]] as const) {
    it(`${label}: valid for Paperwright, pdfsig, OpenSSL and qpdf; the original bytes are untouched`, async () => {
      const original = await base(streams, 2);
      const { bytes, report } = await signPdf(original, { credentials: await creds(pki.alice), pageIndex: 1, rect: [50, 600, 320, 700], reason: 'I approve', location: 'Manila', contact: 'alice@example.test' });
      assert.deepEqual(bytes.subarray(0, original.length), original, 'an incremental update: not one original byte changed');
      assert.equal(report.integrity, true);
      assert.equal(report.coversWholeFile, true);
      const [found] = await findSignatures(bytes);
      assert.equal(found?.page, 1);
      assert.equal(found?.reason, 'I approve');
      assert.equal(found?.location, 'Manila');
      assert.equal(found?.contactInfo, 'alice@example.test');
      const checked = (await verifySignatures(bytes, trusted()))[0] as SignatureReport;
      assert.equal(checked.verdict, 'valid');
      assert.deepEqual(checked.chain, ['Alice Example', 'Paperwright Test Root']);
      const sig = pdfsig(bytes);
      assert.match(sig, /Signature is Valid/);
      assert.match(sig, /Total document signed/);
      assert.match(sig, /Signer Certificate Common Name: Alice Example/);
      assert.equal(opensslVerifies(bytes, pki.caCertPem).split(':')[0], '0', opensslVerifies(bytes, pki.caCertPem));
      const check = run('qpdf', ['--check', '@'], bytes);
      assert.match(`${check.stdout}${check.stderr}`, /No syntax or stream encoding errors/);
      assert.equal(run('pdfinfo', ['@'], bytes).stdout.match(/Pages:\s+(\d+)/)?.[1], '2');
      assert.match(run('pdftotext', ['@', '-'], bytes).stdout, /Contract page 1/);
    });
  }

  for (const [label, who, opts] of [
    ['an ECDSA P-256 key', 'bobEc', {}],
    ['a certificate chain through an intermediate', 'viaIntermediate', {}],
    ['SHA-384', 'alice', { hash: 'SHA-384' as const }],
    ['SHA-512', 'alice', { hash: 'SHA-512' as const }],
    ['CAdES (PAdES-style)', 'alice', { cades: true }],
    ['a self-signed certificate', 'selfSigned', {}],
  ] as const) {
    it(`${label}: pdfsig and OpenSSL agree the signature is good`, async () => {
      const { bytes } = await signPdf(await base(), { credentials: await creds(pki[who]), ...opts });
      assert.match(pdfsig(bytes), /Signature is Valid/, label);
      const ca = who === 'selfSigned' ? pki.selfSigned.certPem : pki.caCertPem;
      assert.equal(opensslVerifies(bytes, ca).split(':')[0], '0', `${label}: ${opensslVerifies(bytes, ca)}`);
      const r = (await verifySignatures(bytes, trusted()))[0] as SignatureReport;
      assert.equal(r.integrity, true);
      if (opts && 'cades' in opts) assert.equal(r.subFilter, 'ETSI.CAdES.detached');
    });
  }

  it('a signature whose own last byte is zero is written whole', async () => {
    const credentials = await creds(pki.alice);
    const original = await base();
    for (let i = 0; i < 5000; i++) {
      const { bytes } = await signPdf(original, { credentials, reason: `try ${i}` });
      const hex = /\/Contents\s*<([0-9a-fA-F]+)>/.exec(new TextDecoder('latin1').decode(bytes)) as RegExpExecArray;
      if (withoutPadding(Buffer.from(hex[1] as string, 'hex')).at(-1) !== 0) continue;
      assert.equal(opensslVerifies(bytes, pki.caCertPem).split(':')[0], '0', opensslVerifies(bytes, pki.caCertPem));
      assert.match(pdfsig(bytes), /Signature is Valid/);
      return;
    }
    assert.fail('no signature ended in a zero byte in 5000 tries');
  });

  it('an invisible signature adds no visible mark; a visible one does (pages rendered by poppler differ)', async () => {
    const original = await base();
    const render = (b: Uint8Array): string =>
      withFile(b, (file, dir) => {
        spawnSync('pdftoppm', ['-r', '50', file, path.join(dir, 'out')]);
        return fs.readFileSync(path.join(dir, fs.readdirSync(dir).find((n) => n.endsWith('.ppm')) as string)).toString('base64');
      });
    const plain = render(original);
    const invisible = await signPdf(original, { credentials: await creds(pki.alice) });
    const visible = await signPdf(original, { credentials: await creds(pki.alice), rect: [50, 600, 320, 700], reason: 'Visible' });
    assert.equal(render(invisible.bytes), plain, 'an invisible signature changes nothing on the page');
    assert.notEqual(render(visible.bytes), plain, 'a visible signature draws its box');
    assert.match(pdfsig(invisible.bytes), /Signature is Valid/);
  });

  it('two signatures: the first stays valid after the second is added, and neither is reported as modified', async () => {
    const first = await signPdf(await base(), { credentials: await creds(pki.alice), reason: 'first' });
    const second = await signPdf(first.bytes, { credentials: await creds(pki.bobEc), reason: 'second', rect: [50, 500, 300, 560] });
    assert.deepEqual(second.bytes.subarray(0, first.bytes.length), first.bytes, 'the first signed file is the start of the second');
    const reports = await verifySignatures(second.bytes, trusted());
    assert.equal(reports.length, 2);
    for (const r of reports) {
      assert.equal(r.integrity, true, r.fieldName);
      assert.equal(r.verdict, 'valid', `${r.fieldName}: ${r.summary}`);
    }
    assert.equal(reports[0]?.coversWholeFile, false, 'the first signature predates the second');
    assert.equal(reports[0]?.laterChanges, 'signatures-only');
    const out = pdfsig(second.bytes);
    assert.equal((out.match(/Signature is Valid/g) ?? []).length, 2, out);
    // Anything else added after a signature is flagged.
    const tampered = await PDFDocument.load(first.bytes);
    void tampered;
  });

  it('a change that is not a signature, made after signing, is reported', async () => {
    const signed = await signPdf(await base(), { credentials: await creds(pki.alice) });
    // An incremental update by another tool: qpdf rewrites; so append a tiny real update by hand: a changed page.
    const text = new TextDecoder('latin1').decode(signed.bytes);
    const pageNum = Number(/(\d+) 0 obj\s*<<[^>]*\/Type\s*\/Page\b/.exec(text)?.[1]);
    assert.ok(pageNum > 0);
    const prev = Number(/startxref\s+(\d+)\s+%%EOF\s*$/.exec(text)?.[1]);
    const dict = /(\d+) 0 obj\s*(<<[\s\S]*?>>)\s*endobj/.exec(text.slice(text.indexOf(`${pageNum} 0 obj`)));
    assert.ok(dict);
    const changedPage = (dict[2] as string).replace('/Type /Page', '/Type /Page /Rotate 90');
    const body = `\n${pageNum} 0 obj\n${changedPage}\nendobj\n`;
    const at = signed.bytes.length + 1;
    const xref = at + body.length - 1;
    const rootNum = /\/Root (\d+) 0 R/.exec(text.slice(text.lastIndexOf('trailer')))?.[1];
    const tail = `xref\n${pageNum} 1\n${String(at).padStart(10, '0')} 00000 n \ntrailer\n<< /Size ${pageNum + 40} /Root ${rootNum} 0 R /Prev ${prev} >>\nstartxref\n${xref}\n%%EOF\n`;
    const out = new Uint8Array(signed.bytes.length + body.length + tail.length);
    out.set(signed.bytes);
    out.set(Uint8Array.from(body + tail, (c) => c.charCodeAt(0)), signed.bytes.length);
    const r = (await verifySignatures(out, trusted()))[0] as SignatureReport;
    assert.equal(r.integrity, true);
    assert.equal(r.verdict, 'modified', r.summary);
    assert.equal(r.laterChanges, 'other');
    assert.ok(r.notes.some((n) => /Changed after signing/.test(n)), r.notes.join('|'));
  });

  it('signs an existing empty signature field by name, and keeps its box', async () => {
    const empty = Uint8Array.from(new TextDecoder('latin1').decode(unsignedPdfWithPlaceholder().bytes).replace(' /V 6 0 R', '       '), (c) => c.charCodeAt(0));
    const { bytes } = await signPdf(empty, { credentials: await creds(pki.alice), fieldName: 'Signature1', reason: 'by field' });
    const [s] = await findSignatures(bytes);
    assert.equal(s?.fieldName, 'Signature1');
    assert.equal(s?.signed, true);
    assert.equal((await findSignatures(bytes)).length, 1, 'no second field was added');
    assert.match(pdfsig(bytes), /Signature is Valid/);
    await assert.rejects(signPdf(bytes, { credentials: await creds(pki.alice), fieldName: 'Signature1' }), /no empty signature field/);
  });

  it('certification (DocMDP): the level is recorded and the document is certified', async () => {
    const { bytes } = await signPdf(await base(), { credentials: await creds(pki.alice), certify: 2 });
    const r = (await verifySignatures(bytes, trusted()))[0] as SignatureReport;
    assert.equal(r.certificationLevel, 2);
    assert.match(pdfsig(bytes), /Signature is Valid/);
    assert.match(new TextDecoder('latin1').decode(bytes), /\/Perms\s*<<\s*\/DocMDP/);
    await assert.rejects(signPdf(bytes, { credentials: await creds(pki.bobEc), certify: 1 }), /first signature/);
  });

  it('refusals: protected files, wrong key, weak hash, rotated pages, damaged files; nothing is returned', async () => {
    const doc = await PDFDocument.load(await base());
    await encryptDocument(doc, { userPassword: 'u', ownerPassword: 'o' });
    const encrypted = await doc.save({ useObjectStreams: false, updateFieldAppearances: false });
    await assert.rejects(signPdf(encrypted, { credentials: await creds(pki.alice) }), /password protected/);
    // A key that does not belong to the certificate.
    const alice = await creds(pki.alice);
    const bob = await creds(pki.bobEc);
    await assert.rejects(signPdf(await base(), { credentials: { ...alice, pkcs8: bob.pkcs8 } }), /private key|does not check out|could not be used/);
    await assert.rejects(signPdf(await base(), { credentials: alice, hash: 'SHA-1' }), /SHA-1 is too weak/);
    const rotated = await PDFDocument.create();
    rotated.addPage([612, 792]).setRotation(degrees(90));
    await assert.rejects(signPdf(await rotated.save(), { credentials: alice, rect: [10, 10, 100, 50] }), /rotated page/);
    await assert.rejects(signPdf(new TextEncoder().encode('%PDF-1.4\ngarbage'), { credentials: alice }), /could not be read|catalog|cross-reference/);
    await assert.rejects(signPdf(await base(), { credentials: alice, rect: [10, 10, 10, 10] }), /empty/);
    await assert.rejects(signPdf(await base(), { credentials: alice, pageIndex: 5, rect: [10, 10, 100, 50] }), /does not exist/);
  });

  it('a signed file that is then altered is reported invalid by both Paperwright and pdfsig', async () => {
    const { bytes } = await signPdf(await base(), { credentials: await creds(pki.alice) });
    const at = Buffer.from(bytes).indexOf(Buffer.from('Contract page'));
    const copy = Uint8Array.from(bytes);
    // The page content may be compressed; flip a byte inside the signed range instead (the first object).
    copy[Math.max(at, 20)] = (copy[Math.max(at, 20)] as number) ^ 1;
    const r = (await verifySignatures(copy, trusted()))[0] as SignatureReport;
    assert.notEqual(r.verdict, 'valid');
    assert.doesNotMatch(pdfsig(copy), /Signature is Valid/);
  });
});

describe('certificate files', () => {
  it('PKCS#12 (current and legacy 3DES), PEM, a wrong password, a damaged file', async () => {
    const pw = pki.alice.p12Password;
    assert.equal((await readCredentials(pki.alice.p12, pw)).certificates[0]?.commonName, 'Alice Example');
    await assert.rejects(readCredentials(pki.alice.p12, 'wrong'), /not accepted/);
    const pem = new TextEncoder().encode(pki.alice.keyPem + pki.alice.certPem + pki.alice.chainPem.join(''));
    assert.deepEqual((await readCredentials(pem, '')).certificates.map((c) => c.commonName), ['Alice Example', 'Paperwright Test Root']);
    await assert.rejects(readCredentials(new TextEncoder().encode('not a certificate file at all'), pw), /not a certificate file/);
    const broken = Uint8Array.from(pki.alice.p12);
    broken[broken.length - 5] = (broken[broken.length - 5] as number) ^ 255;
    await assert.rejects(readCredentials(broken, pw));
    // The 3DES scheme older Windows exports use.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-p12-'));
    try {
      fs.writeFileSync(path.join(dir, 'k.pem'), pki.alice.keyPem);
      fs.writeFileSync(path.join(dir, 'c.pem'), pki.alice.certPem);
      const out = spawnSync('openssl', ['pkcs12', '-export', '-inkey', 'k.pem', '-in', 'c.pem', '-out', 'legacy.p12', '-passout', 'pass:legacy-pw', '-keypbe', 'PBE-SHA1-3DES', '-certpbe', 'PBE-SHA1-3DES', '-macalg', 'sha1'], { cwd: dir });
      assert.equal(out.status, 0);
      const c = await readCredentials(new Uint8Array(fs.readFileSync(path.join(dir, 'legacy.p12'))), 'legacy-pw');
      const { bytes } = await signPdf(await base(), { credentials: c });
      assert.match(pdfsig(bytes), /Signature is Valid/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
