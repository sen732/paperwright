/** The conversion channels: strict validation, trusted senders only, cancellation, bounded file picking. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DocumentRegistry } from '../../src/main/documents';
import { createIpcHandlers, type OfficePort } from '../../src/main/ipc-handlers';
import { APP_ENTRY_URL } from '../../src/main/security';
import { IPC_CHANNELS, isConvertResponse, isConvertStatus, isPickedConvertFiles, validateConvertRequestArgs } from '../../src/shared/ipc';

const trusted = { senderFrame: { url: APP_ENTRY_URL } };
const evil = { senderFrame: { url: 'https://evil.example/' } };
const req = (o: Record<string, unknown> = {}) => ({ id: 'cv1', extension: 'docx', bytes: new Uint8Array([1, 2, 3]), ...o });

function make(office: Partial<OfficePort> = {}, open: string[] = []) {
  const h = createIpcHandlers({
    registry: new DocumentRegistry(),
    dialog: { showOpenDialog: async () => ({ canceled: open.length === 0, filePaths: open }), showSaveDialog: async () => ({ canceled: true }) },
    commit: async () => ({ notes: [] }) as never,
    office: { status: async () => ({ available: true, version: '24', message: '' }), toPdf: async () => new Uint8Array([37, 80, 68, 70, 45]), ...office },
  });
  return h;
}

describe('conversion IPC', () => {
  it('answers for the app only and returns the converted bytes', async () => {
    const h = make();
    assert.ok(isConvertStatus(await h[IPC_CHANNELS.convertStatus]!(trusted)));
    const r = await h[IPC_CHANNELS.convertOffice]!(trusted, req());
    assert.ok(isConvertResponse(r) && r.ok);
    await assert.rejects(h[IPC_CHANNELS.convertStatus]!(evil));
    await assert.rejects(h[IPC_CHANNELS.convertOffice]!(evil, req()));
    await assert.rejects(h[IPC_CHANNELS.convertCancel]!(evil, 'cv1'));
    await assert.rejects(h[IPC_CHANNELS.pickConvertFiles]!(evil));
  });

  it('rejects malformed requests and extensions it does not convert', async () => {
    const h = make();
    const bad: unknown[][] = [[], [req({ id: '../x' })], [req({ extension: 'exe' })], [req({ extension: 'docx; calc' })], [req({ extension: 'DOCX' })], [req({ bytes: [1, 2] })], [req({ bytes: new Uint8Array(0) })], [req(), req()]];
    for (const args of bad) await assert.rejects(h[IPC_CHANNELS.convertOffice]!(trusted, ...args), JSON.stringify(args).slice(0, 60));
    assert.ok(!validateConvertRequestArgs([null]));
  });

  it('reports a converter failure as a message and stops a running conversion when asked', async () => {
    const failing = make({ toPdf: async () => { throw new Error('The converter could not read this file.'); } });
    assert.deepEqual(await failing[IPC_CHANNELS.convertOffice]!(trusted, req()), { ok: false, message: 'The converter could not read this file.' });
    let started!: () => void;
    const running = new Promise<void>((r) => (started = r));
    const slow = make({ toPdf: (_b, _e, signal) => new Promise((_res, rej) => { started(); signal.addEventListener('abort', () => rej(new Error('The conversion was cancelled.'))); }) });
    const p = slow[IPC_CHANNELS.convertOffice]!(trusted, req({ id: 'slow' }));
    await running;
    await slow[IPC_CHANNELS.convertCancel]!(trusted, 'slow');
    assert.deepEqual(await p, { ok: false, message: 'The conversion was cancelled.' });
    await assert.rejects(slow[IPC_CHANNELS.convertCancel]!(trusted, 'bad id'));
  });

  it('picks several files, each read or explained, and reports nothing when cancelled', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pw-pick-'));
    try {
      const a = path.join(dir, 'a.txt');
      await fs.writeFile(a, 'hello');
      const folder = path.join(dir, 'folder');
      await fs.mkdir(folder);
      const r = await make({}, [a, folder, path.join(dir, 'missing.png')])[IPC_CHANNELS.pickConvertFiles]!(trusted);
      assert.ok(isPickedConvertFiles(r) && !r.canceled);
      assert.deepEqual(r.files.map((f) => [f.name, f.ok]), [['a.txt', true], ['folder', false], ['missing.png', false]]);
      assert.deepEqual(await make()[IPC_CHANNELS.pickConvertFiles]!(trusted), { canceled: true, files: [] });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
