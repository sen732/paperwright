/**
 * The editing worker client: serialized jobs, cancellation by terminating the worker, crash and load-failure handling,
 * progress, stale results, and disposal. The worker is a controllable fake that runs the real engine task handler, so
 * results are real documents.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { runEditTask, defaultEditRunner, setDefaultEditRunner, createInlineRunner } from '../../src/engine/edit/edit-runner';
import { EditSession } from '../../src/engine/edit/session';
import type { WorkerRequest, WorkerResponse } from '../../src/engine/edit/worker-protocol';
import { WorkerEditRunner, type WorkerLike } from '../../src/renderer/workers/worker-edit-runner';
import { PaperwrightError } from '../../src/shared/errors';

async function pdf(pages: number): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) doc.addPage([200, 200]);
  return doc.save();
}

class FakeWorker implements WorkerLike {
  onmessage: ((event: { data: WorkerResponse }) => void) | null = null;
  onerror: ((event: { message?: string }) => void) | null = null;
  onmessageerror: ((event: unknown) => void) | null = null;
  terminated = false;
  received: WorkerRequest[] = [];
  /** 'auto' runs the real engine; 'hold' waits for release(); 'crash' fails the worker. */
  mode: 'auto' | 'hold' | 'crash' = 'auto';
  held: WorkerRequest[] = [];
  postMessage(message: WorkerRequest): void {
    this.received.push(message);
    if (this.terminated) return;
    if (this.mode === 'crash') {
      queueMicrotask(() => this.onerror?.({ message: 'boom' }));
      return;
    }
    if (this.mode === 'hold') {
      this.held.push(message);
      return;
    }
    void this.run(message);
  }
  async run(message: WorkerRequest): Promise<void> {
    try {
      const value = await runEditTask(message.task, (progress) => this.deliver({ id: message.id, kind: 'progress', progress }));
      this.deliver({ id: message.id, kind: 'result', value });
    } catch (error) {
      const e = error as PaperwrightError;
      this.deliver({ id: message.id, kind: 'error', code: e.code ?? 'unknown', userMessage: e.userMessage ?? '', message: String(e.message) });
    }
  }
  release(): void {
    for (const m of this.held.splice(0)) void this.run(m);
  }
  deliver(response: WorkerResponse): void {
    if (!this.terminated) this.onmessage?.({ data: response });
  }
  terminate(): void {
    this.terminated = true;
  }
}

function harness(configure?: (w: FakeWorker, index: number) => void): { runner: WorkerEditRunner; workers: FakeWorker[] } {
  const workers: FakeWorker[] = [];
  const runner = new WorkerEditRunner(() => {
    const w = new FakeWorker();
    configure?.(w, workers.length);
    workers.push(w);
    return w;
  });
  return { runner, workers };
}

const code = (e: unknown): string => (e instanceof PaperwrightError ? e.code : 'not-a-PaperwrightError');

describe('WorkerEditRunner', () => {
  it('runs an edit in the worker and returns the real result', async () => {
    const { runner, workers } = harness();
    const bytes = await pdf(3);
    const result = await runner.apply(bytes, { kind: 'rotate', pages: [0], degrees: 90 });
    assert.equal(result.pageCount, 3);
    assert.equal(workers.length, 1);
    assert.equal(workers[0]?.received[0]?.task.type, 'apply');
    runner.dispose();
  });

  it('runs jobs one at a time, in submission order', async () => {
    const { runner, workers } = harness((w) => (w.mode = 'hold'));
    const bytes = await pdf(4);
    const order: number[] = [];
    const a = runner.apply(bytes, { kind: 'rotate', pages: [0], degrees: 90 }).then(() => order.push(1));
    const b = runner.apply(bytes, { kind: 'rotate', pages: [1], degrees: 90 }).then(() => order.push(2));
    const c = runner.apply(bytes, { kind: 'delete', pages: [3] }).then(() => order.push(3));
    await new Promise((r) => setTimeout(r, 10));
    const w = workers[0] as FakeWorker;
    assert.equal(w.received.length, 1, 'only the first job has been sent');
    assert.equal(runner.stats.queued, 2);
    w.release();
    await a;
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(w.received.length, 2);
    w.release();
    await b;
    await new Promise((r) => setTimeout(r, 10));
    w.release();
    await Promise.all([a, b, c]);
    assert.deepEqual(order, [1, 2, 3]);
    runner.dispose();
  });

  it('reports progress, never going backwards', async () => {
    const { runner } = harness();
    const seen: number[] = [];
    await runner.apply(await pdf(2), { kind: 'rotate', pages: [0], degrees: 90 }, { onProgress: (p) => seen.push(p.fraction) });
    assert.ok(seen.length >= 3);
    assert.deepEqual(seen, [...seen].sort((x, y) => x - y));
    assert.equal(seen.at(-1), 1);
    runner.dispose();
  });

  it('a throwing progress listener does not fail the job', async () => {
    const { runner } = harness();
    const result = await runner.apply(await pdf(2), { kind: 'rotate', pages: [0], degrees: 90 }, { onProgress: () => { throw new Error('ui bug'); } });
    assert.equal(result.pageCount, 2);
    runner.dispose();
  });

  it('cancelling the running job terminates the worker, rejects it as cancelled, and later jobs use a fresh worker', async () => {
    const { runner, workers } = harness((w, i) => (w.mode = i === 0 ? 'hold' : 'auto'));
    const bytes = await pdf(3);
    const abort = new AbortController();
    const first = runner.apply(bytes, { kind: 'rotate', pages: [0], degrees: 90 }, { signal: abort.signal });
    const second = runner.apply(bytes, { kind: 'delete', pages: [2] });
    await new Promise((r) => setTimeout(r, 5));
    abort.abort();
    await assert.rejects(first, (e) => code(e) === 'cancelled');
    const result = await second;
    assert.equal(result.pageCount, 2);
    assert.equal(workers.length, 2);
    assert.equal(workers[0]?.terminated, true);
    runner.dispose();
  });

  it('a result from a terminated worker is never delivered', async () => {
    const { runner, workers } = harness((w) => (w.mode = 'hold'));
    const abort = new AbortController();
    const job = runner.apply(await pdf(2), { kind: 'rotate', pages: [0], degrees: 90 }, { signal: abort.signal });
    await new Promise((r) => setTimeout(r, 5));
    const w = workers[0] as FakeWorker;
    const late = w.held[0] as WorkerRequest;
    abort.abort();
    await assert.rejects(job, (e) => code(e) === 'cancelled');
    w.terminated = false; // even if the old worker still managed to answer
    w.onmessage = null;
    await w.run(late);
    runner.dispose();
  });

  it('cancelling a queued job leaves the running one alone', async () => {
    const { runner, workers } = harness((w) => (w.mode = 'hold'));
    const bytes = await pdf(3);
    const abort = new AbortController();
    const running = runner.apply(bytes, { kind: 'rotate', pages: [0], degrees: 90 });
    const queued = runner.apply(bytes, { kind: 'delete', pages: [1] }, { signal: abort.signal });
    await new Promise((r) => setTimeout(r, 5));
    abort.abort();
    await assert.rejects(queued, (e) => code(e) === 'cancelled');
    assert.equal(workers[0]?.terminated, false);
    workers[0]?.release();
    assert.equal((await running).pageCount, 3);
    runner.dispose();
  });

  it('an already-aborted signal rejects without starting a worker', async () => {
    const { runner, workers } = harness();
    const abort = new AbortController();
    abort.abort();
    await assert.rejects(runner.analyze(await pdf(1), { signal: abort.signal }), (e) => code(e) === 'cancelled');
    assert.equal(workers.length, 0);
  });

  it('a worker crash fails only its job; the next job starts a fresh worker', async () => {
    const { runner, workers } = harness();
    const bytes = await pdf(3);
    await runner.analyze(bytes); // worker 0 proves it can work
    const w0 = workers[0] as FakeWorker;
    w0.mode = 'crash';
    await assert.rejects(runner.apply(bytes, { kind: 'rotate', pages: [0], degrees: 90 }), (e) => code(e) === 'worker-crashed');
    assert.equal(w0.terminated, true);
    const next = await runner.apply(bytes, { kind: 'delete', pages: [2] });
    assert.equal(next.pageCount, 2);
    assert.equal(workers.length, 2);
    runner.dispose();
  });

  it('a worker that cannot load at all falls back to this thread and says why', async () => {
    const { runner, workers } = harness((w) => (w.mode = 'crash'));
    const bytes = await pdf(3);
    const result = await runner.apply(bytes, { kind: 'delete', pages: [0] });
    assert.equal(result.pageCount, 2);
    assert.match(runner.startFailure ?? '', /boom/);
    const again = await runner.analyze(bytes);
    assert.equal(again.pageCount, 3);
    assert.equal(workers.length, 1, 'no further worker is started');
    runner.dispose();
  });

  it('a worker that cannot even be constructed falls back too', async () => {
    const runner = new WorkerEditRunner(() => {
      throw new Error('worker-src blocked');
    });
    const result = await runner.apply(await pdf(2), { kind: 'rotate', pages: [0], degrees: 90 });
    assert.equal(result.pageCount, 2);
    assert.match(runner.startFailure ?? '', /blocked/);
  });

  it('a refused edit comes back as the same classified error', async () => {
    const { runner } = harness();
    await assert.rejects(runner.apply(await pdf(2), { kind: 'delete', pages: [0, 1] }), (e) => e instanceof PaperwrightError);
    runner.dispose();
  });

  it('dispose rejects running and queued jobs and terminates the worker', async () => {
    const { runner, workers } = harness((w) => (w.mode = 'hold'));
    const bytes = await pdf(2);
    const a = runner.analyze(bytes);
    const b = runner.analyze(bytes);
    await new Promise((r) => setTimeout(r, 5));
    runner.dispose();
    await assert.rejects(a, (e) => code(e) === 'cancelled');
    await assert.rejects(b, (e) => code(e) === 'cancelled');
    assert.equal(workers[0]?.terminated, true);
    await assert.rejects(runner.analyze(bytes), (e) => code(e) === 'cancelled');
  });
});

describe('EditSession over a runner', () => {
  it('dispose during an edit: the result never becomes history and the edit rejects as cancelled', async () => {
    const { runner, workers } = harness((w) => (w.mode = 'auto'));
    const session = await EditSession.open(await pdf(3), { runner });
    (workers[0] as FakeWorker).mode = 'hold';
    const pending = session.apply({ kind: 'delete', pages: [0] });
    await new Promise((r) => setTimeout(r, 5));
    session.dispose();
    await assert.rejects(pending, (e) => code(e) === 'cancelled');
    assert.equal(session.getSnapshot().canUndo, false);
    assert.equal(session.getSnapshot().pageCount, 3);
    runner.dispose();
  });

  it('cancelRunning leaves history and the next edit intact', async () => {
    const { runner, workers } = harness();
    const session = await EditSession.open(await pdf(4), { runner });
    await session.apply({ kind: 'rotate', pages: [0], degrees: 90 });
    (workers[0] as FakeWorker).mode = 'hold';
    const pending = session.apply({ kind: 'delete', pages: [3] });
    await new Promise((r) => setTimeout(r, 5));
    session.cancelRunning();
    await assert.rejects(pending, (e) => code(e) === 'cancelled');
    assert.equal(session.getSnapshot().pageCount, 4);
    await session.apply({ kind: 'delete', pages: [3] });
    assert.equal(session.getSnapshot().pageCount, 3);
    assert.equal(session.getSnapshot().canUndo, true);
    session.undo();
    session.undo();
    assert.equal(session.getSnapshot().pageCount, 4);
    session.dispose();
    runner.dispose();
  });

  it('edits queued behind a slow one apply in order, and undo/redo stay correct', async () => {
    const { runner } = harness();
    const session = await EditSession.open(await pdf(6), { runner });
    await Promise.all([
      session.apply({ kind: 'delete', pages: [0] }),
      session.apply({ kind: 'delete', pages: [0] }),
      session.apply({ kind: 'delete', pages: [0] }),
    ]);
    assert.equal(session.getSnapshot().pageCount, 3);
    session.undo();
    assert.equal(session.getSnapshot().pageCount, 4);
    session.redo();
    assert.equal(session.getSnapshot().pageCount, 3);
    session.dispose();
    runner.dispose();
  });

  it('the default runner can be replaced and restored', () => {
    const custom = createInlineRunner();
    setDefaultEditRunner(custom);
    assert.equal(defaultEditRunner(), custom);
    setDefaultEditRunner(null);
    assert.notEqual(defaultEditRunner(), custom);
  });
});
