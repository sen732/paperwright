import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { RenderScheduler } from '../../src/engine/render/scheduler';

const tick = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A task that stays pending until released, recording when it starts. */
function gate() {
  let release!: () => void;
  const opened = new Promise<void>((resolve) => (release = resolve));
  return { opened, release };
}

describe('RenderScheduler', () => {
  it('rejects invalid concurrency', () => {
    assert.throws(() => new RenderScheduler(0), RangeError);
    assert.throws(() => new RenderScheduler(1.5), RangeError);
  });

  it('never runs more tasks than the concurrency limit', async () => {
    const scheduler = new RenderScheduler(2);
    let running = 0;
    let peak = 0;
    const tasks = Array.from({ length: 8 }, (_, i) =>
      scheduler.schedule(`t${i}`, 0, async () => {
        running++;
        peak = Math.max(peak, running);
        await tick(5);
        running--;
        return i;
      }).promise,
    );
    const results = await Promise.all(tasks);
    assert.deepEqual(results, [0, 1, 2, 3, 4, 5, 6, 7]);
    assert.equal(peak, 2);
    assert.equal(scheduler.activeCount, 0);
    assert.equal(scheduler.queuedCount, 0);
  });

  it('runs lower priority numbers first and FIFO within a priority', async () => {
    const scheduler = new RenderScheduler(1);
    const order: string[] = [];
    const blocker = gate();
    const first = scheduler.schedule('blocker', 0, async () => {
      await blocker.opened;
    });
    const run = (key: string, priority: number) =>
      scheduler.schedule(key, priority, async () => {
        order.push(key);
      }).promise;
    const rest = [run('low-a', 10), run('high', 1), run('low-b', 10), run('mid', 5)];
    blocker.release();
    await first.promise;
    await Promise.all(rest);
    assert.deepEqual(order, ['high', 'mid', 'low-a', 'low-b']);
  });

  it('cancelling a queued task rejects it as cancelled and never runs it', async () => {
    const scheduler = new RenderScheduler(1);
    const blocker = gate();
    scheduler.schedule('blocker', 0, () => blocker.opened);
    let ran = false;
    const queued = scheduler.schedule('queued', 1, async () => {
      ran = true;
    });
    queued.cancel();
    await assert.rejects(queued.promise, (e: unknown) => (e as { code?: string }).code === 'cancelled');
    blocker.release();
    await tick(10);
    assert.equal(ran, false);
    assert.equal(scheduler.queuedCount, 0);
  });

  it('aborts the signal of a running task when cancelled', async () => {
    const scheduler = new RenderScheduler(1);
    let sawAbort = false;
    const started = gate();
    const task = scheduler.schedule('running', 0, async (signal) => {
      started.release();
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()));
      sawAbort = signal.aborted;
    });
    await started.opened;
    task.cancel();
    await task.promise;
    assert.equal(sawAbort, true);
    assert.equal(scheduler.activeCount, 0);
  });

  it('re-scheduling a key cancels the older task (newest wins)', async () => {
    const scheduler = new RenderScheduler(1);
    const blocker = gate();
    scheduler.schedule('blocker', 0, () => blocker.opened);
    const older = scheduler.schedule('page-3', 5, async () => 'old');
    const newer = scheduler.schedule('page-3', 5, async () => 'new');
    await assert.rejects(older.promise, (e: unknown) => (e as { code?: string }).code === 'cancelled');
    blocker.release();
    assert.equal(await newer.promise, 'new');
  });

  it('a failing task frees its slot', async () => {
    const scheduler = new RenderScheduler(1);
    const bad = scheduler.schedule('bad', 0, async () => {
      throw new Error('boom');
    });
    const good = scheduler.schedule('good', 0, async () => 'ok');
    await assert.rejects(bad.promise, /boom/);
    assert.equal(await good.promise, 'ok');
    assert.equal(scheduler.activeCount, 0);
  });

  it('cancelAll clears every pending task', async () => {
    const scheduler = new RenderScheduler(1);
    const blocker = gate();
    scheduler.schedule('blocker', 0, () => blocker.opened).promise.catch(() => undefined);
    const queued = [1, 2, 3].map((n) => scheduler.schedule(`q${n}`, n, async () => n));
    scheduler.cancelAll();
    for (const q of queued) {
      await assert.rejects(q.promise, (e: unknown) => (e as { code?: string }).code === 'cancelled');
    }
    assert.equal(scheduler.queuedCount, 0);
    blocker.release();
  });
});
