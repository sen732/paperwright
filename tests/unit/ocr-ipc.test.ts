/** The recognition channels: strict validation, trusted senders only, cancellation, and no way to reach anything but the engine. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DocumentRegistry } from '../../src/main/documents';
import { createIpcHandlers, type OcrPort } from '../../src/main/ipc-handlers';
import { APP_ENTRY_URL } from '../../src/main/security';
import { IPC_CHANNELS, isOcrResponse, isOcrStatus, validateOcrCancelArgs, validateOcrRequestArgs } from '../../src/shared/ipc';

const trusted = { senderFrame: { url: APP_ENTRY_URL } };
const evil = { senderFrame: { url: 'https://evil.example/' } };
const png = new Uint8Array([137, 80, 78, 71]);
const req = (o: Record<string, unknown> = {}) => ({ id: 'run1', png, languages: ['eng'], psm: 3, dpi: 300, orientation: false, ...o });

function make(port: Partial<OcrPort> = {}) {
  const seen: Array<{ languages: string[]; psm: number; dpi: number }> = [];
  const ocr: OcrPort = {
    status: async () => ({ available: true, version: '5', languages: ['eng', 'deu'], orientation: true, message: '' }),
    recognize: async (_png, o) => {
      seen.push({ languages: o.languages, psm: o.psm, dpi: o.dpi });
      return 'level\tpage_num\n';
    },
    orientation: async () => ({ rotate: 90, confidence: 5 }),
    ...port,
  };
  const h = createIpcHandlers({ registry: new DocumentRegistry(), dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showSaveDialog: async () => ({ canceled: true }) }, commit: async () => ({ notes: [] }) as never, ocr });
  return { h, seen };
}

describe('recognition IPC', () => {
  it('answers status and recognition for the app only', async () => {
    const { h, seen } = make();
    assert.ok(isOcrStatus(await h[IPC_CHANNELS.ocrStatus]!(trusted)));
    const r = await h[IPC_CHANNELS.ocrRecognize]!(trusted, req());
    assert.ok(isOcrResponse(r) && r.ok && r.tsv.startsWith('level'));
    assert.deepEqual(seen, [{ languages: ['eng'], psm: 3, dpi: 300 }]);
    const o = await h[IPC_CHANNELS.ocrRecognize]!(trusted, req({ orientation: true }));
    assert.deepEqual(o, { ok: true, tsv: '', rotate: 90, rotateConfidence: 5 });
    assert.equal(seen.length, 1, 'orientation alone does not read the page');
    await assert.rejects(h[IPC_CHANNELS.ocrStatus]!(evil));
    await assert.rejects(h[IPC_CHANNELS.ocrRecognize]!(evil, req()));
    await assert.rejects(h[IPC_CHANNELS.ocrCancel]!(evil, 'run1'));
  });

  it('rejects malformed requests before anything runs', async () => {
    const { h, seen } = make();
    const bad: unknown[][] = [
      [],
      [req({ id: '../x' })],
      [req({ id: '' })],
      [req({ png: [1, 2] })],
      [req({ png: new Uint8Array(0) })],
      [req({ languages: [] })],
      [req({ languages: ['eng; calc'] })],
      [req({ languages: ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((x) => `x${x}`) })],
      [req({ languages: [3] })],
      [req({ psm: 1.5 })],
      [req({ dpi: '300' })],
      [req({ orientation: 'yes' })],
      [req(), req()],
    ];
    for (const args of bad) await assert.rejects(h[IPC_CHANNELS.ocrRecognize]!(trusted, ...args), JSON.stringify(args).slice(0, 60));
    assert.equal(seen.length, 0);
    assert.ok(!validateOcrRequestArgs([null]));
    assert.ok(!validateOcrCancelArgs(['a b']));
    assert.ok(validateOcrCancelArgs(['run_1-x']));
  });

  it('reports an engine failure as a message, and stops a running recognition when asked', async () => {
    const { h } = make({ recognize: async () => { throw new Error('The recognition engine failed (code 1)'); } });
    assert.deepEqual(await h[IPC_CHANNELS.ocrRecognize]!(trusted, req()), { ok: false, message: 'The recognition engine failed (code 1)' });
    let started!: () => void;
    const running = new Promise<void>((r) => (started = r));
    const slow = make({
      recognize: (_p, o) =>
        new Promise((_res, rej) => {
          started();
          o.signal.addEventListener('abort', () => rej(new Error('Recognition was cancelled.')));
        }),
    });
    const p = slow.h[IPC_CHANNELS.ocrRecognize]!(trusted, req({ id: 'slow1' }));
    await running;
    await slow.h[IPC_CHANNELS.ocrCancel]!(trusted, 'slow1');
    assert.deepEqual(await p, { ok: false, message: 'Recognition was cancelled.' });
  });
});
