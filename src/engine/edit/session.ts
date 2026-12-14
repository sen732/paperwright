/**
 * EditSession: one document's editing state. It owns the current bytes, an
 * undo/redo history, and "unsaved changes" tracking. Operations are applied
 * one at a time; a failed operation leaves everything exactly as it was.
 *
 * History stores whole-document snapshots (each already validated). That is
 * deliberately simple and robust; memory is bounded by `maxHistoryBytes` and
 * `maxHistoryDepth`, and the oldest snapshots are dropped first.
 */

import { PaperwrightError, makeError } from '../../shared/errors';
import type { Refusal } from './analyze';
import { defaultEditRunner, type EditRunner } from './edit-runner';
import type { EditOperation, EditOptions, EditProgress, EditResult, EditWarning } from './types';

/** How the pages of one state relate to the pages of the state shown before it (what a viewer needs to update in place). */
export interface PageTransition {
  /** For each page of the new state, its index in the previous state, or -1 if the page has to be drawn from scratch. */
  pageMap: number[];
  /** Pages (new indices) that keep their place in `pageMap` but must be redrawn. */
  changedPages: number[];
}

/** The transition that undoes `forward` (new state back to the previous one). */
export function invertTransition(forward: PageTransition, previousPageCount: number): PageTransition {
  const pageMap: number[] = new Array<number>(previousPageCount).fill(-1);
  forward.pageMap.forEach((old, i) => {
    if (old >= 0 && old < previousPageCount) pageMap[old] = i;
  });
  const changed = new Set(forward.changedPages);
  const changedPages = pageMap.flatMap((i, j) => (i >= 0 && changed.has(i) ? [j] : []));
  return { pageMap, changedPages };
}

interface State {
  id: number;
  bytes: Uint8Array;
  pageCount: number;
  /** What produced this state (shown as "Undo <label>"). */
  label: string;
  /** Relation to the state before it (absent for the opened state). */
  fromPrevious?: PageTransition;
}

export interface SessionSnapshot {
  /** Identifier of the current state; changes with every edit, undo and redo. */
  revision: number;
  pageCount: number;
  editable: boolean;
  refusals: readonly Refusal[];
  canUndo: boolean;
  canRedo: boolean;
  undoLabel: string | null;
  redoLabel: string | null;
  /** True when the current state differs from the last saved (or opened) state. */
  dirty: boolean;
  /** True once old history had to be discarded to stay within the memory limit. */
  historyTrimmed: boolean;
  /** True while an operation is running. */
  busy: boolean;
}

export interface EditSessionOptions extends Pick<EditOptions, 'now'> {
  maxHistoryDepth?: number;
  maxHistoryBytes?: number;
  /** Where the work runs: inline by default, a worker in the desktop app. */
  runner?: EditRunner;
  /** Start with the document marked as having unsaved changes (work recovered after a crash). */
  startUnsaved?: boolean;
}

type Listener = () => void;

export class EditSession {
  private states: State[];
  private cursor = 0;
  private savedId: number;
  private nextId = 1;
  private trimmed = false;
  private running = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<Listener>();
  private snapshot: SessionSnapshot;
  private moved: PageTransition | null = null;
  private disposed = false;
  private readonly aborts = new Set<AbortController>();

  private constructor(
    initial: Uint8Array,
    pageCount: number,
    private readonly refusals: readonly Refusal[],
    private readonly options: EditSessionOptions,
  ) {
    this.states = [{ id: 0, bytes: initial, pageCount, label: 'Open' }];
    // A document recovered after a crash differs from the file on disk even before any new edit.
    this.savedId = options.startUnsaved ? -1 : 0;
    this.snapshot = this.compute();
  }

  /** Analyses the bytes; a document that may not be edited is opened read-only with its reasons. */
  static async open(bytes: Uint8Array, options: EditSessionOptions = {}): Promise<EditSession> {
    const runner = options.runner ?? defaultEditRunner();
    const analysis = await runner.analyze(bytes);
    return new EditSession(bytes, analysis.pageCount, analysis.refusals, { ...options, runner });
  }

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): SessionSnapshot => this.snapshot;

  /** The bytes of the current state. */
  get bytes(): Uint8Array {
    return (this.states[this.cursor] as State).bytes;
  }

  private current(): State {
    return this.states[this.cursor] as State;
  }

  private compute(): SessionSnapshot {
    const cur = this.current();
    return {
      revision: cur.id,
      pageCount: cur.pageCount,
      editable: this.refusals.length === 0,
      refusals: this.refusals,
      canUndo: this.cursor > 0 && this.running === 0,
      canRedo: this.cursor < this.states.length - 1 && this.running === 0,
      undoLabel: this.cursor > 0 ? cur.label : null,
      redoLabel: this.cursor < this.states.length - 1 ? (this.states[this.cursor + 1] as State).label : null,
      dirty: cur.id !== this.savedId,
      historyTrimmed: this.trimmed,
      busy: this.running > 0,
    };
  }

  private publish(): void {
    this.snapshot = this.compute();
    for (const listener of [...this.listeners]) listener();
  }

  private enforceLimits(): void {
    const maxDepth = this.options.maxHistoryDepth ?? 100;
    const maxBytes = this.options.maxHistoryBytes ?? 768 * 1024 * 1024;
    const total = (): number => this.states.reduce((sum, s) => sum + s.bytes.length, 0);
    while (this.cursor > 0 && (this.states.length > maxDepth + 1 || total() > maxBytes)) {
      this.states.shift();
      this.cursor--;
      this.trimmed = true;
    }
  }

  /**
   * Applies an operation to the current state. Operations are queued and run
   * one at a time. Rejects (leaving the session unchanged) if the document is
   * not editable or the operation fails.
   */
  apply(operation: EditOperation, run?: { onProgress?: (progress: EditProgress) => void }): Promise<EditResult> {
    const runner = this.options.runner ?? defaultEditRunner();
    const abort = new AbortController();
    this.aborts.add(abort);
    const job = async (): Promise<EditResult> => {
      if (this.disposed || abort.signal.aborted) throw makeError('cancelled');
      if (this.refusals.length > 0) {
        const refusal = this.refusals[0] as Refusal;
        throw new PaperwrightError(refusal.code, refusal.reason);
      }
      const result = await runner.apply(this.bytes, operation, {
        signal: abort.signal,
        ...(this.options.now ? { now: this.options.now } : {}),
        ...(run?.onProgress ? { onProgress: run.onProgress } : {}),
      });
      // A result that arrives after the session was closed must not become history.
      if (this.disposed || abort.signal.aborted) throw makeError('cancelled');
      this.states = this.states.slice(0, this.cursor + 1);
      this.states.push({
        id: this.nextId++,
        bytes: result.bytes,
        pageCount: result.pageCount,
        label: result.description,
        fromPrevious: { pageMap: result.pageMap, changedPages: result.changedPages },
      });
      this.cursor = this.states.length - 1;
      this.enforceLimits();
      return result;
    };
    this.running++;
    this.publish();
    const task = this.queue.then(job, job);
    this.queue = task.then(
      () => undefined,
      () => undefined,
    );
    return task.finally(() => {
      this.aborts.delete(abort);
      this.running--;
      if (!this.disposed) this.publish();
    });
  }

  /** Stops the operation that is running and any queued behind it; each rejects as cancelled. History is untouched. */
  cancelRunning(): void {
    for (const abort of this.aborts) abort.abort();
  }

  /** The document was closed: nothing running or queued may complete into it. */
  dispose(): void {
    this.disposed = true;
    this.cancelRunning();
    this.listeners.clear();
  }

  /** Steps back one edit. Returns false when there is nothing to undo or an edit is running. */
  undo(): boolean {
    if (this.running > 0 || this.cursor === 0) return false;
    const leaving = this.current();
    this.cursor--;
    this.moved = leaving.fromPrevious ? invertTransition(leaving.fromPrevious, this.current().pageCount) : null;
    this.publish();
    return true;
  }

  redo(): boolean {
    if (this.running > 0 || this.cursor >= this.states.length - 1) return false;
    this.cursor++;
    this.moved = this.current().fromPrevious ?? null;
    this.publish();
    return true;
  }

  /** How the pages changed in the last undo or redo (null if unknown), so the viewer can update in place. */
  get lastMove(): PageTransition | null {
    return this.moved;
  }

  /**
   * Starts a save: returns the bytes to write and the revision they belong to.
   * Edits made while the save is in flight are not lost: only that revision is
   * marked clean by `completeSave`.
   */
  beginSave(): { revision: number; bytes: Uint8Array } {
    const cur = this.current();
    return { revision: cur.id, bytes: cur.bytes };
  }

  /** Marks `revision` as saved. If the user has edited since, the document stays dirty. */
  completeSave(revision: number): void {
    this.savedId = revision;
    this.publish();
  }

  /** Warnings are reported per operation; this helper merges them without duplicates. */
  static mergeWarnings(into: EditWarning[], from: readonly EditWarning[]): void {
    for (const w of from) if (!into.some((x) => x.code === w.code)) into.push(w);
  }
}
