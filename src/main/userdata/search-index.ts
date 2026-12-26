/**
 * The search index: the text of the PDFs in folders the reader chose, kept in the application's own data folder so that whole folders
 * can be searched without opening every file again. Nothing is indexed until a folder is added, the files themselves are never
 * changed, removing a folder deletes the text kept for it, and nothing leaves the computer.
 *
 * The window reads the text (that is where PDFs are opened); this side finds the files, notices new, changed and deleted ones, and
 * stores what it is given. The window names files by ids from here, never by paths.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { MAX_PDF_BYTES } from '../../shared/pdf-bytes';
import type { IndexedDocument, IndexStatus } from '../../shared/ipc';
import { ensureDir, readJson, writeAtomic } from './atomic';

const MAX_FILES = 20_000;
const MAX_DEPTH = 16;
const MAX_FOLDERS = 50;

interface StoredDoc {
  folder: string;
  path: string;
  size: number;
  mtimeMs: number;
  pages: number;
  /** Why the file has no text here (encrypted, damaged), or null. */
  reason: string | null;
}
interface Stored {
  version: 1;
  next: number;
  folders: Array<{ id: string; path: string }>;
  docs: Record<string, StoredDoc>;
}

const isText = (v: unknown): v is string => typeof v === 'string';
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/** The stored list, without anything damaged. */
function sanitize(raw: unknown): Stored {
  const out: Stored = { version: 1, next: 1, folders: [], docs: {} };
  if (typeof raw !== 'object' || raw === null || (raw as Stored).version !== 1) return out;
  const r = raw as Partial<Stored>;
  if (isCount(r.next)) out.next = Math.max(1, Math.floor(r.next));
  if (Array.isArray(r.folders)) for (const f of r.folders) if (f && isText(f.id) && /^f\d+$/.test(f.id) && isText(f.path) && path.isAbsolute(f.path)) out.folders.push({ id: f.id, path: f.path });
  if (typeof r.docs === 'object' && r.docs !== null)
    for (const [id, d] of Object.entries(r.docs)) {
      if (/^d\d+$/.test(id) && d && out.folders.some((f) => f.id === d.folder) && isText(d.path) && path.isAbsolute(d.path) && isCount(d.size) && isCount(d.mtimeMs) && isCount(d.pages)) out.docs[id] = { folder: d.folder, path: d.path, size: d.size, mtimeMs: d.mtimeMs, pages: d.pages, reason: isText(d.reason) ? d.reason : null };
    }
  for (const id of [...out.folders.map((f) => f.id), ...Object.keys(out.docs)]) out.next = Math.max(out.next, Number(id.slice(1)) + 1);
  return out;
}

export class SearchIndex {
  private state: Promise<Stored> | null = null;
  /** Files found by the last scan whose text is not stored yet, with the size and time they had then. */
  private readonly pending = new Map<string, StoredDoc>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly dir: string) {}

  private load(): Promise<Stored> {
    return (this.state ??= readJson(path.join(this.dir, 'index.json')).then(sanitize, () => sanitize(null)));
  }
  private async save(s: Stored): Promise<void> {
    await ensureDir(this.dir);
    await writeAtomic(path.join(this.dir, 'index.json'), JSON.stringify(s));
  }
  private textFile(id: string): string {
    return path.join(this.dir, `${id}.json`);
  }
  /** Changes happen one after another, so that two at once cannot lose each other's work. */
  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private statusOf(s: Stored): IndexStatus {
    const docs = Object.values(s.docs);
    return {
      folders: s.folders.map((f) => ({ id: f.id, name: path.basename(f.path) || f.path, documents: docs.filter((d) => d.folder === f.id && d.reason === null).length, skipped: docs.filter((d) => d.folder === f.id && d.reason !== null).length })),
      documents: docs.filter((d) => d.reason === null).length,
    };
  }
  status(): Promise<IndexStatus> {
    return this.exclusive(async () => this.statusOf(await this.load()));
  }

  addFolder(folder: string): Promise<IndexStatus> {
    return this.exclusive(async () => {
      const s = await this.load();
      if (s.folders.length < MAX_FOLDERS && !s.folders.some((f) => f.path === folder)) {
        s.folders.push({ id: `f${s.next++}`, path: folder });
        await this.save(s);
      }
      return this.statusOf(s);
    });
  }

  removeFolder(id: string | null): Promise<IndexStatus> {
    return this.exclusive(async () => {
      const s = await this.load();
      s.folders = id === null ? [] : s.folders.filter((f) => f.id !== id);
      for (const [doc, d] of Object.entries(s.docs)) if (!s.folders.some((f) => f.id === d.folder)) await this.drop(s, doc);
      for (const [doc, d] of [...this.pending]) if (!s.folders.some((f) => f.id === d.folder)) this.pending.delete(doc);
      await this.save(s);
      return this.statusOf(s);
    });
  }
  private async drop(s: Stored, doc: string): Promise<void> {
    delete s.docs[doc];
    await fs.rm(this.textFile(doc), { force: true });
  }

  /** Looks through the folders: forgets files that are gone and returns those whose text has to be read (new or changed). */
  scan(): Promise<{ work: Array<{ id: string; name: string }>; unreachable: string[] }> {
    return this.exclusive(async () => {
      const s = await this.load();
      const seen = new Map<string, { folder: string; size: number; mtimeMs: number }>();
      const unreachable: string[] = [];
      for (const f of s.folders) {
        try {
          await this.walk(f.path, f.id, seen, 0);
        } catch {
          // a drive that is not connected: keep what is known about it
          unreachable.push(path.basename(f.path) || f.path);
          for (const d of Object.values(s.docs)) if (d.folder === f.id) seen.set(d.path, d);
        }
      }
      const known = new Map(Object.entries(s.docs).map(([id, d]) => [d.path, id] as const));
      let changed = false;
      for (const [p, id] of known) if (!seen.has(p)) (await this.drop(s, id), (changed = true));
      this.pending.clear();
      const work: Array<{ id: string; name: string }> = [];
      for (const [p, f] of seen) {
        const id = known.get(p);
        const old = id ? s.docs[id] : undefined;
        if (old && old.size === f.size && old.mtimeMs === f.mtimeMs) continue;
        const use = id ?? `d${s.next++}`;
        this.pending.set(use, { folder: f.folder, path: p, size: f.size, mtimeMs: f.mtimeMs, pages: 0, reason: null });
        work.push({ id: use, name: path.basename(p) });
      }
      if (changed || work.length > 0) await this.save(s);
      return { work, unreachable };
    });
  }
  private async walk(folder: string, id: string, out: Map<string, { folder: string; size: number; mtimeMs: number }>, depth: number): Promise<void> {
    const entries = await fs.readdir(folder, { withFileTypes: true });
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (out.size >= MAX_FILES) return;
      const p = path.join(folder, e.name);
      if (e.isDirectory()) {
        if (depth < MAX_DEPTH) await this.walk(p, id, out, depth + 1).catch(() => undefined);
      } else if (e.isFile() && /\.pdf$/i.test(e.name) && !out.has(p)) {
        const st = await fs.stat(p).catch(() => null);
        if (st && st.size > 0 && st.size <= MAX_PDF_BYTES) out.set(p, { folder: id, size: st.size, mtimeMs: st.mtimeMs });
      }
    }
  }

  /** Where a file of the index is (known, or waiting to be read); null for any other id. */
  async pathOf(id: string): Promise<string | null> {
    return this.pending.get(id)?.path ?? (await this.load()).docs[id]?.path ?? null;
  }

  store(id: string, pages: string[], reason: string | null): Promise<void> {
    return this.exclusive(async () => {
      const found = this.pending.get(id);
      if (!found) return; // the folder was removed meanwhile
      const s = await this.load();
      await ensureDir(this.dir);
      if (reason === null) await writeAtomic(this.textFile(id), JSON.stringify(pages));
      else await fs.rm(this.textFile(id), { force: true });
      s.docs[id] = { ...found, pages: pages.length, reason };
      this.pending.delete(id);
      await this.save(s);
    });
  }

  async list(): Promise<Array<IndexedDocument & { path: string }>> {
    const s = await this.load();
    return Object.entries(s.docs).filter(([, d]) => d.reason === null).map(([id, d]) => ({ id, name: path.basename(d.path), pageCount: d.pages, openAs: null, path: d.path }));
  }

  async text(id: string): Promise<string[] | null> {
    if (!(await this.load()).docs[id]) return null;
    const raw = await readJson(this.textFile(id)).catch(() => null);
    return Array.isArray(raw) && raw.every(isText) ? raw : null;
  }
}
