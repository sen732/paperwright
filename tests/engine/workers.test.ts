import assert from 'node:assert/strict';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PaperwrightError } from '../../src/shared/errors';
import { TaskRunner } from '../../src/workers/task-runner';
import { makeMultiPagePdf, makeTextPdf } from '../support/fixtures';

const here = path.dirname(fileURLToPath(import.meta.url));
const TEST_WORKER = path.join(here, '..', 'support', 'test.worker.ts');
const INSPECT_WORKER = path.join(here, '..', '..', 'src', 'workers', 'pdf-inspect.worker.ts');
const execArgv = ['--import', 'tsx'];

const runners: TaskRunner[] = [];
function makeRunner(workerFile: string, maxWorkers = 2, defaultTimeoutMs = 0): TaskRunner {
  const runner = new TaskRunner({ workerFile, maxWorkers, defaultTimeoutMs, execArgv });
  runners.push(runner);
  return runner;
}

after(async () => {
  await Promise.all(runners.map((r) => r.shutdown()));
});

const isCode =
  (code: string) =>
  (e: unknown): boolean =>
    e instanceof PaperwrightError && e.code === code;

describe('TaskRunner basics', () => {
  it('runs a task in a real worker thread and returns its result', async () => {
    const runner = makeRunner(TEST_WORKER);
    assert.deepEqual(await runner.run('echo', { a: 1, b: [2, 3] }), { a: 1, b: [2, 3] });
    const workerThread = await runner.run<number>('threadId', null);
    assert.ok(workerThread > 0, 'ran off the main thread');
  });

  it('propagates handler errors with their code', async () => {
    const runner = makeRunner(TEST_WORKER);
    await assert.rejects(runner.run('fail', null), isCode('invalid-pdf'));
  });

  it('rejects unknown task types', async () => {
    const runner = makeRunner(TEST_WORKER);
    await assert.rejects(runner.run('does-not-exist', null), /No handler registered/);
  });

  it('forwards progress updates in order', async () => {
    const runner = makeRunner(TEST_WORKER);
    const seen: unknown[] = [];
    const result = await runner.run('progressive', { steps: 4 }, { onProgress: (v) => seen.push(v) });
    assert.equal(result, 'done');
    assert.deepEqual(seen, [1, 2, 3, 4]);
  });

  it('never exceeds maxWorkers and still completes every queued task', async () => {
    const runner = makeRunner(TEST_WORKER, 2);
    const tasks = Array.from({ length: 6 }, () => runner.run('sleep', { ms: 40 }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const during = runner.stats;
    assert.ok(during.workers <= 2, `workers ${during.workers}`);
    assert.ok(during.busy <= 2);
    assert.ok(during.queued >= 3, `expected queueing, got ${during.queued}`);
    const results = await Promise.all(tasks);
    assert.deepEqual(results, Array(6).fill('slept'));
  });
});

describe('timeouts, cancellation and crash recovery', () => {
  it('times out a runaway task, terminates its worker and keeps serving new tasks', async () => {
    const runner = makeRunner(TEST_WORKER, 1);
    const started = Date.now();
    await assert.rejects(runner.run('spin', null, { timeoutMs: 150 }), isCode('timeout'));
    assert.ok(Date.now() - started < 5000, 'returned promptly');
    assert.equal(await runner.run('echo', 'still alive'), 'still alive');
  });

  it('cancels a running task through an AbortSignal and recovers', async () => {
    const runner = makeRunner(TEST_WORKER, 1);
    const controller = new AbortController();
    const running = runner.run('spin', null, { signal: controller.signal });
    setTimeout(() => controller.abort(), 100);
    await assert.rejects(running, isCode('cancelled'));
    assert.equal(await runner.run('echo', 42), 42);
  });

  it('cancels a queued task without ever running it', async () => {
    const runner = makeRunner(TEST_WORKER, 1);
    const blocker = runner.run('sleep', { ms: 100 });
    const controller = new AbortController();
    const queued = runner.run('echo', 'never', { signal: controller.signal });
    controller.abort();
    await assert.rejects(queued, isCode('cancelled'));
    assert.equal(await blocker, 'slept');
  });

  it('rejects immediately when the signal is already aborted', async () => {
    const runner = makeRunner(TEST_WORKER);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(runner.run('echo', 1, { signal: controller.signal }), isCode('cancelled'));
  });

  it('a crashing worker fails only its own task, and the pool recovers', async () => {
    const runner = makeRunner(TEST_WORKER, 2);
    const healthy = runner.run('sleep', { ms: 150 });
    const crashing = runner.run('crash', null);
    await assert.rejects(crashing, isCode('worker-crashed'));
    assert.equal(await healthy, 'slept', 'the other worker was unaffected');
    assert.equal(await runner.run('echo', 'recovered'), 'recovered');
  });

  it('shutdown() terminates workers and rejects pending work', async () => {
    const runner = makeRunner(TEST_WORKER, 1);
    // Callers hold handlers on their promises before shutdown rejects them.
    const running = assert.rejects(runner.run('spin', null), isCode('cancelled'));
    const queued = assert.rejects(runner.run('echo', 1), isCode('cancelled'));
    await new Promise((resolve) => setTimeout(resolve, 100));
    await runner.shutdown();
    await running;
    await queued;
    assert.deepEqual(runner.stats, { workers: 0, busy: 0, queued: 0 });
    await assert.rejects(runner.run('echo', 1), isCode('cancelled'));
  });
});

describe('PDF inspection in a background worker (real PDF engine)', () => {
  it('returns document info computed off the main thread', async () => {
    const runner = makeRunner(INSPECT_WORKER);
    const info = await runner.run<{ title: string; pageCount: number }>('inspect', {
      data: await makeTextPdf(['worker test']),
    });
    assert.equal(info.title, 'Text Fixture');
    assert.equal(info.pageCount, 1);
  });

  it('extracts every page\'s text and reports progress per page', async () => {
    const runner = makeRunner(INSPECT_WORKER);
    const progress: Array<{ page: number; total: number }> = [];
    const pages = await runner.run<string[]>(
      'extractText',
      { data: await makeMultiPagePdf(4) },
      { onProgress: (v) => progress.push(v as { page: number; total: number }) },
    );
    assert.deepEqual(pages, ['Page 1 of 4', 'Page 2 of 4', 'Page 3 of 4', 'Page 4 of 4']);
    assert.deepEqual(progress.map((p) => p.page), [1, 2, 3, 4]);
    assert.ok(progress.every((p) => p.total === 4));
  });

  it('surfaces a corrupted file as a classified error', async () => {
    const runner = makeRunner(INSPECT_WORKER);
    await assert.rejects(
      runner.run('inspect', { data: new TextEncoder().encode('%PDF-1.7\nnope') }),
      isCode('invalid-pdf'),
    );
  });
});
