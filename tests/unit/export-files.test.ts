/** The generic file channels: picking any file, saving one file, writing several files to a folder. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { DocumentRegistry } from '../../src/main/documents';
import { createIpcHandlers, safeFileName } from '../../src/main/ipc-handlers';
import { APP_ENTRY_URL } from '../../src/main/security';
import { IPC_CHANNELS, isPickedDataFile, validateExportFilesArgs, validateExportMoreFilesArgs } from '../../src/shared/ipc';
import { commitFile } from '../../src/main/save/file-committer';
import { hostCommitDeps } from '../support/host-commit';
import { makeTextPdf } from '../support/fixtures';

const trusted = { senderFrame: { url: APP_ENTRY_URL } };
let dir: string;
before(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pw-exp-'));
});
after(async () => fs.rm(dir, { recursive: true, force: true }));

const make = (o: { open?: string[]; save?: string; folder?: string }) =>
  createIpcHandlers({
    registry: new DocumentRegistry(),
    dialog: {
      showOpenDialog: async (opts) => (opts.properties.includes('openDirectory') ? (o.folder ? { canceled: false, filePaths: [o.folder] } : { canceled: true, filePaths: [] }) : { canceled: !o.open, filePaths: o.open ?? [] }),
      showSaveDialog: async () => (o.save ? { canceled: false, filePath: o.save } : { canceled: true }),
    },
    commit: (target, bytes, options) => commitFile(target, bytes, hostCommitDeps(), options),
  });

describe('safeFileName', () => {
  it('keeps extensions and removes folders, reserved characters, trailing dots and device names', () => {
    assert.equal(safeFileName('report.xlsx'), 'report.xlsx');
    assert.equal(safeFileName('..\\..\\evil.exe'), 'evil.exe');
    assert.equal(safeFileName('../../etc/passwd'), 'passwd');
    assert.equal(safeFileName('a:b*c?.txt'), 'a_b_c_.txt');
    assert.equal(safeFileName('name. . '), 'name');
    assert.equal(safeFileName('CON.txt'), '_CON.txt');
    assert.equal(safeFileName('   '), 'file');
    assert.equal(safeFileName('.hidden'), 'hidden');
    assert.ok(safeFileName('x'.repeat(500) + '.pdf').length <= 150);
  });
});

describe('file channels', () => {
  it('pickDataFile returns name, size, bytes and date, never a path; a missing or oversize file is reported', async () => {
    const f = path.join(dir, 'note.txt');
    await fs.writeFile(f, 'hello');
    const r = await make({ open: [f] })[IPC_CHANNELS.pickDataFile]!(trusted);
    assert.equal(isPickedDataFile(r), true);
    assert.deepEqual({ ...(r as object), data: undefined, modified: undefined }, { canceled: false, ok: true, name: 'note.txt', size: 5, data: undefined, modified: undefined });
    assert.equal(JSON.stringify(r).includes(dir), false);
    const gone = (await make({ open: [path.join(dir, 'nope.bin')] })[IPC_CHANNELS.pickDataFile]!(trusted)) as { ok: boolean };
    assert.equal(gone.ok, false);
    assert.deepEqual(await make({})[IPC_CHANNELS.pickDataFile]!(trusted), { canceled: true });
  });

  it('exportFiles writes every file under a safe name, never overwrites, and refuses an untrusted sender', async () => {
    const out = path.join(dir, 'out');
    await fs.mkdir(out);
    await fs.writeFile(path.join(out, 'a.txt'), 'old');
    const h = make({ folder: out });
    const items = [{ name: 'a.txt', bytes: new Uint8Array([1, 2]) }, { name: '../../escape.txt', bytes: new Uint8Array([3]) }, { name: 'a.txt', bytes: new Uint8Array([4]) }];
    const r = (await h[IPC_CHANNELS.exportFiles]!(trusted, items, 'Folder')) as { ok: boolean; names: string[] };
    assert.equal(r.ok, true);
    assert.deepEqual(r.names, ['a (2).txt', 'escape.txt', 'a (3).txt']);
    assert.equal(await fs.readFile(path.join(out, 'a.txt'), 'utf8'), 'old');
    assert.deepEqual([...(await fs.readFile(path.join(out, 'a (2).txt')))], [1, 2]);
    assert.equal(await fs.stat(path.join(dir, 'escape.txt')).then(() => true, () => false), false, 'nothing escapes the chosen folder');
    await assert.rejects(h[IPC_CHANNELS.exportFiles]!({ senderFrame: { url: 'https://evil.example/' } }, items, 'x'));
  });

  it('exportMoreFiles adds to the folder exportFiles just wrote to, once, never overwriting; the path never reaches the renderer', async () => {
    // Regression (Windows acceptance, 2026-12-14): a Bates batch saved into a folder that already held "Akte A_bates.pdf" wrote
    // the result as "Akte A_bates (2).pdf", but the production index written in the same call still named "Akte A_bates.pdf"
    // (another, unrelated file). The index is now written afterwards, through this channel, from the names really used.
    const out = path.join(dir, 'out3');
    await fs.mkdir(out);
    await fs.writeFile(path.join(out, 'r.txt'), 'old');
    const h = make({ folder: out });
    const first = (await h[IPC_CHANNELS.exportFiles]!(trusted, [{ name: 'r.txt', bytes: new Uint8Array([1]) }], 'Folder')) as { ok: boolean; names: string[]; folderToken: string };
    assert.deepEqual(first.names, ['r (2).txt']);
    assert.match(first.folderToken, /^[0-9a-f]{32}$/);
    assert.equal(JSON.stringify(first).includes(out), false);
    const more = (await h[IPC_CHANNELS.exportMoreFiles]!(trusted, first.folderToken, [{ name: 'index.csv', bytes: new Uint8Array([2]) }, { name: 'r.txt', bytes: new Uint8Array([3]) }])) as { ok: boolean; names: string[] };
    assert.deepEqual(more, { ok: true, names: ['index.csv', 'r (3).txt'], notes: [] });
    assert.equal(await fs.readFile(path.join(out, 'r.txt'), 'utf8'), 'old');
    assert.deepEqual([...(await fs.readFile(path.join(out, 'index.csv')))], [2]);
    // one use only; an unknown token and an untrusted sender are refused
    const again = (await h[IPC_CHANNELS.exportMoreFiles]!(trusted, first.folderToken, [{ name: 'x.txt', bytes: new Uint8Array([4]) }])) as { ok: boolean; code: string };
    assert.deepEqual([again.ok, again.code], [false, 'save-refused']);
    assert.equal(await fs.stat(path.join(out, 'x.txt')).then(() => true, () => false), false);
    const unknown = (await h[IPC_CHANNELS.exportMoreFiles]!(trusted, 'f'.repeat(32), [{ name: 'x.txt', bytes: new Uint8Array([4]) }])) as { ok: boolean };
    assert.equal(unknown.ok, false);
    const second = (await h[IPC_CHANNELS.exportFiles]!(trusted, [{ name: 's.txt', bytes: new Uint8Array([1]) }], 'Folder')) as { folderToken: string };
    await assert.rejects(h[IPC_CHANNELS.exportMoreFiles]!({ senderFrame: { url: 'https://evil.example/' } }, second.folderToken, [{ name: 'x.txt', bytes: new Uint8Array([4]) }]));
    await assert.rejects(h[IPC_CHANNELS.exportMoreFiles]!(trusted, '../../etc', [{ name: 'x.txt', bytes: new Uint8Array([4]) }]));
    assert.equal(validateExportMoreFilesArgs(['a'.repeat(32), [{ name: 'a', bytes: new Uint8Array(1) }]]), true);
    assert.equal(validateExportMoreFilesArgs(['A'.repeat(32), [{ name: 'a', bytes: new Uint8Array(1) }]]), false);
    assert.equal(validateExportMoreFilesArgs(['a'.repeat(32), []]), false);
  });

  it('exportFiles validates .pdf items as PDFs before writing anything', async () => {
    const out = path.join(dir, 'out2');
    await fs.mkdir(out);
    const good = await makeTextPdf(['x']);
    const r = (await make({ folder: out })[IPC_CHANNELS.exportFiles]!(trusted, [{ name: 'ok.pdf', bytes: good }, { name: 'bad.pdf', bytes: new Uint8Array([1, 2, 3]) }], 'x')) as { ok: boolean };
    assert.equal(r.ok, false);
    assert.deepEqual(await fs.readdir(out), []);
  });

  it('exportFile saves one file where the dialog says, and a cancel writes nothing', async () => {
    const target = path.join(dir, 'single.bin');
    const r = (await make({ save: target })[IPC_CHANNELS.exportFile]!(trusted, new Uint8Array([9, 9]), 'single.bin')) as { ok: boolean; names: string[] };
    assert.deepEqual(r, { ok: true, names: ['single.bin'], notes: [] });
    const c = (await make({})[IPC_CHANNELS.exportFile]!(trusted, new Uint8Array([1]), 'x.bin')) as { ok: boolean; canceled: boolean };
    assert.deepEqual([c.ok, c.canceled], [false, true]);
  });

  it('argument validation rejects malformed requests', () => {
    assert.equal(validateExportFilesArgs([[], 't']), false);
    assert.equal(validateExportFilesArgs([[{ name: 1, bytes: new Uint8Array(1) }], 't']), false);
    assert.equal(validateExportFilesArgs([[{ name: 'a', bytes: [1] }], 't']), false);
    assert.equal(validateExportFilesArgs([[{ name: 'a', bytes: new Uint8Array(1) }], 't']), true);
  });
});
