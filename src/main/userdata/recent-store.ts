import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { readJson, writeAtomic } from './atomic';

export const MAX_RECENT = 20;

interface Entry {
  id: string;
  path: string;
  openedAt: number;
}

/** What the window may see about a recent document: never its folder. */
export interface RecentView {
  id: string;
  name: string;
  openedAt: number;
  /** False when the file is no longer where it was (moved, renamed, deleted, drive removed). */
  exists: boolean;
}

function isEntry(v: unknown): v is Entry {
  if (typeof v !== 'object' || v === null) return false;
  const e = v as Record<string, unknown>;
  return typeof e.id === 'string' && /^[0-9a-f]{32}$/.test(e.id) && typeof e.path === 'string' && e.path.length > 0 && e.path.length < 4096 && typeof e.openedAt === 'number' && Number.isFinite(e.openedAt);
}

/**
 * The recently opened documents, and the documents that were open when the application last closed. Both are lists of
 * paths kept only here, in the main process.
 */
export class RecentStore {
  private entries: Entry[] = [];
  private session: string[] = [];
  private loaded = false;
  private chain: Promise<unknown> = Promise.resolve();
  readonly file: string;
  readonly sessionFile: string;

  constructor(dir: string, private readonly caseInsensitive = process.platform === 'win32') {
    this.file = path.join(dir, 'recent.json');
    this.sessionFile = path.join(dir, 'session.json');
  }

  private same(a: string, b: string): boolean {
    return this.caseInsensitive ? a.toLowerCase() === b.toLowerCase() : a === b;
  }

  private async load(): Promise<void> {
    if (this.loaded) return;
    const raw = await readJson(this.file);
    this.entries = Array.isArray(raw) ? raw.filter(isEntry).slice(0, MAX_RECENT) : [];
    const sess = await readJson(this.sessionFile);
    this.session = Array.isArray(sess) ? sess.filter((p): p is string => typeof p === 'string' && p.length > 0 && p.length < 4096).slice(0, 50) : [];
    this.loaded = true;
  }

  private queue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.chain.then(task);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private persist(): Promise<void> {
    return writeAtomic(this.file, JSON.stringify(this.entries));
  }

  /** Records that a file was opened (moves it to the front). Returns its entry id. */
  add(filePath: string, now = Date.now()): Promise<string> {
    return this.queue(async () => {
      await this.load();
      const old = this.entries.find((e) => this.same(e.path, filePath));
      const id = old?.id ?? crypto.randomBytes(16).toString('hex');
      this.entries = [{ id, path: filePath, openedAt: now }, ...this.entries.filter((e) => e !== old)].slice(0, MAX_RECENT);
      await this.persist();
      return id;
    });
  }

  async list(): Promise<RecentView[]> {
    await this.queue(() => this.load());
    return Promise.all(
      this.entries.map(async (e) => {
        let exists = false;
        try {
          exists = (await fs.stat(e.path)).isFile();
        } catch {
          exists = false;
        }
        return { id: e.id, name: path.basename(e.path), openedAt: e.openedAt, exists };
      }),
    );
  }

  async pathOf(id: string): Promise<string | undefined> {
    await this.queue(() => this.load());
    return this.entries.find((e) => e.id === id)?.path;
  }

  remove(id: string): Promise<boolean> {
    return this.queue(async () => {
      await this.load();
      const before = this.entries.length;
      this.entries = this.entries.filter((e) => e.id !== id);
      if (this.entries.length === before) return false;
      await this.persist();
      return true;
    });
  }

  clear(): Promise<void> {
    return this.queue(async () => {
      await this.load();
      this.entries = [];
      await this.persist();
    });
  }

  /** Points an entry at the file's new place (after the reader located it). */
  relocate(id: string, newPath: string): Promise<boolean> {
    return this.queue(async () => {
      await this.load();
      const e = this.entries.find((x) => x.id === id);
      if (!e) return false;
      this.entries = this.entries.filter((x) => x === e || !this.same(x.path, newPath));
      e.path = newPath;
      e.openedAt = Date.now();
      await this.persist();
      return true;
    });
  }

  /** Remembers which documents are open now (paths only; the window sends their file handles). */
  setSession(paths: readonly string[]): Promise<void> {
    return this.queue(async () => {
      await this.load();
      const unique = paths.filter((p, i) => paths.findIndex((q) => this.same(q, p)) === i).slice(0, 50);
      this.session = unique;
      await writeAtomic(this.sessionFile, JSON.stringify(unique));
    });
  }

  async sessionPaths(): Promise<string[]> {
    await this.queue(() => this.load());
    return [...this.session];
  }
}
