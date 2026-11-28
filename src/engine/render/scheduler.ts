/**
 * A small priority scheduler with bounded concurrency and cancellation, used so
 * that visible pages render before thumbnails and scrolled-away work is dropped.
 * Lower `priority` numbers run first; equal priorities run in submission order.
 */

import { makeError } from '../../shared/errors';

export interface ScheduledTask<T> {
  promise: Promise<T>;
  /** Cancels the task whether queued or running. Safe to call repeatedly. */
  cancel(): void;
}

type TaskFn<T> = (signal: AbortSignal) => Promise<T>;

interface Entry {
  key: string;
  priority: number;
  seq: number;
  controller: AbortController;
  run: () => void;
  reject: (error: unknown) => void;
  started: boolean;
  finished: boolean;
}

export class RenderScheduler {
  private readonly concurrency: number;
  private readonly queue: Entry[] = [];
  private readonly byKey = new Map<string, Entry>();
  private active = 0;
  private seq = 0;

  constructor(concurrency = 2) {
    if (!Number.isInteger(concurrency) || concurrency < 1) {
      throw new RangeError('concurrency must be a positive integer');
    }
    this.concurrency = concurrency;
  }

  get activeCount(): number {
    return this.active;
  }

  get queuedCount(): number {
    return this.queue.length;
  }

  /**
   * Schedules a task under `key`. Scheduling a key that is already pending or
   * running cancels the previous task first (the newest request wins).
   */
  schedule<T>(key: string, priority: number, fn: TaskFn<T>): ScheduledTask<T> {
    this.cancel(key);
    const controller = new AbortController();
    let resolveOuter!: (value: T) => void;
    let rejectOuter!: (error: unknown) => void;
    const promise = new Promise<T>((resolve, reject) => {
      resolveOuter = resolve;
      rejectOuter = reject;
    });

    const entry: Entry = {
      key,
      priority,
      seq: this.seq++,
      controller,
      started: false,
      finished: false,
      reject: rejectOuter,
      run: () => {
        entry.started = true;
        this.active++;
        fn(controller.signal).then(
          (value) => {
            this.finish(entry);
            resolveOuter(value);
          },
          (error: unknown) => {
            this.finish(entry);
            rejectOuter(error);
          },
        );
      },
    };

    this.byKey.set(key, entry);
    this.queue.push(entry);
    this.queue.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
    // Callers may ignore the promise after cancelling; avoid unhandled rejections.
    promise.catch(() => undefined);
    this.pump();

    return { promise, cancel: () => this.cancelEntry(entry) };
  }

  cancel(key: string): void {
    const entry = this.byKey.get(key);
    if (entry) this.cancelEntry(entry);
  }

  cancelAll(): void {
    for (const entry of [...this.byKey.values()]) this.cancelEntry(entry);
  }

  private cancelEntry(entry: Entry): void {
    if (entry.finished) return;
    entry.controller.abort();
    if (!entry.started) {
      const index = this.queue.indexOf(entry);
      if (index !== -1) this.queue.splice(index, 1);
      entry.finished = true;
      if (this.byKey.get(entry.key) === entry) this.byKey.delete(entry.key);
      entry.reject(makeError('cancelled'));
    }
    // A running task observes the AbortSignal and settles on its own.
  }

  private finish(entry: Entry): void {
    entry.finished = true;
    this.active--;
    if (this.byKey.get(entry.key) === entry) this.byKey.delete(entry.key);
    this.pump();
  }

  private pump(): void {
    while (this.active < this.concurrency) {
      const next = this.queue.shift();
      if (!next) return;
      next.run();
    }
  }
}
