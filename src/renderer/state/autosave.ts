/**
 * Keeps a recovery copy of every document that has unsaved changes.
 *
 * - A copy is written at most `seconds` after the first unsaved change (and again after later changes), so the copy is never
 *   more than that old. It is never written while nothing is unsaved.
 * - The copy is the document as it is on screen (edits already applied), made by the main process into its own folder. The
 *   original file is never touched.
 * - Documents opened with a password, or set to be saved with one, get no copy (src/shared/recovery-policy.ts). The reader
 *   is told why, in the status line.
 * - The copy is removed when the document is saved, when its changes are undone back to the saved state, and when it is
 *   closed.
 */

import type { PaperwrightApi } from '../../shared/ipc';
import { recoveryDecision } from '../../shared/recovery-policy';
import type { DocumentStore, OpenDocument } from './document-store';

const IDLE: RecoveryState = { kind: 'idle' };

export type RecoveryState =
  | { kind: 'idle' }
  | { kind: 'waiting' }
  | { kind: 'saved'; at: number }
  | { kind: 'blocked'; reason: string }
  | { kind: 'failed'; message: string };

interface Track {
  /** The revision last written (or being written). */
  written: number | null;
  /** A copy exists, or is being written, and must be removed when the document becomes clean or closes. */
  touched: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  state: RecoveryState;
  /** Writes and discards for this document run one after the other. */
  chain: Promise<unknown>;
}

export interface AutosaveOptions {
  store: DocumentStore;
  api: () => PaperwrightApi | undefined;
  seconds: () => number;
  setTimer?: typeof setTimeout;
  clearTimer?: typeof clearTimeout;
  now?: () => number;
}

export class AutosaveService {
  private readonly tracks = new Map<string, Track>();
  private readonly listeners = new Set<() => void>();
  private unsubscribe: (() => void) | null = null;
  private lastSeconds = -1;
  private readonly setTimer: typeof setTimeout;
  private readonly clearTimer: typeof clearTimeout;
  private readonly now: () => number;

  constructor(private readonly o: AutosaveOptions) {
    // Called through the global each time: a timer function stored on an object and called as its method is refused by the browser.
    this.setTimer = o.setTimer ?? (((fn: () => void, ms?: number) => setTimeout(fn, ms)) as typeof setTimeout);
    this.clearTimer = o.clearTimer ?? (((t: ReturnType<typeof setTimeout>) => clearTimeout(t)) as typeof clearTimeout);
    this.now = o.now ?? Date.now;
  }

  start(): void {
    this.unsubscribe = this.o.store.subscribe(() => this.check());
    this.check();
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    for (const t of this.tracks.values()) if (t.timer !== null) this.clearTimer(t.timer);
    this.tracks.clear();
  }

  subscribe = (l: () => void): (() => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };

  stateOf(id: string): RecoveryState {
    return this.tracks.get(id)?.state ?? IDLE;
  }

  private emit(): void {
    for (const l of this.listeners) l();
  }

  private track(id: string): Track {
    let t = this.tracks.get(id);
    if (!t) {
      t = { written: null, touched: false, timer: null, state: { kind: 'idle' }, chain: Promise.resolve() };
      this.tracks.set(id, t);
    }
    return t;
  }

  /** Called whenever any document changes (and when the interval preference changes). */
  check(): void {
    const api = this.o.api();
    const docs = this.o.store.getSnapshot().documents;
    const ids = new Set(docs.map((d) => d.id));
    // Closed documents: remove their copies.
    for (const [id, t] of [...this.tracks]) {
      if (ids.has(id)) continue;
      if (t.timer !== null) this.clearTimer(t.timer);
      this.tracks.delete(id);
      if (api) void api.recoveryDiscard(id).catch(() => undefined);
    }
    const seconds = this.o.seconds();
    for (const doc of docs) this.checkOne(doc, api, seconds);
    this.lastSeconds = seconds;
  }

  private checkOne(doc: OpenDocument, api: PaperwrightApi | undefined, seconds: number): void {
    if (!doc.edit || !doc.editState) return;
    const t = this.track(doc.id);
    const dirty = doc.editState.dirty;
    if (!dirty) {
      if (t.timer !== null) {
        this.clearTimer(t.timer);
        t.timer = null;
      }
      if (t.touched && api) {
        t.written = null;
        t.touched = false;
        const chain = t.chain.then(() => api.recoveryDiscard(doc.id)).catch(() => undefined);
        t.chain = chain;
      }
      if (t.state.kind !== 'idle') {
        t.state = { kind: 'idle' };
        this.emit();
      }
      return;
    }
    if (!api) return;
    const decision = recoveryDecision({ encryptionMethod: doc.encryptionMethod, savesProtected: doc.savesProtected, hasProtection: doc.protection != null });
    if (!decision.allowed) {
      if (t.state.kind !== 'blocked') {
        t.state = { kind: 'blocked', reason: decision.reason };
        this.emit();
      }
      return;
    }
    if (seconds <= 0) {
      if (t.timer !== null) this.clearTimer(t.timer);
      t.timer = null;
      if (t.state.kind !== 'idle') {
        t.state = { kind: 'idle' };
        this.emit();
      }
      return;
    }
    const revision = doc.editState.revision;
    if (t.written === revision) return;
    if (t.timer !== null) {
      if (seconds === this.lastSeconds) return;
      this.clearTimer(t.timer);
      t.timer = null;
    }
    if (t.state.kind === 'idle' || t.state.kind === 'blocked') {
      t.state = { kind: 'waiting' };
      this.emit();
    }
    t.timer = this.setTimer(() => {
      t.timer = null;
      void this.write(doc.id);
    }, seconds * 1000);
  }

  /** Writes the copy now (also used by tests and before closing). */
  async flush(id?: string): Promise<void> {
    const ids = id ? [id] : [...this.tracks.keys()];
    for (const one of ids) {
      const t = this.tracks.get(one);
      if (t && t.timer !== null) {
        this.clearTimer(t.timer);
        t.timer = null;
      }
      await this.write(one);
    }
  }

  private write(id: string): Promise<void> {
    const t = this.track(id);
    const run = t.chain.then(async () => {
      const api = this.o.api();
      const doc = this.o.store.get(id);
      if (!api || !doc?.edit || !doc.editState?.dirty) return;
      if (!recoveryDecision({ encryptionMethod: doc.encryptionMethod, savesProtected: doc.savesProtected, hasProtection: doc.protection != null }).allowed) return;
      if (t.written === doc.editState.revision) return;
      const { revision, bytes } = doc.edit.beginSave();
      t.touched = true;
      try {
        await api.recoveryWrite({ key: id, fileId: doc.fileId ?? '', name: doc.name, revision }, bytes);
        t.written = revision;
        t.state = { kind: 'saved', at: this.now() };
      } catch (error) {
        t.state = { kind: 'failed', message: error instanceof Error ? error.message : String(error) };
      }
      this.emit();
      // Edits made while the copy was being written are covered by the next one.
      this.check();
    });
    t.chain = run.catch(() => undefined);
    return run;
  }
}

/** The one-line status shown for a document. */
export function describeRecovery(state: RecoveryState, dirty: boolean): string | null {
  if (!dirty) return null;
  switch (state.kind) {
    case 'saved':
      return `Recovery copy kept (${new Date(state.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })})`;
    case 'waiting':
      return 'Recovery copy will be kept soon';
    case 'blocked':
      return state.reason;
    case 'failed':
      return `A recovery copy could not be kept: ${state.message}`;
    default:
      return null;
  }
}
