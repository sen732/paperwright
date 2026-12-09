/** Password protection: primitives against Node's crypto, our output against qpdf and poppler, and qpdf's files against our decryption. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { decryptBytes, encryptDocument, readEncryption } from '../../src/engine/security/document';
import { aesCbcRaw, aesDecrypt, aesEncrypt, md5, rc4 } from '../../src/engine/security/primitives';
import { permissionBits, permissionsOf } from '../../src/engine/security/standard-handler';
import { validateBytesForSave } from '../../src/engine/edit/validate';
import { buildPdf, helvetica } from '../support/text-edit-fixtures';

const TEXT = 'Confidential budget figures 2027';
async function plain(): Promise<Uint8Array> {
  const bytes = await buildPdf([{ content: `BT /F1 14 Tf 72 700 Td (${TEXT}) Tj ET`, fonts: [helvetica()] }, { content: 'BT /F1 14 Tf 72 700 Td (Second page) Tj ET', fonts: [helvetica()] }]);
  const doc = await PDFDocument.load(bytes);
  doc.setTitle('Budget Ünïcode title');
  return doc.save({ useObjectStreams: false });
}
function tmp<T>(bytes: Uint8Array, work: (file: string, dir: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-enc-'));
  try {
    const file = path.join(dir, 'in.pdf');
    fs.writeFileSync(file, bytes);
    return work(file, dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const run = (cmd: string, args: string[]) => spawnSync(cmd, args, { encoding: 'utf8' });
const text = (bytes: Uint8Array, pw: string[] = []) => tmp(bytes, (f) => run('pdftotext', [...pw, f, '-']));
async function reencrypt(bytes: Uint8Array, opts: Parameters<typeof encryptDocument>[1]): Promise<Uint8Array> {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  await encryptDocument(doc, opts);
  return doc.save({ useObjectStreams: false, addDefaultPage: false, updateFieldAppearances: false });
}

describe('encryption primitives', () => {
  it('MD5 matches Node for every padding boundary; RC4 matches the published test vectors', () => {
    for (const n of [0, 1, 3, 55, 56, 57, 63, 64, 65, 119, 120, 1000, 4097]) {
      const d = crypto.randomBytes(n);
      assert.equal(Buffer.from(md5(d)).toString('hex'), crypto.createHash('md5').update(d).digest('hex'), `length ${n}`);
    }
    assert.equal(Buffer.from(rc4(Buffer.from('Key'), Buffer.from('Plaintext'))).toString('hex'), 'bbf316e8d940af0ad3');
    assert.equal(Buffer.from(rc4(Buffer.from('Wiki'), Buffer.from('pedia'))).toString('hex'), '1021bf0420');
  });
  it('AES helpers agree with Node (padded with a leading IV, and raw blocks)', async () => {
    const key = crypto.randomBytes(32);
    const data = crypto.randomBytes(100);
    const enc = await aesEncrypt(key, data);
    const d = crypto.createDecipheriv('aes-256-cbc', key, enc.subarray(0, 16));
    assert.equal(Buffer.concat([d.update(enc.subarray(16)), d.final()]).toString('hex'), Buffer.from(data).toString('hex'));
    assert.equal(Buffer.from(await aesDecrypt(key, enc)).toString('hex'), Buffer.from(data).toString('hex'));
    const iv = crypto.randomBytes(16);
    const blocks = crypto.randomBytes(64);
    const c = crypto.createCipheriv('aes-256-cbc', key, iv);
    c.setAutoPadding(false);
    const expected = Buffer.concat([c.update(blocks), c.final()]);
    assert.equal(Buffer.from(await aesCbcRaw(key, iv, blocks, false)).toString('hex'), expected.toString('hex'));
    assert.equal(Buffer.from(await aesCbcRaw(key, iv, expected, true)).toString('hex'), blocks.toString('hex'));
  });
  it('permission bits round trip', () => {
    const all = permissionsOf(permissionBits({ print: true, modify: false, copy: false, annotate: true, fillForms: true, accessibility: true, assemble: false, printHighQuality: true }));
    assert.deepEqual(all, { print: true, modify: false, copy: false, annotate: true, fillForms: true, accessibility: true, assemble: false, printHighQuality: true });
  });
});

describe('writing encrypted files (checked by qpdf and poppler)', () => {
  for (const strength of ['aes256', 'aes128'] as const) {
    it(`${strength}: both passwords open it, a wrong or missing password does not, content and title survive`, async () => {
      const out = await reencrypt(await plain(), { userPassword: 'open sesame', ownerPassword: 'own3r', strength, permissions: { copy: false, print: false } });
      const info = tmp(out, (f) => run('qpdf', ['--show-encryption', '--password=open sesame', f]));
      assert.match(info.stdout, strength === 'aes256' ? /R = 6/ : /R = 4/, info.stdout);
      assert.match(info.stdout, /extract for any purpose: not allowed/);
      assert.match(info.stdout, /print low resolution: not allowed/);
      assert.equal(tmp(out, (f) => run('qpdf', ['--check', '--password=open sesame', f])).status, 0);
      assert.equal(tmp(out, (f) => run('qpdf', ['--check', '--password=own3r', f])).status, 0);
      assert.notEqual(tmp(out, (f) => run('qpdf', ['--check', '--password=wrong', f])).status, 0);
      assert.ok(text(out, ['-upw', 'open sesame']).stdout.includes(TEXT));
      assert.ok(text(out, ['-opw', 'own3r']).stdout.includes('Second page'));
      assert.notEqual(text(out, ['-upw', 'nope']).status, 0);
      assert.notEqual(text(out).status, 0);
      const raw = Buffer.from(out).toString('latin1');
      assert.ok(!raw.includes(TEXT) && !raw.includes('Budget'), 'nothing readable in the encrypted file');
      // qpdf's own decryption gives the original text and title back.
      const back = tmp(out, (f, d) => (run('qpdf', ['--decrypt', '--password=open sesame', f, path.join(d, 'o.pdf')]), fs.readFileSync(path.join(d, 'o.pdf'))));
      assert.ok(text(back).stdout.includes(TEXT));
      assert.equal((await PDFDocument.load(back)).getTitle(), 'Budget Ünïcode title');
    });
    it(`${strength}: a document with an empty user password opens without one but the permissions apply`, async () => {
      const out = await reencrypt(await plain(), { userPassword: '', ownerPassword: 'own3r', strength, permissions: { modify: false } });
      assert.ok(text(out).stdout.includes(TEXT));
      const info = tmp(out, (f) => run('qpdf', ['--show-encryption', f]));
      assert.match(info.stdout, /modify other: not allowed/);
    });
  }
  it('refuses a missing owner password and a second encryption', async () => {
    const doc = await PDFDocument.load(await plain());
    await assert.rejects(encryptDocument(doc, { userPassword: 'a', ownerPassword: '' }), /owner password/);
    await encryptDocument(doc, { userPassword: 'a', ownerPassword: 'b' });
    await assert.rejects(encryptDocument(doc, { userPassword: 'a', ownerPassword: 'b' }), /already/);
  });
});

describe('reading encrypted files', () => {
  const variants: Array<[string, string[]]> = [
    ['RC4 40-bit', ['--encrypt', 'upw', 'opw', '40', '--']],
    ['RC4 128-bit', ['--encrypt', 'upw', 'opw', '128', '--use-aes=n', '--']],
    ['AES 128-bit', ['--encrypt', 'upw', 'opw', '128', '--use-aes=y', '--']],
    ['AES 256-bit', ['--encrypt', 'upw', 'opw', '256', '--']],
  ];
  for (const [label, args] of variants) {
    it(`${label} (made by qpdf): opens with the user password and with the owner password`, async () => {
      const base = await plain();
      const enc = tmp(base, (f, d) => {
        const r = run('qpdf', ['--allow-weak-crypto', ...args, '--object-streams=disable', f, path.join(d, 'e.pdf')]);
        assert.ok(r.status === 0 || r.status === 3, r.stderr);
        return fs.readFileSync(path.join(d, 'e.pdf'));
      });
      assert.ok(!Buffer.from(enc).toString('latin1').includes(TEXT));
      for (const pw of ['upw', 'opw']) {
        const out = await decryptBytes(new Uint8Array(enc), pw);
        assert.equal(out.openedAs, pw === 'upw' ? 'user' : 'owner');
        assert.ok(text(out.bytes).stdout.includes(TEXT), `${label} with ${pw}`);
        assert.equal((await PDFDocument.load(out.bytes)).getTitle(), 'Budget Ünïcode title');
        assert.equal(readEncryption((await PDFDocument.load(out.bytes)).context), null);
      }
      await assert.rejects(decryptBytes(new Uint8Array(enc), 'wrong'), /not accepted/);
      await assert.rejects(decryptBytes(new Uint8Array(enc), ''), /password protected/);
    });
  }
  for (const [label, args] of variants) {
    it(`${label} with the objects kept in object streams (made by qpdf)`, async () => {
      const enc = tmp(await plain(), (f, d) => {
        const r = run('qpdf', ['--allow-weak-crypto', ...args, '--object-streams=generate', f, path.join(d, 'e.pdf')]);
        assert.ok(r.status === 0 || r.status === 3, r.stderr);
        return fs.readFileSync(path.join(d, 'e.pdf'));
      });
      assert.match(Buffer.from(enc).toString('latin1'), /\/Type\s*\/ObjStm/, 'the test file really has object streams');
      const out = await decryptBytes(new Uint8Array(enc), 'upw');
      const t = text(out.bytes).stdout;
      assert.ok(t.includes(TEXT) && t.includes('Second page'), `${label}: ${t}`);
      assert.equal((await PDFDocument.load(out.bytes)).getTitle(), 'Budget Ünïcode title');
    });
  }
  it('our own encrypted files can be decrypted again (both strengths)', async () => {
    for (const strength of ['aes256', 'aes128'] as const) {
      const out = await reencrypt(await plain(), { userPassword: 'x y z', ownerPassword: 'own', strength });
      const back = await decryptBytes(out, 'x y z');
      assert.ok(text(back.bytes).stdout.includes('Second page'));
      assert.equal((await decryptBytes(out, 'own')).openedAs, 'owner');
    }
  });
});

describe('saving protected files', () => {
  it('the save-time check accepts a well-formed protected file and still rejects damage', async () => {
    const out = await reencrypt(await plain(), { userPassword: 'a', ownerPassword: 'b' });
    assert.equal(await validateBytesForSave(out), 2);
    const damaged = out.slice(0, out.length - 300);
    await assert.rejects(validateBytesForSave(damaged));
  });
});
