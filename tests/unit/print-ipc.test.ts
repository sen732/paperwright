/** The print channel: trusted senders only, strict validation, and what is asked of the system's printing. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createPrintHandlers, printOptions, type PrintableContents, type SystemPrintOptions } from '../../src/main/print';
import { APP_ENTRY_URL } from '../../src/main/security';
import { IPC_CHANNELS, isPrintResult, validatePrintArgs } from '../../src/shared/ipc';

const request = { width: 612, height: 792, copies: 2, grey: false };
const handler = createPrintHandlers()[IPC_CHANNELS.print];

function contents(success: boolean, reason = ''): { sender: PrintableContents; seen: SystemPrintOptions[] } {
  const seen: SystemPrintOptions[] = [];
  return { seen, sender: { print: (options, callback) => { seen.push(options); callback(success, reason); } } };
}

describe('print IPC', () => {
  it('opens the system dialog with the paper, copies and colour that were chosen', async () => {
    const c = contents(true);
    const r = await handler({ senderFrame: { url: APP_ENTRY_URL }, sender: c.sender }, request);
    assert.deepEqual(r, { ok: true });
    assert.deepEqual(c.seen, [{ silent: false, printBackground: true, color: true, copies: 2, collate: true, landscape: false, margins: { marginType: 'none' }, pageSize: { width: 215900, height: 279400 } }]);
  });

  it('describes sideways paper upright plus a turn', () => {
    const o = printOptions({ ...request, width: 792, height: 612, grey: true });
    assert.equal(o.landscape, true);
    assert.deepEqual(o.pageSize, { width: 215900, height: 279400 });
    assert.equal(o.color, false);
  });

  it('tells cancelling apart from failing', async () => {
    const event = (c: PrintableContents) => ({ senderFrame: { url: APP_ENTRY_URL }, sender: c });
    const cancelled = await handler(event(contents(false, 'Print job canceled').sender), request);
    assert.ok(isPrintResult(cancelled) && !cancelled.ok && cancelled.canceled);
    const failed = await handler(event(contents(false, 'Invalid printer settings').sender), request);
    assert.ok(isPrintResult(failed) && !failed.ok && !failed.canceled && /Invalid printer settings/.test(failed.message));
  });

  it('refuses other senders and malformed requests before printing', async () => {
    const c = contents(true);
    await assert.rejects(handler({ senderFrame: { url: 'https://evil.example/' }, sender: c.sender }, request));
    await assert.rejects(handler({ senderFrame: { url: APP_ENTRY_URL } }, request));
    for (const bad of [undefined, null, {}, { ...request, silent: true }, { ...request, copies: 0 }, { ...request, copies: 1.5 }, { ...request, copies: 1000 }, { ...request, width: 1 }, { ...request, height: Number.NaN }, { ...request, grey: 'yes' }]) {
      await assert.rejects(handler({ senderFrame: { url: APP_ENTRY_URL }, sender: c.sender }, bad));
    }
    assert.equal(validatePrintArgs([request, 1]), false);
    assert.equal(c.seen.length, 0);
  });
});
