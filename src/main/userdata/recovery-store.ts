/**
 * Recovery copies of unsaved work.
 *
 * Rules this class enforces (tests/unit/recovery-store.test.ts and tests/unit/recovery-kill.test.ts check each one):
 *  - A recovery copy lives only in the application's own folder, never next to the original, and is never written over an
 *    original PDF. Recovering opens it as an ordinary unsaved edit; the original changes only when the reader saves.
 *  - Writes are atomic (temporary file, flush, rename). Each version of the data goes to a NEW file; the small description
 *    file, which names the data file and its checksum, is then replaced in one rename. That rename is the single commit
 *    point: killed before it, the previous complete copy is still the current one; killed after it, the new complete copy
 *    is. The superseded data file is removed afterwards. A copy whose checksum does not match is ignored and removed.
 *  - The folder and files are readable only by their owner (where the platform supports it).
 *  - Whether a document may be copied at all is decided by `recoveryDecision` (src/shared/recovery-policy.ts) in the
 *    window; this class holds only what it is given and never receives passwords.
 *  - Copies belong to the process that wrote them (`instance`). Copies from an earlier process that ended without
 *    cleaning up are the ones offered for recovery. Copies are removed after a successful save, when the document is
 *    closed, or when the reader discards them.
 */

import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ensureDir, readJson, sha256Hex, writeAtomic } from './atomic';
import { MAX_PDF_BYTES } from '../../shared/pdf-bytes';

export interface SourceSignature {
  size: number;
  mtimeMs: number;
}

export interface RecoveryInfo {
  /** The document's name as shown on its tab. */
  name: string;
  /** Where the original lives (main process only), or null for a document that was never saved. */
  sourcePath: string | null;
  /** What the original looked like when it was opened or last saved. */
  sourceSignature: SourceSignature | null;
  revision: number;
}

interface Meta extends RecoveryInfo {
  id: string;
  instance: string;
  savedAt: number;
  bytes: number;
  sha256: string;
  /** Name of the data file this description commits. */
  file: string;
}

export type SourceState = 'unchanged' | 'changed' | 'missing' | 'none';

/** What the window may see about a recovery copy: no path, no content. */
export interface RecoveryView {
  id: string;
  name: string;
  savedAt: number;
  size: number;
  source: SourceState;
}

const ID = /^[0-9a-f]{32}$/;

function isMeta(v: unknown): v is Meta {
  if (typeof v !== 'object' || v === null) return false;
  const m = v as Record<string, unknown>;
  const sig = m.sourceSignature;
  const sigOk = sig === null || (typeof sig === 'object' && sig !== null && typeof (sig as SourceSignature).size === 'number' && typeof (sig as SourceSignature).mtimeMs === 'number');
  return (
    typeof m.id === 'string' && ID.test(m.id) && typeof m.instance === 'string' && typeof m.name === 'string' && (m.sourcePath === null || typeof m.sourcePath === 'string') &&
    sigOk && typeof m.revision === 'number' && typeof m.savedAt === 'number' && typeof m.bytes === 'number' && typeof m.sha256 === 'string' &&
    typeof m.file === 'string' && /^[0-9a-f]{32}\.[0-9a-f]{12}\.pdf\.rec$/.test(m.file)
  );
}

export class RecoveryStore {
  readonly instance: string;
  private readonly dir: string;
  private chains = new Map<string, Promise<unknown>>();

  constructor(baseDir: string, instance: string = crypto.randomBytes(8).toString('hex')) {
    this.dir = path.join(baseDir, 'recovery');
    this.instance = instance;
  }

  get folder(): string {
    return this.dir;
  }

  private idFor(key: string): string {
    return crypto.createHash('sha256').update(`${this.instance}\u0000${key}`).digest('hex').slice(0, 32);
  }

  private dataFile(meta: Pick<Meta, 'file'>): string {
    return path.join(this.dir, meta.file);
  }

  private metaFile(id: string): string {
    return path.join(this.dir, `${id}.json`);
  }

  /** Runs tasks for one copy in order, so a discard can never be overtaken by an older write. */
  private serial<T>(id: string, task: () => Promise<T>): Promise<T> {
    const run = (this.chains.get(id) ?? Promise.resolve()).then(task);
    const tail = run.catch(() => undefined);
    this.chains.set(id, tail);
    void tail.then(() => {
      if (this.chains.get(id) === tail) this.chains.delete(id);
    });
    return run;
  }

  /** Stores the current unsaved state of one document, replacing the previous copy of it. */
  write(key: string, info: RecoveryInfo, bytes: Uint8Array): Promise<void> {
    if (bytes.length === 0 || bytes.length > MAX_PDF_BYTES) return Promise.reject(new Error('The document is too large for a recovery copy.'));
    const id = this.idFor(key);
    return this.serial(id, async () => {
      await ensureDir(this.dir);
      const sha256 = sha256Hex(bytes);
      const file = `${id}.${crypto.randomBytes(6).toString('hex')}.pdf.rec`;
      const meta: Meta = { ...info, id, instance: this.instance, savedAt: Date.now(), bytes: bytes.length, sha256, file };
      const previous = (await readJson(this.metaFile(id))) as Partial<Meta> | undefined;
      await writeAtomic(path.join(this.dir, file), bytes);
      await writeAtomic(this.metaFile(id), JSON.stringify(meta));
      if (isMeta(previous) && previous.file !== file) await fs.rm(this.dataFile(previous), { force: true });
    });
  }

  /** Removes the copy of one document (it was saved, closed, or its changes were discarded). */
  discard(key: string): Promise<void> {
    return this.discardId(this.idFor(key));
  }

  private discardId(id: string): Promise<void> {
    if (!ID.test(id)) return Promise.resolve();
    return this.serial(id, async () => {
      const meta = (await readJson(this.metaFile(id))) as unknown;
      await fs.rm(this.metaFile(id), { force: true });
      if (isMeta(meta)) await fs.rm(this.dataFile(meta), { force: true });
      // Also anything of this copy that never got committed.
      let names: string[] = [];
      try {
        names = await fs.readdir(this.dir);
      } catch {
        /* nothing there */
      }
      for (const n of names) if (n.startsWith(`${id}.`) && n.endsWith('.pdf.rec')) await fs.rm(path.join(this.dir, n), { force: true });
    });
  }

  /** Removes every copy this process wrote. */
  async discardMine(): Promise<void> {
    for (const meta of await this.metas()) if (meta.instance === this.instance) await this.discardId(meta.id);
  }

  /** The same, without waiting: for the moment the window is closing and nothing else can run afterwards. */
  discardMineSync(): void {
    let names: string[];
    try {
      names = fsSync.readdirSync(this.dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!/^[0-9a-f]{32}\.json$/.test(name)) continue;
      try {
        const meta = JSON.parse(fsSync.readFileSync(path.join(this.dir, name), 'utf8')) as unknown;
        if (!isMeta(meta) || meta.instance !== this.instance) continue;
        fsSync.rmSync(path.join(this.dir, name), { force: true });
        fsSync.rmSync(this.dataFile(meta), { force: true });
      } catch {
        /* a damaged description is removed by the next start's sweep */
      }
    }
  }

  /** Removes everything, including copies from earlier processes (the reader chose to discard them). */
  async discardEverything(): Promise<void> {
    for (const meta of await this.metas()) await this.discardId(meta.id);
    await this.sweep();
  }

  private async metas(): Promise<Meta[]> {
    let names: string[];
    try {
      names = await fs.readdir(this.dir);
    } catch {
      return [];
    }
    const out: Meta[] = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const parsed = await readJson(path.join(this.dir, name));
      if (isMeta(parsed) && `${parsed.id}.json` === name) out.push(parsed);
    }
    return out;
  }

  /** Deletes leftovers: temporary files, data without a description, and descriptions without data. */
  async sweep(): Promise<void> {
    let names: string[];
    try {
      names = await fs.readdir(this.dir);
    } catch {
      return;
    }
    const metas = await this.metas();
    const metaIds = new Set(metas.map((m) => m.id));
    const files = new Set(metas.map((m) => m.file));
    for (const name of names) {
      const full = path.join(this.dir, name);
      const data = /^[0-9a-f]{32}\.[0-9a-f]{12}\.pdf\.rec$/.test(name);
      const meta = /^([0-9a-f]{32})\.json(\.corrupt)?$/.exec(name);
      if (name.endsWith('.tmp') || (data && !files.has(name)) || (meta?.[2] !== undefined) || (meta && !metaIds.has(meta[1] as string))) {
        await fs.rm(full, { force: true });
      }
    }
  }

  private async sourceState(meta: Meta): Promise<SourceState> {
    if (meta.sourcePath === null) return 'none';
    try {
      const st = await fs.stat(meta.sourcePath);
      if (!st.isFile()) return 'missing';
      return meta.sourceSignature && st.size === meta.sourceSignature.size && st.mtimeMs === meta.sourceSignature.mtimeMs ? 'unchanged' : 'changed';
    } catch {
      return 'missing';
    }
  }

  /** Where the unsaved work of earlier processes came from (main process only): those files are about to be reopened by recovery. */
  async pendingSourcePaths(): Promise<string[]> {
    const out: string[] = [];
    for (const meta of await this.metas()) if (meta.instance !== this.instance && meta.sourcePath) out.push(meta.sourcePath);
    return out;
  }

  /** Copies left by earlier processes: the work that was lost to a crash, a kill or a power cut. Newest first. */
  async list(): Promise<RecoveryView[]> {
    const out: RecoveryView[] = [];
    for (const meta of await this.metas()) {
      if (meta.instance === this.instance) continue;
      let size = -1;
      try {
        size = (await fs.stat(this.dataFile(meta))).size;
      } catch {
        size = -1;
      }
      if (size !== meta.bytes) {
        await this.discardId(meta.id);
        continue;
      }
      out.push({ id: meta.id, name: meta.name, savedAt: meta.savedAt, size: meta.bytes, source: await this.sourceState(meta) });
    }
    return out.sort((a, b) => b.savedAt - a.savedAt);
  }

  /** Reads one copy, checking its checksum. A damaged copy is removed and reported as missing. */
  async read(id: string): Promise<{ name: string; bytes: Uint8Array; sourcePath: string | null; sourceSignature: SourceSignature | null; source: SourceState } | null> {
    if (!ID.test(id)) return null;
    const meta = (await this.metas()).find((m) => m.id === id);
    if (!meta) return null;
    try {
      const buf = await fs.readFile(this.dataFile(meta));
      const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      if (bytes.length !== meta.bytes || sha256Hex(bytes) !== meta.sha256) throw new Error('checksum');
      return { name: meta.name, bytes, sourcePath: meta.sourcePath, sourceSignature: meta.sourceSignature, source: await this.sourceState(meta) };
    } catch {
      await this.discardId(id);
      return null;
    }
  }

  discardCopy(id: string): Promise<void> {
    return this.discardId(id);
  }
}
