/**
 * TaskRunner: runs named tasks on a bounded pool of worker threads.
 *
 * Guarantees:
 *  - at most `maxWorkers` tasks execute at once; extra tasks queue (FIFO);
 *  - each task can time out or be cancelled with an AbortSignal, which
 *    terminates the worker running it (stopping runaway work);
 *  - a worker that crashes rejects only its own task with `worker-crashed`,
 *    and the pool recovers by starting a fresh worker on demand;
 *  - shutdown() terminates every worker and rejects anything still queued.
 */

import { Worker } from 'node:worker_threads';
import { PaperwrightError, makeError } from '../shared/errors';
import type { TaskRequest, TaskResponse } from './protocol';

export interface TaskRunnerOptions {
  /** Path or file URL of the worker module (compiled .js/.mjs, or .ts under tsx). */
  workerFile: string | URL;
  maxWorkers?: number;
  /** Applied to every task unless overridden. 0 or undefined disables the timeout. */
  defaultTimeoutMs?: number;
  /** Extra Node flags for workers; defaults to the parent's (so tsx loaders carry over). */
  execArgv?: string[];
}

export interface RunOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (value: unknown) => void;
}

interface Slot {
  worker: Worker;
  current: PendingTask | null;
  dead: boolean;
}

interface PendingTask {
  id: number;
  type: string;
  payload: unknown;
  options: RunOptions;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  timer: NodeJS.Timeout | null;
  abortListener: (() => void) | null;
  settled: boolean;
}

export class TaskRunner {
  private readonly options: TaskRunnerOptions;
  private readonly maxWorkers: number;
  private readonly slots = new Set<Slot>();
  private readonly queue: PendingTask[] = [];
  private nextId = 1;
  private closed = false;

  constructor(options: TaskRunnerOptions) {
    this.options = options;
    this.maxWorkers = options.maxWorkers ?? 2;
    if (!Number.isInteger(this.maxWorkers) || this.maxWorkers < 1) {
      throw new RangeError('maxWorkers must be a positive integer');
    }
  }

  get stats(): { workers: number; busy: number; queued: number } {
    let busy = 0;
    for (const slot of this.slots) if (slot.current) busy++;
    return { workers: this.slots.size, busy, queued: this.queue.length };
  }

  run<T = unknown>(type: string, payload: unknown, options: RunOptions = {}): Promise<T> {
    if (this.closed) return Promise.reject(makeError('cancelled'));
    if (options.signal?.aborted) return Promise.reject(makeError('cancelled'));

    return new Promise<T>((resolve, reject) => {
      const task: PendingTask = {
        id: this.nextId++,
        type,
        payload,
        options,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer: null,
        abortListener: null,
        settled: false,
      };
      if (options.signal) {
        task.abortListener = () => this.abortTask(task);
        options.signal.addEventListener('abort', task.abortListener, { once: true });
      }
      this.queue.push(task);
      this.pump();
    });
  }

  /** Terminates all workers and rejects queued and running tasks. */
  async shutdown(): Promise<void> {
    this.closed = true;
    for (const task of [...this.queue]) this.settle(task, 'reject', makeError('cancelled'));
    this.queue.length = 0;
    const terminations: Promise<number>[] = [];
    for (const slot of [...this.slots]) {
      if (slot.current) this.settle(slot.current, 'reject', makeError('cancelled'));
      terminations.push(this.retire(slot));
    }
    await Promise.all(terminations);
  }

  // -- internals ------------------------------------------------------------

  private pump(): void {
    while (this.queue.length > 0) {
      const slot = this.idleSlot() ?? this.spawnIfAllowed();
      if (!slot) return;
      const task = this.queue.shift();
      if (!task) return;
      if (task.settled) continue;
      this.dispatch(slot, task);
    }
  }

  private idleSlot(): Slot | undefined {
    for (const slot of this.slots) if (!slot.current && !slot.dead) return slot;
    return undefined;
  }

  private spawnIfAllowed(): Slot | undefined {
    if (this.slots.size >= this.maxWorkers) return undefined;
    const worker = new Worker(this.options.workerFile, {
      execArgv: this.options.execArgv ?? process.execArgv,
    });
    const slot: Slot = { worker, current: null, dead: false };
    worker.on('message', (response: TaskResponse) => this.onMessage(slot, response));
    worker.on('error', (error: Error) => this.onWorkerFailure(slot, error));
    worker.on('exit', (code) => {
      this.onWorkerFailure(slot, new Error(`worker exited with code ${code}`));
    });
    this.slots.add(slot);
    return slot;
  }

  private dispatch(slot: Slot, task: PendingTask): void {
    slot.current = task;
    const timeoutMs = task.options.timeoutMs ?? this.options.defaultTimeoutMs ?? 0;
    if (timeoutMs > 0) {
      task.timer = setTimeout(() => {
        this.settle(task, 'reject', makeError('timeout'));
        void this.retire(slot).then(() => this.pump());
      }, timeoutMs);
    }
    const request: TaskRequest = { id: task.id, type: task.type, payload: task.payload };
    slot.worker.postMessage(request);
  }

  private onMessage(slot: Slot, response: TaskResponse): void {
    const task = slot.current;
    if (!task || task.id !== response.id) return;
    if (response.kind === 'progress') {
      task.options.onProgress?.(response.value);
      return;
    }
    slot.current = null;
    if (response.kind === 'result') {
      this.settle(task, 'resolve', response.value);
    } else {
      const known = response.code && isKnownCode(response.code) ? response.code : 'unknown';
      this.settle(
        task,
        'reject',
        new PaperwrightError(known, response.message, { cause: { name: response.name } }),
      );
    }
    this.pump();
  }

  private onWorkerFailure(slot: Slot, error: Error): void {
    if (slot.dead) return;
    slot.dead = true;
    this.slots.delete(slot);
    const task = slot.current;
    slot.current = null;
    if (task && !task.settled) {
      this.settle(task, 'reject', makeError('worker-crashed', error));
    }
    if (!this.closed) this.pump();
  }

  private abortTask(task: PendingTask): void {
    if (task.settled) return;
    const slot = [...this.slots].find((s) => s.current === task);
    this.settle(task, 'reject', makeError('cancelled'));
    const queued = this.queue.indexOf(task);
    if (queued !== -1) this.queue.splice(queued, 1);
    if (slot) void this.retire(slot).then(() => this.pump());
  }

  /** Removes a slot from the pool and terminates its worker. */
  private retire(slot: Slot): Promise<number> {
    slot.dead = true;
    slot.current = null;
    this.slots.delete(slot);
    return slot.worker.terminate();
  }

  private settle(task: PendingTask, how: 'resolve' | 'reject', value: unknown): void {
    if (task.settled) return;
    task.settled = true;
    if (task.timer) clearTimeout(task.timer);
    if (task.abortListener && task.options.signal) {
      task.options.signal.removeEventListener('abort', task.abortListener);
    }
    if (how === 'resolve') task.resolve(value);
    else task.reject(value);
  }
}

const KNOWN_CODES = new Set<string>([
  'empty-file',
  'not-a-pdf',
  'invalid-pdf',
  'password-required',
  'incorrect-password',
  'file-too-large',
  'read-failed',
  'invalid-page',
  'document-destroyed',
  'cancelled',
  'timeout',
  'worker-crashed',
  'invalid-request',
  'unknown',
]);

function isKnownCode(code: string): code is import('../shared/errors').PaperwrightErrorCode {
  return KNOWN_CODES.has(code);
}
