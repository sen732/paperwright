/**
 * Saving and deriving files from protected documents: the original encryption (file key, owner and user entries,
 * permissions) is kept, authorisation by user or owner password is told apart, permissions are mapped to operations,
 * and nothing is written unprotected by accident. Verified with qpdf and poppler, which share no code with ours.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { applyOperation, type EditOperation } from '../../src/engine/edit';
import { cloneProtection, decryptBytes, markProtected, protectBytes, readEncryption, readMarker, wipeProtection, type ProtectionState } from '../../src/engine/security/document';
import { copyOutDenial, denial, protectionDenial, textCopyDenial, type Access } from '../../src/engine/security/permissions';
import { ALL_PERMISSIONS, type Permissions } from '../../src/engine/security/standard-handler';
import { equalBytes } from '../../src/engine/security/primitives';
import { buildPdf, helvetica } from '../support/text-edit-fixtures';

const TEXT = 'Confidential budget figures 2027';
async function plain(): Promise<Uint8Array> {
  return buildPdf([
    { content: `BT /F1 14 Tf 72 700 Td (${TEXT}) Tj ET`, fonts: [helvetica()] },
    { content: 'BT /F1 14 Tf 72 700 Td (Second page) Tj ET', fonts: [helvetica()] },
    { content: 'BT /F1 14 Tf 72 700 Td (Third page) Tj ET', fonts: [helvetica()] },
  ]);
}
function withFile<T>(bytes: Uint8Array, work: (file: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-pres-'));
  try {
    const file = path.join(dir, 'in.pdf');
    fs.writeFileSync(file, bytes);
    return work(file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const tool = (cmd: string, args: string[], bytes: Uint8Array) => withFile(bytes, (f) => spawnSync(cmd, args.map((a) => (a === '@' ? f : a)), { encoding: 'utf8' }));
const qpdfEncrypt = (base: Uint8Array, args: string[]): Uint8Array =>
  withFile(base, (f) => {
    const out = `${f}.enc`;
    const r = spawnSync('qpdf', ['--allow-weak-crypto', ...args, '--object-streams=disable', f, out], { encoding: 'utf8' });
    assert.ok(r.status === 0 || r.status === 3, r.stderr);
    return new Uint8Array(fs.readFileSync(out));
  });
/** qpdf's own account of the encryption, with the lines that vary between files removed. */
const describeWith = (bytes: Uint8Array, password: string): string =>
  tool('qpdf', ['--show-encryption', `--password=${password}`, '@'], bytes)
    .stdout.split('\n')
    .filter((l) => !/^File:|^Supplied password|^Extract|^User password/.test(l) || /^Extract/.test(l))
    .join('\n');
const entries = async (bytes: Uint8Array) => {
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
  const info = readEncryption(doc.context);
  assert.ok(info, 'the file is encrypted');
  return info;
};

const variants: Array<[string, string[]]> = [
  ['RC4 40-bit', ['--encrypt', 'upw', 'opw', '40', '--print=n', '--modify=n', '--']],
  ['RC4 128-bit', ['--encrypt', 'upw', 'opw', '128', '--use-aes=n', '--print=none', '--extract=n', '--']],
  ['AES 128-bit', ['--encrypt', 'upw', 'opw', '128', '--use-aes=y', '--print=none', '--modify=none', '--']],
  ['AES 256-bit', ['--encrypt', 'upw', 'opw', '256', '--print=none', '--extract=n', '--']],
];

async function openLike(app: Uint8Array, password: string): Promise<{ bytes: Uint8Array; state: ProtectionState; access: Access }> {
  const unlocked = await decryptBytes(app, password);
  const bytes = await markProtected(unlocked.bytes, 'original', unlocked.permissions, 'aes256');
  return { bytes, state: { original: unlocked.encryption }, access: { openedAs: unlocked.openedAs, permissions: unlocked.permissions } };
}

describe('saving keeps the original protection', () => {
  for (const [label, args] of variants) {
    for (const opener of ['upw', 'opw']) {
      it(`${label}, opened with the ${opener === 'upw' ? 'user' : 'owner'} password: edited and saved with the same passwords, permissions and entries`, async () => {
        const original = qpdfEncrypt(await plain(), args);
        const before = await entries(original);
        const opened = await openLike(original, opener);
        assert.equal(opened.access.openedAs, opener === 'upw' ? 'user' : 'owner');
        const edited = await applyOperation(opened.bytes, { kind: 'delete', pages: [2] });
        const saved = await protectBytes(edited.bytes, opened.state);
        const after = await entries(saved);
        // The entries that hold the passwords and permissions are the file's own, byte for byte.
        for (const k of ['o', 'u', 'oe', 'ue', 'perms'] as const) {
          const a = before[k];
          const b = after[k];
          assert.equal(Boolean(a), Boolean(b), k);
          if (a && b) assert.ok(equalBytes(a, b), `${label}: ${k} is unchanged`);
        }
        assert.equal(after.p, before.p, 'permission bits unchanged');
        assert.equal(after.r, before.r);
        assert.equal(after.keyBits, before.keyBits);
        assert.equal(after.stmMethod, before.stmMethod);
        // qpdf agrees: both passwords still work, the user one as a user and the owner one as the owner.
        for (const pw of ['upw', 'opw']) assert.equal(tool('qpdf', ['--check', `--password=${pw}`, '@'], saved).status, 0, `${label} check with ${pw}`);
        assert.equal(describeWith(saved, 'opw'), describeWith(original, 'opw'), `${label}: qpdf describes both files alike`);
        assert.notEqual(tool('qpdf', ['--check', '--password=nope', '@'], saved).status, 0);
        assert.equal(tool('pdfinfo', ['-upw', 'upw', '@'], saved).stdout.match(/Pages:\s+(\d+)/)?.[1], '2', 'the edit is in the saved file');
        assert.ok(tool('pdftotext', ['-upw', 'upw', '@', '-'], saved).stdout.includes('Confidential'), 'readable with the password');
        assert.ok(!Buffer.from(saved).toString('latin1').includes(TEXT), 'no readable text in the saved file');
        assert.equal(await readMarker(saved).catch(() => null), null, 'the marker is not written');
      });
    }
  }

  it('metadata left unencrypted (EncryptMetadata false) and the other options of the dictionary are kept', async () => {
    const original = qpdfEncrypt(await plain(), ['--encrypt', 'upw', 'opw', '128', '--use-aes=y', '--cleartext-metadata', '--']);
    const opened = await openLike(original, 'opw');
    const saved = await protectBytes((await applyOperation(opened.bytes, { kind: 'rotate', pages: [0], degrees: 90 })).bytes, opened.state);
    assert.equal((await entries(saved)).encryptMetadata, (await entries(original)).encryptMetadata);
    assert.equal(tool('qpdf', ['--check', '--password=upw', '@'], saved).status, 0);
  });

  it('revision 4 with empty /OE and /UE and no /Perms (as qpdf 12 writes it) is saved with exactly those entries', async () => {
    // Found on Windows with qpdf 12.4.2: the save threw because /OE was present without /Perms.
    // The shape is made here directly, so the test does not depend on the qpdf version installed.
    const encrypted = qpdfEncrypt(await plain(), ['--encrypt', 'upw', 'opw', '128', '--use-aes=y', '--']);
    const doc = await PDFDocument.load(encrypted, { ignoreEncryption: true, updateMetadata: false });
    const { PDFDict, PDFHexString, PDFName } = await import('pdf-lib');
    const enc = doc.context.lookup(doc.context.trailerInfo.Encrypt, PDFDict);
    enc.set(PDFName.of('OE'), PDFHexString.of(''));
    enc.set(PDFName.of('UE'), PDFHexString.of(''));
    enc.delete(PDFName.of('Perms'));
    const original = await doc.save({ useObjectStreams: false });
    assert.equal(tool('qpdf', ['--check', '--password=upw', '@'], original).status, 0, 'the reshaped original is valid');
    const before = await entries(original);
    assert.ok(before.oe && before.oe.length === 0 && before.ue && !before.perms);
    const opened = await openLike(original, 'opw');
    const saved = await protectBytes((await applyOperation(opened.bytes, { kind: 'delete', pages: [2] })).bytes, opened.state);
    const after = await entries(saved);
    assert.ok(after.oe && after.oe.length === 0, 'empty /OE kept');
    assert.ok(after.ue && after.ue.length === 0, 'empty /UE kept');
    assert.equal(after.perms, undefined, 'no /Perms invented');
    for (const pw of ['upw', 'opw']) assert.equal(tool('qpdf', ['--check', `--password=${pw}`, '@'], saved).status, 0, `check with ${pw}`);
    assert.equal(tool('pdfinfo', ['-upw', 'upw', '@'], saved).stdout.match(/Pages:\s+(\d+)/)?.[1], '2');
  });

  it('a protection that is not available is refused: nothing is written unprotected', async () => {
    const opened = await openLike(qpdfEncrypt(await plain(), variants[3]![1]), 'upw');
    await assert.rejects(protectBytes(opened.bytes, null), /Nothing was written/);
    await assert.rejects(protectBytes(opened.bytes, {}), /Nothing was written/);
    const state = cloneProtection(opened.state) as ProtectionState;
    wipeProtection(state);
    await assert.rejects(protectBytes(opened.bytes, state), /Nothing was written/);
    // A document without a marker is plain: it is returned as it is.
    const unmarked = await plain();
    assert.equal(await protectBytes(unmarked, null), unmarked);
  });

  it('closing one document does not break a copy of its keys made for a file derived from it', async () => {
    const opened = await openLike(qpdfEncrypt(await plain(), variants[3]![1]), 'opw');
    const copy = cloneProtection(opened.state) as ProtectionState;
    wipeProtection(opened.state);
    const saved = await protectBytes(opened.bytes, copy);
    assert.equal(tool('qpdf', ['--check', '--password=opw', '@'], saved).status, 0);
  });
});

describe('files made from a protected document', () => {
  it('extract and split pieces keep the same passwords and permissions; pages are the chosen ones', async () => {
    for (const [label, args] of [variants[1]!, variants[3]!] as Array<[string, string[]]>) {
      const original = qpdfEncrypt(await plain(), args);
      const opened = await openLike(original, 'opw');
      const marker = (await readMarker(opened.bytes))!;
      const piece = await applyOperation(opened.bytes, { kind: 'extract', pages: [0, 2] });
      const marked = await markProtected(piece.bytes, marker.mode, marker.permissions, marker.strength);
      const out = await protectBytes(marked, opened.state);
      assert.equal(describeWith(out, 'opw'), describeWith(original, 'opw'), label);
      for (const pw of ['upw', 'opw']) assert.equal(tool('qpdf', ['--check', `--password=${pw}`, '@'], out).status, 0, `${label} ${pw}`);
      assert.equal(tool('pdfinfo', ['-upw', 'upw', '@'], out).stdout.match(/Pages:\s+(\d+)/)?.[1], '2', label);
      assert.ok(!Buffer.from(out).toString('latin1').includes('Third page'), 'unreadable without a password');
    }
  });

  it('new passwords for a file made from several protected ones: AES-256, the passwords and permissions asked for', async () => {
    const piece = await plain();
    const marked = await markProtected(piece, 'fresh', { ...ALL_PERMISSIONS, copy: false }, 'aes256');
    const out = await protectBytes(marked, { fresh: { userPassword: 'new-user', ownerPassword: 'new-owner' } });
    assert.match(tool('qpdf', ['--show-encryption', '--password=new-owner', '@'], out).stdout, /R = 6/);
    assert.match(tool('qpdf', ['--show-encryption', '--password=new-user', '@'], out).stdout, /extract for any purpose: not allowed/);
    assert.notEqual(tool('pdftotext', ['@', '-'], out).status, 0);
  });
});

describe('who may do what', () => {
  const none: Permissions = { print: false, modify: false, copy: false, annotate: false, fillForms: false, accessibility: false, assemble: false, printHighQuality: false };
  const user = (on: Partial<Permissions>): Access => ({ openedAs: 'user', permissions: { ...none, ...on } });
  const ops: Record<string, EditOperation> = {
    rotate: { kind: 'rotate', pages: [0], degrees: 90 },
    delete: { kind: 'delete', pages: [0] },
    extract: { kind: 'extract', pages: [0] },
    crop: { kind: 'crop', pages: [0], margins: null },
    redact: { kind: 'redact', areas: [] } as unknown as EditOperation,
    sanitize: { kind: 'sanitize', items: [] } as unknown as EditOperation,
    annotate: { kind: 'annotate' } as unknown as EditOperation,
    'fill-form': { kind: 'fill-form', values: {} } as unknown as EditOperation,
    'set-protection': { kind: 'set-protection', permissions: ALL_PERMISSIONS, strength: 'aes256' },
    'clear-protection': { kind: 'clear-protection' },
  };
  it('the owner and an unprotected document may do everything; the user password gets exactly what the permission bits allow', () => {
    for (const op of Object.values(ops)) {
      assert.equal(denial(op, null), null, op.kind);
      assert.equal(denial(op, { openedAs: 'owner', permissions: none }), null, `owner: ${op.kind}`);
    }
    for (const op of Object.values(ops)) assert.notEqual(denial(op, user({})), null, `nothing allowed: ${op.kind}`);
    assert.equal(denial(ops.rotate!, user({ assemble: true })), null);
    assert.notEqual(denial(ops.rotate!, user({ modify: true })), null, 'modify does not include page assembly');
    assert.equal(denial(ops.crop!, user({ modify: true })), null);
    assert.equal(denial(ops.redact!, user({ modify: true })), null);
    assert.notEqual(denial(ops.redact!, user({ annotate: true, assemble: true, copy: true })), null);
    assert.equal(denial(ops.annotate!, user({ annotate: true })), null);
    assert.equal(denial(ops['fill-form']!, user({ fillForms: true })), null);
    assert.equal(denial(ops['fill-form']!, user({ annotate: true })), null, 'commenting also lets forms be filled');
    assert.notEqual(denial(ops['fill-form']!, user({ modify: true })), null);
    assert.equal(denial(ops.extract!, user({ copy: true, assemble: true })), null);
    assert.notEqual(denial(ops.extract!, user({ copy: true })), null);
    assert.notEqual(denial(ops.extract!, user({ assemble: true })), null);
    // Only the owner changes the protection, whatever the bits say.
    assert.notEqual(denial(ops['set-protection']!, user({ ...ALL_PERMISSIONS })), null);
    assert.notEqual(denial(ops['clear-protection']!, user({ ...ALL_PERMISSIONS })), null);
    assert.notEqual(protectionDenial(user({ ...ALL_PERMISSIONS })), null);
    assert.equal(protectionDenial({ openedAs: 'owner', permissions: none }), null);
    assert.notEqual(copyOutDenial(user({ copy: true })), null);
    assert.equal(copyOutDenial(user({ copy: true, assemble: true })), null);
    assert.notEqual(textCopyDenial(user({})), null);
    assert.equal(textCopyDenial(user({ copy: true })), null);
    assert.equal(textCopyDenial(null), null);
    assert.match(denial(ops.rotate!, user({}))!, /do not allow inserting, deleting and rotating pages/);
  });

  it('every kind of edit has a rule (a new kind without one fails here, not silently allowed)', async () => {
    const source = fs.readFileSync(path.join(process.cwd(), 'src/engine/edit/types.ts'), 'utf8');
    const kinds = [...source.matchAll(/kind: '([a-z-]+)'/g)].map((m) => m[1] as string);
    for (const kind of new Set(kinds)) {
      if (!/^[a-z-]+$/.test(kind)) continue;
      const r = denial({ kind } as unknown as EditOperation, user({}));
      assert.notEqual(r, 'This kind of change is not known.', `${kind} has no permission rule`);
    }
  });

  it('opening: the empty password opens owner-only files as a user; a wrong password is refused without leaking it', async () => {
    const original = qpdfEncrypt(await plain(), ['--encrypt', '', 'opw', '256', '--modify=none', '--']);
    const asUser = await decryptBytes(original, '');
    assert.equal(asUser.openedAs, 'user');
    assert.equal(asUser.permissions.modify, false);
    assert.equal((await decryptBytes(original, 'opw')).openedAs, 'owner');
    const locked = qpdfEncrypt(await plain(), ['--encrypt', 'upw-secret-1', 'opw-secret-2', '256', '--']);
    for (const wrong of ['wrong-guess-77', '']) {
      const err = await decryptBytes(locked, wrong).then(() => null, (e: unknown) => e as Error);
      assert.ok(err);
      const dump = `${err.message}\n${err.stack ?? ''}\n${JSON.stringify(err, Object.getOwnPropertyNames(err))}`;
      for (const secret of ['wrong-guess-77', 'upw-secret-1', 'opw-secret-2']) assert.ok(!dump.includes(secret), `the error mentions ${secret}`);
    }
  });
});
