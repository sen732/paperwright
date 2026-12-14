/**
 * Small, careful file helpers for the application's own data (preferences, recent documents, recovery copies).
 * Everything is written to a temporary file in the same folder, flushed to disk, then renamed over the target, so a
 * crash or power cut leaves either the old complete file or the new complete file, never half of one.
 */

import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/** Folder and file permissions for data that may contain document content: the owner only (ignored on Windows). */
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

export async function ensureDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: DIR_MODE });
}

export async function writeAtomic(target: string, data: Uint8Array | string): Promise<void> {
  await ensureDir(path.dirname(target));
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  const handle = await fs.open(tmp, 'w', FILE_MODE);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await fs.rename(tmp, target);
  } catch (error) {
    await fs.rm(tmp, { force: true });
    throw error;
  }
}

/** Synchronous variant for the moment the application is closing. */
export function writeAtomicSync(target: string, data: Uint8Array | string): void {
  fsSync.mkdirSync(path.dirname(target), { recursive: true, mode: DIR_MODE });
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  const fd = fsSync.openSync(tmp, 'w', FILE_MODE);
  try {
    fsSync.writeFileSync(fd, data);
    fsSync.fsyncSync(fd);
  } finally {
    fsSync.closeSync(fd);
  }
  try {
    fsSync.renameSync(tmp, target);
  } catch (error) {
    fsSync.rmSync(tmp, { force: true });
    throw error;
  }
}

/**
 * Reads a JSON file. A missing file is `undefined`. A file that cannot be parsed is moved aside (`.corrupt`) so the
 * next write cannot destroy evidence of what happened, and is also reported as `undefined`.
 */
export async function readJson(file: string): Promise<unknown> {
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch {
    return undefined;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    try {
      await fs.rename(file, `${file}.corrupt`);
    } catch {
      /* leave it */
    }
    return undefined;
  }
}

export function sha256Hex(bytes: Uint8Array): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}
