/** Timestamps on signatures: what the timestamp proves, who vouches for it, and that an untrusted one is never used as proof of time. */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { verifySignatures, type SignatureReport } from '../../src/engine/signature/inspect';
import { makePki, signWithOpenSsl, unsignedPdfWithPlaceholder, type Identity, type Pki } from '../support/signing-fixtures';
import { makeTsa, opensslVerifiesToken, resignToken, signatureValueOf, timestampToken, withTimestamp, type Tsa } from '../support/timestamp-fixtures';

let pki: Pki;
let tsa: Tsa;
let rogue: Tsa;
let wrongUse: Tsa;
before(() => {
  pki = makePki();
  tsa = makeTsa(pki, 'tsa');
  rogue = makeTsa(pki, 'rogue', { selfIssued: true });
  wrongUse = makeTsa(pki, 'wrongeku', { eku: 'critical,emailProtection' });
});
after(() => pki?.cleanup());

const latin1 = (b: Uint8Array): string => Buffer.from(b).toString('latin1');
const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');

/** Signs with OpenSSL, then replaces the CMS inside the file by one that carries a timestamp from `authority`. */
function signed(who: Identity, authority: Tsa | null, options: { stampOther?: boolean; name?: string; hash?: 'sha256' | 'sha384' | 'sha512'; resignWith?: Tsa } = {}): { pdf: Uint8Array; token: Uint8Array | null; signature: Uint8Array } {
  const base = unsignedPdfWithPlaceholder();
  const pdf = signWithOpenSsl(pki, who, base);
  const text = latin1(pdf);
  const start = base.contentsStart + 1;
  const end = base.contentsEnd - 1;
  const hexText = text.slice(start, end);
  const der = Uint8Array.from(Buffer.from(hexText.replace(/(00)+$/, (m) => (m.length % 2 === 0 ? m : m)), 'hex'));
  // The DER length says where the CMS ends; the rest is padding.
  const lenByte = der[1] as number;
  const total = lenByte < 0x80 ? 2 + lenByte : 2 + (lenByte & 0x7f) + Number.parseInt(hex(der.subarray(2, 2 + (lenByte & 0x7f))), 16);
  const cms = der.subarray(0, total);
  const signature = signatureValueOf(cms);
  if (!authority) return { pdf, token: null, signature };
  const covered = options.stampOther ? Uint8Array.from([1, 2, 3, 4]) : signature;
  let token = timestampToken(authority, options.name ?? 'tok', covered, options.hash ?? 'sha256');
  if (options.resignWith) token = resignToken(token, options.resignWith, options.name ?? 'tok');
  const stamped = withTimestamp(cms, token);
  assert.ok(stamped.length * 2 <= end - start, 'the placeholder is big enough for the timestamped signature');
  const out = Uint8Array.from(pdf);
  const padded = hex(stamped).padEnd(end - start, '0');
  out.set(Uint8Array.from(padded, (c) => c.charCodeAt(0)), start);
  return { pdf: out, token, signature };
}
const check = async (pdf: Uint8Array, trusted: Uint8Array[] = [pki.caCertDer]): Promise<SignatureReport> => (await verifySignatures(pdf, { trusted }))[0] as SignatureReport;

describe('timestamps', () => {
  it('OpenSSL itself accepts the tokens the fixtures make (so the fixtures are real RFC 3161 tokens)', () => {
    const { token, signature } = signed(pki.alice, tsa);
    assert.equal(opensslVerifiesToken(tsa, pki, 'ok1', token as Uint8Array, signature).ok, true, opensslVerifiesToken(tsa, pki, 'ok1', token as Uint8Array, signature).output);
    assert.equal(opensslVerifiesToken(tsa, pki, 'bad1', token as Uint8Array, Uint8Array.from([9, 9, 9])).ok, false, 'and refuses them over other data');
  });

  it('a timestamp from an authority the reader trusts: integrity, authority trust and the time are reported on their own', async () => {
    const { pdf } = signed(pki.alice, tsa);
    const r = await check(pdf);
    assert.equal(r.integrity, true);
    assert.equal(r.trust, 'trusted');
    assert.ok(r.timestamp, 'a timestamp is reported');
    assert.equal(r.timestamp?.valid, true, 'the token is correct for this signature');
    assert.equal(r.timestamp?.authority, 'trusted');
    assert.ok(Math.abs(new Date(r.timestamp?.time as string).getTime() - Date.now()) < 5 * 60_000, 'its time is the time OpenSSL stamped');
    assert.equal(r.revocation, 'not-checked');
  });

  it('a timestamp from an authority nobody trusts is correct but its time is not relied on', async () => {
    const { pdf } = signed(pki.alice, rogue, { name: 'rogue1' });
    const r = await check(pdf);
    assert.equal(r.timestamp?.valid, true, 'the token itself is consistent');
    assert.notEqual(r.timestamp?.authority, 'trusted');
    assert.ok(r.notes.some((n) => /timestamp.*(not trusted|authority)/i.test(n)), r.notes.join(' | '));
    assert.ok(!/trusted timestamp/i.test(r.summary), 'the summary does not call it trusted');
  });

  it('an authority whose certificate may not be used for timestamping is not trusted either', async () => {
    const { pdf } = signed(pki.alice, tsa, { name: 'wrong1', resignWith: wrongUse });
    const r = await check(pdf);
    assert.equal(r.timestamp?.authority, 'wrong-key-usage');
  });

  it('a token over other data does not belong to the signature', async () => {
    const { pdf } = signed(pki.alice, tsa, { stampOther: true, name: 'other1' });
    const r = await check(pdf);
    assert.equal(r.integrity, true, 'the signature itself is still correct');
    assert.equal(r.timestamp?.valid, false);
    assert.match(r.timestamp?.problem ?? '', /does not belong/);
  });

  it('SHA-384 and SHA-512 timestamp imprints are accepted', async () => {
    for (const hash of ['sha384', 'sha512'] as const) {
      const { pdf } = signed(pki.alice, tsa, { hash, name: `h-${hash}` });
      const r = await check(pdf);
      assert.equal(r.timestamp?.valid, true, hash);
      assert.equal(r.timestamp?.authority, 'trusted', hash);
    }
  });

  it('an untrusted timestamp never rescues an expired signer; a trusted one does not make an expired chain trusted either', async () => {
    const rogueStamp = signed(pki.expired, rogue, { name: 'rogue2' });
    const r1 = await check(rogueStamp.pdf);
    assert.notEqual(r1.trust, 'trusted');
    const trustedStamp = signed(pki.expired, tsa, { name: 'tsa2' });
    const r2 = await check(trustedStamp.pdf);
    // The stamp is from today, after the certificate expired: it proves nothing about the certificate having been valid.
    assert.notEqual(r2.trust, 'trusted');
    assert.equal(r2.timestamp?.authority, 'trusted');
  });

  it('no timestamp at all is stated plainly and never reported as valid', async () => {
    const { pdf } = signed(pki.alice, null);
    const r = await check(pdf);
    assert.equal(r.timestamp, null);
    assert.ok(r.notes.some((n) => /no trusted timestamp/.test(n)));
  });
});
