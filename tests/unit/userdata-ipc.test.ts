import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createIpcHandlers } from '../../src/main/ipc-handlers';
import { createUserData } from '../../src/main/userdata/handlers';
import { commitFile } from '../../src/main/save/file-committer';
import { APP_ENTRY_URL } from '../../src/main/security';
import { IPC_CHANNELS, type PdfFileResult } from '../../src/shared/ipc';
import { makeTextPdf } from '../support/fixtures';
import { hostCommitDeps } from '../support/host-commit';

const trusted = { senderFrame: { url: APP_ENTRY_URL } };
const evil = { senderFrame: { url: 'https://example.com/' } };

async function setup(picks: string[] = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-uipc-'));
  const ud = path.join(dir, 'ud');
  const userData = createUserData(ud, 'run-a');
  const queue = [...picks];
  const handlers = createIpcHandlers({
    userData,
    commit: (target, bytes, options) => commitFile(target, bytes, hostCommitDeps(), options),
    dialog: {
      showSaveDialog: async () => ({ canceled: true }),
      showOpenDialog: async () => {
        const next = queue.shift();
        return next ? { canceled: false, filePaths: [next] } : { canceled: true, filePaths: [] };
      },
    },
  });
  const call = (channel: string, ...args: unknown[]) => (handlers as Record<string, (e: unknown, ...a: unknown[]) => Promise<unknown>>)[channel]!(trusted, ...args);
  return { dir, ud, userData, handlers, call };
}

describe('recent documents, session and recovery through the IPC handlers', () => {
  it('rejects untrusted senders and malformed arguments', async () => {
    const { handlers, call } = await setup();
    const h = handlers as Record<string, (e: unknown, ...a: unknown[]) => Promise<unknown>>;
    for (const channel of [IPC_CHANNELS.getPreferences, IPC_CHANNELS.listRecent, IPC_CHANNELS.recoveryList, IPC_CHANNELS.restoreSession]) await assert.rejects(h[channel]!(evil));
    await assert.rejects(call(IPC_CHANNELS.openRecent, '../x'));
    await assert.rejects(call(IPC_CHANNELS.recoveryOpen, 5));
    await assert.rejects(call(IPC_CHANNELS.recoveryWrite, { key: 'k', fileId: 'nope', name: 'a', revision: 1 }, new Uint8Array([1])));
    await assert.rejects(call(IPC_CHANNELS.recoveryWrite, { key: 'k', fileId: '', name: 'a', revision: 1, extra: 1 }, new Uint8Array([1])));
    await assert.rejects(call(IPC_CHANNELS.setPreferences, []));
    await assert.rejects(call(IPC_CHANNELS.reportOpenDocuments, ['x']));
  });

  it('opens recent documents, reports a moved one with a clear reason, and can locate it again', async () => {
    const dir0 = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-uipc-f-'));
    const file = path.join(dir0, 'report.pdf');
    fs.writeFileSync(file, await makeTextPdf(['hello']));
    const moved = path.join(dir0, 'renamed.pdf');
    const { call } = await setup([file, moved]);
    // open through the Open dialog: first pick is `file`
    const opened = (await call(IPC_CHANNELS.openPdfFiles)) as { files: PdfFileResult[] };
    assert.equal(opened.files[0]!.ok, true);
    await new Promise((r) => setTimeout(r, 50));
    let list = (await call(IPC_CHANNELS.listRecent)) as Array<{ id: string; name: string; exists: boolean }>;
    assert.deepEqual(list.map((e) => [e.name, e.exists]), [['report.pdf', true]]);
    assert.ok(!JSON.stringify(list).includes(dir0));

    const again = (await call(IPC_CHANNELS.openRecent, list[0]!.id)) as PdfFileResult;
    assert.equal(again.ok, true);

    fs.renameSync(file, moved);
    list = (await call(IPC_CHANNELS.listRecent)) as typeof list;
    assert.equal(list[0]!.exists, false);
    const gone = (await call(IPC_CHANNELS.openRecent, list[0]!.id)) as PdfFileResult;
    assert.equal(gone.ok, false);
    if (!gone.ok) assert.match(gone.message, /moved, renamed or deleted/);

    // The reader points at the renamed file: it opens and the entry follows it.
    const located = (await call(IPC_CHANNELS.locateRecent, list[0]!.id)) as { canceled: boolean; file?: PdfFileResult };
    // the open dialog queue had [file, moved]; `file` was consumed above, so this pick is `moved`
    assert.equal(located.canceled, false);
    assert.equal(located.file?.ok, true);
    list = (await call(IPC_CHANNELS.listRecent)) as typeof list;
    assert.deepEqual(list.map((e) => [e.name, e.exists]), [['renamed.pdf', true]]);

    await call(IPC_CHANNELS.forgetRecent, list[0]!.id);
    assert.deepEqual(await call(IPC_CHANNELS.listRecent), []);
    assert.ok(fs.existsSync(moved), 'forgetting an entry never touches the file');
  });

  it('restores the documents that were open, skipping ones that are gone, and not recovered-only documents', async () => {
    const dir0 = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-uipc-s-'));
    const a = path.join(dir0, 'a.pdf');
    fs.writeFileSync(a, await makeTextPdf(['a']));
    const s = await setup([a]);
    const first = (await s.call(IPC_CHANNELS.openPdfFiles)) as { files: Array<{ ok: true; fileId: string }> };
    await s.call(IPC_CHANNELS.reportOpenDocuments, [first.files[0]!.fileId]);
    assert.deepEqual(await s.userData.recent.sessionPaths(), [a]);
    fs.rmSync(a);
    const restored = (await s.call(IPC_CHANNELS.restoreSession)) as { files: PdfFileResult[] };
    assert.equal(restored.files.length, 1);
    assert.equal(restored.files[0]!.ok, false);
    await s.call(IPC_CHANNELS.reportOpenDocuments, []);
    assert.deepEqual(((await s.call(IPC_CHANNELS.restoreSession)) as { files: unknown[] }).files, []);
  });

  it('recovers work: bound to the original only while it is unchanged; otherwise Save As only; originals are never overwritten', async () => {
    const dir0 = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-uipc-r-'));
    const orig = path.join(dir0, 'doc.pdf');
    const originalBytes = await makeTextPdf(['original text']);
    fs.writeFileSync(orig, originalBytes);
    const run1 = await setup([orig]);
    const opened = (await run1.call(IPC_CHANNELS.openPdfFiles)) as { files: Array<{ ok: true; fileId: string }> };
    const fileId = opened.files[0]!.fileId;
    const edited = await makeTextPdf(['edited unsaved text']);
    await run1.call(IPC_CHANNELS.recoveryWrite, { key: 'tab-1', fileId, name: 'doc.pdf', revision: 3 }, edited);
    assert.deepEqual(fs.readFileSync(orig), Buffer.from(originalBytes), 'original untouched by the recovery copy');

    // "Next run", same folder.
    const next = createIpcHandlers({
      userData: createUserData(run1.ud, 'run-b'),
      commit: (target, bytes, options) => commitFile(target, bytes, hostCommitDeps(), options),
      dialog: { showSaveDialog: async () => ({ canceled: true }), showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    }) as Record<string, (e: unknown, ...a: unknown[]) => Promise<unknown>>;
    const nextCall = (c: string, ...a: unknown[]) => next[c]!(trusted, ...a);
    const found = (await nextCall(IPC_CHANNELS.recoveryList)) as Array<{ id: string; source: string; name: string }>;
    assert.equal(found.length, 1);
    assert.equal(found[0]!.source, 'unchanged');
    assert.ok(!JSON.stringify(found).includes(dir0));
    const rec = (await nextCall(IPC_CHANNELS.recoveryOpen, found[0]!.id)) as { ok: true; fileId: string; saveAsOnly: boolean; data: Uint8Array };
    assert.equal(rec.ok, true);
    assert.equal(rec.saveAsOnly, false);
    assert.deepEqual(Buffer.from(rec.data), Buffer.from(edited));
    // Plain save is allowed and is the reader's explicit act.
    const saved = (await nextCall(IPC_CHANNELS.saveFile, rec.fileId, rec.data)) as { ok: boolean };
    assert.equal(saved.ok, true, JSON.stringify(saved));
    assert.deepEqual(fs.readFileSync(orig), Buffer.from(edited));

    // Original changed by someone else between the crash and recovery: Save is refused, Save As only.
    await run1.call(IPC_CHANNELS.recoveryWrite, { key: 'tab-2', fileId, name: 'doc.pdf', revision: 4 }, await makeTextPdf(['second']));
    fs.writeFileSync(orig, await makeTextPdf(['somebody else, longer text so the size differs for sure']));
    const next2 = createIpcHandlers({
      userData: createUserData(run1.ud, 'run-c'),
      commit: (target, bytes, options) => commitFile(target, bytes, hostCommitDeps(), options),
      dialog: { showSaveDialog: async () => ({ canceled: true }), showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    }) as Record<string, (e: unknown, ...a: unknown[]) => Promise<unknown>>;
    const list2 = (await next2[IPC_CHANNELS.recoveryList]!(trusted)) as Array<{ id: string; source: string }>;
    const changed = list2.find((e) => e.source === 'changed');
    assert.ok(changed, 'the changed original is reported');
    const rec2 = (await next2[IPC_CHANNELS.recoveryOpen]!(trusted, changed.id)) as { ok: true; fileId: string; saveAsOnly: boolean; data: Uint8Array };
    assert.equal(rec2.saveAsOnly, true);
    const before = fs.readFileSync(orig);
    const refused = (await next2[IPC_CHANNELS.saveFile]!(trusted, rec2.fileId, rec2.data)) as { ok: boolean; code?: string };
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'save-refused');
    assert.deepEqual(fs.readFileSync(orig), before, 'someone else\'s changes are not overwritten');

    // Discarding removes the copies.
    await next2[IPC_CHANNELS.recoveryForget]!(trusted, null);
    assert.deepEqual(await next2[IPC_CHANNELS.recoveryList]!(trusted), []);
  });

  it('stores and validates preferences', async () => {
    const { call } = await setup();
    const got = (await call(IPC_CHANNELS.setPreferences, { theme: 'dark', uiScale: 9, accent: '#00ff00', unknown: true })) as Record<string, unknown>;
    assert.equal(got.theme, 'dark');
    assert.equal(got.uiScale, 2);
    assert.equal(got.accent, '#00ff00');
    assert.ok(!('unknown' in got));
    assert.equal(((await call(IPC_CHANNELS.getPreferences)) as { theme: string }).theme, 'dark');
  });
});
