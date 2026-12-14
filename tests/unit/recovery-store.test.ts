import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { RecoveryStore } from '../../src/main/userdata/recovery-store';
import { RecentStore } from '../../src/main/userdata/recent-store';
import { PreferencesStore } from '../../src/main/userdata/preferences-store';
import { recoveryDecision } from '../../src/shared/recovery-policy';
import { DEFAULT_PREFERENCES, contrastRatio, mergePreferences, sanitizePreferences } from '../../src/shared/preferences';

const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'pw-ud-'));
const pdf = (s: string): Uint8Array => Buffer.from(`%PDF-1.7\n${s}\n%%EOF\n`);

describe('recovery store', () => {
  it('keeps copies apart from the original, replaces them in place and never offers the running process its own copies', async () => {
    const base = tmp();
    const original = path.join(base, 'a.pdf');
    fs.writeFileSync(original, pdf('original'));
    const st = fs.statSync(original);
    const run1 = new RecoveryStore(base, 'run1');
    await run1.write('tab-1', { name: 'a.pdf', sourcePath: original, sourceSignature: { size: st.size, mtimeMs: st.mtimeMs }, revision: 1 }, pdf('edit one'));
    await run1.write('tab-1', { name: 'a.pdf', sourcePath: original, sourceSignature: { size: st.size, mtimeMs: st.mtimeMs }, revision: 2 }, pdf('edit two'));
    assert.equal(fs.readFileSync(original, 'utf8'), pdf('original').toString());
    assert.deepEqual(await run1.list(), [], 'the running process does not see its own copies as lost work');
    assert.equal(fs.readdirSync(run1.folder).filter((n) => n.endsWith('.pdf.rec')).length, 1, 'one data file per document, older versions removed');

    const run2 = new RecoveryStore(base, 'run2');
    const [one] = await run2.list();
    assert.ok(one);
    assert.equal(one.source, 'unchanged');
    const got = await run2.read(one.id);
    assert.equal(Buffer.from(got!.bytes).toString(), pdf('edit two').toString());
    // The view never carries a path.
    assert.ok(!JSON.stringify(one).includes(base));
  });

  it('reports a changed, renamed or missing original', async () => {
    const base = tmp();
    const original = path.join(base, 'a.pdf');
    fs.writeFileSync(original, pdf('original'));
    const st = fs.statSync(original);
    const run1 = new RecoveryStore(base, 'run1');
    await run1.write('t', { name: 'a.pdf', sourcePath: original, sourceSignature: { size: st.size, mtimeMs: st.mtimeMs }, revision: 1 }, pdf('x'));
    fs.writeFileSync(original, pdf('somebody else changed it, with more text'));
    assert.equal((await new RecoveryStore(base, 'r2').list())[0]!.source, 'changed');
    fs.renameSync(original, path.join(base, 'moved.pdf'));
    assert.equal((await new RecoveryStore(base, 'r3').list())[0]!.source, 'missing');
    const never = new RecoveryStore(base, 'r4');
    await new RecoveryStore(base, 'r5').write('u', { name: 'Untitled', sourcePath: null, sourceSignature: null, revision: 1 }, pdf('y'));
    assert.ok((await never.list()).some((e) => e.source === 'none'));
  });

  it('removes a copy after a save or a discard, and a later write cannot bring it back', async () => {
    const base = tmp();
    const s = new RecoveryStore(base, 'run1');
    const info = { name: 'a.pdf', sourcePath: null, sourceSignature: null, revision: 1 };
    const writes = [s.write('t', info, pdf('1')), s.write('t', info, pdf('2'))];
    const gone = s.discard('t');
    await Promise.all([...writes, gone]);
    assert.deepEqual(fs.readdirSync(s.folder), [], 'queued writes run before the discard, in order');
  });

  it('ignores and removes a copy whose data was damaged or cut short', async () => {
    const base = tmp();
    const s = new RecoveryStore(base, 'run1');
    await s.write('t', { name: 'a.pdf', sourcePath: null, sourceSignature: null, revision: 1 }, pdf('good data here'));
    const rec = fs.readdirSync(s.folder).find((n) => n.endsWith('.pdf.rec'))!;
    const full = path.join(s.folder, rec);
    const next = new RecoveryStore(base, 'run2');
    const [e] = await next.list();
    fs.writeFileSync(full, fs.readFileSync(full).subarray(0, 10));
    assert.deepEqual(await new RecoveryStore(base, 'run3').list(), [], 'a truncated copy is not offered');
    assert.equal(await next.read(e!.id), null);
    assert.deepEqual(fs.readdirSync(s.folder), []);
    // Same size, different bytes: caught by the checksum.
    await s.write('t', { name: 'a.pdf', sourcePath: null, sourceSignature: null, revision: 1 }, pdf('good data here'));
    const f2 = path.join(s.folder, fs.readdirSync(s.folder).find((n) => n.endsWith('.pdf.rec'))!);
    const b = fs.readFileSync(f2);
    b[12] = b[12]! ^ 0xff;
    fs.writeFileSync(f2, b);
    const [e2] = await new RecoveryStore(base, 'run4').list();
    assert.equal(await new RecoveryStore(base, 'run4').read(e2!.id), null);
  });

  it('sweeps temporary files and orphans', async () => {
    const base = tmp();
    const s = new RecoveryStore(base, 'run1');
    await s.write('t', { name: 'a.pdf', sourcePath: null, sourceSignature: null, revision: 1 }, pdf('x'));
    fs.writeFileSync(path.join(s.folder, '.abc.tmp'), 'half');
    fs.writeFileSync(path.join(s.folder, `${'0'.repeat(32)}.${'1'.repeat(12)}.pdf.rec`), 'orphan');
    await new RecoveryStore(base, 'run2').sweep();
    assert.deepEqual(fs.readdirSync(s.folder).sort().map((n) => n.replace(/^[0-9a-f]{32}/, 'ID').replace(/\.[0-9a-f]{12}\./, '.XX.')), ['ID.XX.pdf.rec', 'ID.json']);
  });

  it('refuses ids that are not ids (no path tricks)', async () => {
    const s = new RecoveryStore(tmp(), 'r');
    assert.equal(await s.read('../../etc/passwd'), null);
    await s.discardCopy('../../x');
  });

  it('keeps no recovery copy of a document that was opened with a password or will be saved with one', () => {
    assert.equal(recoveryDecision({}).allowed, true);
    assert.equal(recoveryDecision({ encryptionMethod: 'AES-256' }).allowed, false);
    assert.equal(recoveryDecision({ hasProtection: true }).allowed, false);
    assert.equal(recoveryDecision({ savesProtected: true }).allowed, false);
  });

  it('writes owner-only files on POSIX', async function () {
    if (process.platform === 'win32') return;
    const base = tmp();
    const s = new RecoveryStore(base, 'run1');
    await s.write('t', { name: 'a.pdf', sourcePath: null, sourceSignature: null, revision: 1 }, pdf('x'));
    assert.equal(fs.statSync(s.folder).mode & 0o077, 0);
    for (const n of fs.readdirSync(s.folder)) assert.equal(fs.statSync(path.join(s.folder, n)).mode & 0o077, 0);
  });
});

describe('preferences', () => {
  it('stores, reloads and validates every field', async () => {
    const dir = tmp();
    const a = new PreferencesStore(dir);
    assert.deepEqual(await a.get(), DEFAULT_PREFERENCES);
    await a.update({ theme: 'light', accent: '#AA3355', uiScale: 1.25, leftPanelWidth: 200, restoreSession: true, autosaveSeconds: 60, author: '  Kelvin  ' });
    const b = new PreferencesStore(dir);
    const got = await b.get();
    assert.equal(got.theme, 'light');
    assert.equal(got.accent, '#aa3355');
    assert.equal(got.uiScale, 1.25);
    assert.equal(got.leftPanelWidth, 200);
    assert.equal(got.restoreSession, true);
    assert.equal(got.autosaveSeconds, 60);
    assert.equal(got.author, 'Kelvin');
  });

  it('rejects out-of-range or wrong-typed values and survives a damaged file', async () => {
    const p = sanitizePreferences({ theme: 'neon', accent: 'red', uiScale: 50, leftPanelWidth: -4, rightPanelWidth: 'wide', autosaveSeconds: 7, restoreSession: 'yes', extra: 1 });
    assert.equal(p.theme, 'system');
    assert.equal(p.accent, '');
    assert.equal(p.uiScale, 2);
    assert.equal(p.leftPanelWidth, 120);
    assert.equal(p.rightPanelWidth, DEFAULT_PREFERENCES.rightPanelWidth);
    assert.equal(p.autosaveSeconds, 30);
    assert.equal(p.restoreSession, false);
    assert.ok(!('extra' in p));
    assert.equal(mergePreferences(p, { uiScale: 0.1 }).uiScale, 0.75);
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'preferences.json'), '{"theme": "dark", oops');
    const s = new PreferencesStore(dir);
    assert.deepEqual(await s.get(), DEFAULT_PREFERENCES);
    assert.ok(fs.existsSync(path.join(dir, 'preferences.json.corrupt')));
    await s.update({ theme: 'dark' });
    assert.equal((await new PreferencesStore(dir).get()).theme, 'dark');
  });

  it('serializes concurrent updates so none is lost', async () => {
    const s = new PreferencesStore(tmp());
    await Promise.all([s.update({ theme: 'dark' }), s.update({ uiScale: 1.5 }), s.update({ accent: '#112233' })]);
    const got = await new PreferencesStore(path.dirname(s.file)).get();
    assert.deepEqual([got.theme, got.uiScale, got.accent], ['dark', 1.5, '#112233']);
  });

  it('can compute contrast so accent colours can be checked for legibility', () => {
    assert.ok(contrastRatio('#000000', '#ffffff') > 20.9);
    assert.ok(contrastRatio('#777777', '#777777') < 1.01);
  });
});

describe('recent documents', () => {
  it('keeps the newest first, at most 20, without folders, and reports missing files', async () => {
    const dir = tmp();
    const r = new RecentStore(dir, false);
    const files: string[] = [];
    for (let i = 0; i < 23; i++) {
      const f = path.join(dir, `f${i}.pdf`);
      fs.writeFileSync(f, pdf(String(i)));
      files.push(f);
      await r.add(f, 1000 + i);
    }
    const list = await r.list();
    assert.equal(list.length, 20);
    assert.equal(list[0]!.name, 'f22.pdf');
    assert.ok(!JSON.stringify(list).includes(dir));
    const again = await r.add(files[10]!, 5000);
    assert.equal((await r.list())[0]!.id, again);
    fs.rmSync(files[22]!);
    assert.equal((await r.list()).find((e) => e.name === 'f22.pdf')!.exists, false);
    // A new run reads the same list back.
    assert.equal((await new RecentStore(dir, false).list()).length, 20);
  });

  it('forgets, clears and relocates entries; the session list survives a restart', async () => {
    const dir = tmp();
    const a = path.join(dir, 'a.pdf');
    const b = path.join(dir, 'b.pdf');
    fs.writeFileSync(a, pdf('a'));
    fs.writeFileSync(b, pdf('b'));
    const r = new RecentStore(dir, false);
    const ia = await r.add(a);
    await r.add(b);
    assert.equal(await r.relocate(ia, b), true);
    assert.equal((await r.list()).length, 1, 'two entries for one file are merged');
    assert.equal(await r.remove('0'.repeat(32)), false);
    await r.setSession([a, b, a]);
    assert.deepEqual(await new RecentStore(dir, false).sessionPaths(), [a, b]);
    await r.clear();
    assert.deepEqual(await r.list(), []);
  });

  it('ignores a damaged list', async () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'recent.json'), JSON.stringify([{ id: 'x', path: 1 }, 5, null]));
    assert.deepEqual(await new RecentStore(dir, false).list(), []);
  });
});
