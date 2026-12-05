/**
 * EditSession: one document's editing state. It owns the current bytes, an
 * undo/redo history, and "unsaved changes" tracking. Operations are applied
 * one at a time; a failed operation leaves everything exactly as it was.
 *
 * History stores whole-document snapshots (each already validated). That is
 * deliberately simple and robust; memory is bounded by `maxHistoryBytes` and
 * `maxHistoryDepth`, and the oldest snapshots are dropped first.
 */

import { PaperwrightError } from '../../shared/errors';
import { analyzeDocument, type Refusal } from './analyze';
import { applyOperation } from './operations';
import type { EditOperation, EditOptions, EditResult, EditWarning } from './types';

interface State {
  id: number;
  bytes: Uint8Array;
  pageCount: number;
  /** What produced this state (shown as "Undo <label>"). */
  label: string;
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

export interface EditSessionOptions extends EditOptions {
  maxHistoryDepth?: number;
  maxHistoryBytes?: number;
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

  private constructor(
    initial: Uint8Array,
    pageCount: number,
    private readonly refusals: readonly Refusal[],
    private readonly options: EditSessionOptions,
  ) {
    this.states = [{ id: 0, bytes: initial, pageCount, label: 'Open' }];
    this.savedId = 0;
    this.snapshot = this.compute();
  }

  /** Analyses the bytes; a document that may not be edited is opened read-only with its reasons. */
  static async open(bytes: Uint8Array, options: EditSessionOptions = {}): Promise<EditSession> {
    const { analysis } = await analyzeDocument(bytes);
    return new EditSession(bytes, analysis.pageCount, analysis.refusals, options);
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
  apply(operation: EditOperation): Promise<EditResult> {
    const run = async (): Promise<EditResult> => {
      if (this.refusals.length > 0) {
        const refusal = this.refusals[0] as Refusal;
        throw new PaperwrightError(refusal.code, refusal.reason);
      }
      const result = await applyOperation(this.bytes, operation, this.options);
      this.states = this.states.slice(0, this.cursor + 1);
      this.states.push({ id: this.nextId++, bytes: result.bytes, pageCount: result.pageCount, label: result.description });
      this.cursor = this.states.length - 1;
      this.enforceLimits();
      return result;
    };
    this.running++;
    this.publish();
    const task = this.queue.then(run, run);
    this.queue = task.then(
      () => undefined,
      () => undefined,
    );
    return task.finally(() => {
      this.running--;
      this.publish();
    });
  }

  /** Steps back one edit. Returns false when there is nothing to undo or an edit is running. */
  undo(): boolean {
    if (this.running > 0 || this.cursor === 0) return false;
    this.cursor--;
    this.publish();
    return true;
  }

  redo(): boolean {
    if (this.running > 0 || this.cursor >= this.states.length - 1) return false;
    this.cursor++;
    this.publish();
    return true;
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
