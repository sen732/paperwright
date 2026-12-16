/**
 * The window's copy of the reader's preferences. Changes show at once and are stored by the main process; if storing
 * fails the change still applies until the window closes, and the reader is told.
 */

import { DEFAULT_PREFERENCES, mergePreferences, sanitizePreferences, type Preferences } from '../../shared/preferences';
import type { PaperwrightApi } from '../../shared/ipc';

type Listener = () => void;

export class PreferencesClient {
  private prefs: Preferences = { ...DEFAULT_PREFERENCES };
  private readonly listeners = new Set<Listener>();
  private pending: Promise<unknown> = Promise.resolve();
  /** Set when the last attempt to store a change failed. */
  problem: string | null = null;

  constructor(private readonly api: () => PaperwrightApi | undefined) {}

  subscribe = (l: Listener): (() => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };

  getSnapshot = (): Preferences => this.prefs;

  private publish(next: Preferences): void {
    this.prefs = next;
    for (const l of this.listeners) l();
  }

  /** Reads the stored preferences. Older settings kept in the browser's local storage are moved over once. */
  async load(): Promise<Preferences> {
    const api = this.api();
    if (!api) return this.prefs;
    let stored = sanitizePreferences(await api.getPreferences());
    const legacy: Record<string, unknown> = {};
    try {
      const backup = window.localStorage.getItem('pw.keepBackup');
      const author = window.localStorage.getItem('pw.author');
      if (backup !== null) legacy.keepBackup = backup === '1';
      if (author !== null) legacy.author = author;
    } catch {
      /* no local storage */
    }
    if (Object.keys(legacy).length > 0) {
      try {
        stored = sanitizePreferences(await api.setPreferences(legacy as Partial<Preferences>));
        window.localStorage.removeItem('pw.keepBackup');
        window.localStorage.removeItem('pw.author');
      } catch {
        /* try again next start */
      }
    }
    this.publish(stored);
    return stored;
  }

  /** Applies a change now and stores it. Returns when it is stored (or has failed). */
  set(patch: Partial<Preferences>): Promise<void> {
    this.publish(mergePreferences(this.prefs, patch));
    const api = this.api();
    if (!api) return Promise.resolve();
    const run = this.pending.then(async () => {
      try {
        await api.setPreferences(patch);
        this.problem = null;
      } catch (error) {
        this.problem = error instanceof Error ? error.message : String(error);
      }
    });
    this.pending = run;
    return run;
  }
}
