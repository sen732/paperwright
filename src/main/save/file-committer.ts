/**
 * Commits PDF bytes to a path on disk without ever leaving a half-written
 * file at the destination, and without ever guessing after an uncertain result.
 *
 *   1. (existing file) refuse if another program changed it since it was opened;
 *   2. write the new content to `<name>.pw-<16 hex>.tmp` in the same folder,
 *      flush it to disk and check its size;
 *   3. (optional) create a backup `<name>.bak` that never overwrites anything;
 *   4. put it in place:
 *        - destination absent          -> link/copy-exclusive (never overwrites);
 *        - present, Windows            -> the native replace helper (ReplaceFileW);
 *        - present, elsewhere          -> atomic rename over it;
 *   5. if the outcome is uncertain (helper crash, timeout, garbled or
 *      inconsistent answer, partial state) -> INSPECT THE DISK and decide from
 *      what is really there: new content verified by hash = saved; original
 *      untouched = not saved; target missing = restore from the temp file;
 *      anything else = leave every file in place and tell the user which.
 *
 * On Windows without a usable helper, replacing an existing file is REFUSED.
 * It is never silently done with a plain rename. New files are still saved.
 */

import crypto from 'node:crypto';
import type { Stats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PaperwrightError } from '../../shared/errors';
import { runReplace, type HelperLauncher } from './helper-client';

export interface CommitDeps {
  platform: NodeJS.Platform;
  /** Present only when the native helper was found and verified. */
  launcher?: HelperLauncher;
  /** Why there is no launcher (shown to the user when an existing file cannot be replaced). */
  helperProblem?: string;
  helperTimeoutMs?: number;
  randomHex?: () => string;
}

export interface FileSignature {
  size: number;
  mtimeMs: number;
}

export interface CommitOptions {
  /** What the file looked like when it was opened or last saved; a mismatch is a conflict. */
  expected?: FileSignature;
  /** Skip the conflict check (the user chose to overwrite). */
  force?: boolean;
  /** Keep the previous version as `<name>.bak` (never overwriting an existing backup). */
  backup?: boolean;
  /** Allow a target that is not a .pdf (attachments taken out of a PDF). Only the file-export channels set this. */
  anyExtension?: boolean;
}

export interface CommitResult {
  /** Plain-language notes the user should see. */
  notes: string[];
  /** The file as it is now on disk. */
  signature?: FileSignature;
}

const TEMP_PATTERN = /\.pw-[0-9a-f]{16}\.tmp$/;

export function isTempName(name: string): boolean {
  return TEMP_PATTERN.test(name);
}

function fail(code: 'save-failed' | 'save-refused' | 'save-conflict', message: string, cause?: unknown): never {
  throw new PaperwrightError(code, message, cause === undefined ? undefined : { cause });
}

const code = (error: unknown): string | undefined => (error as { code?: string } | null)?.code;
const sha256 = (bytes: Uint8Array): string => crypto.createHash('sha256').update(bytes).digest('hex');

/** Limits and rules mirror native/pw-replace (see its CONTRACT.md, "Path policy"): one policy, checked before any file is touched. */
const WINDOWS_MAX_PATH_UNITS = 32000;
const WINDOWS_MAX_SEGMENT_UNITS = 255;

function isWindowsReservedName(segment: string): boolean {
  // The name before the first dot, ignoring spaces before that dot ("CON .txt" is CON). Includes superscript digits.
  const base = segment.split('.')[0]?.replace(/ +$/, '').toUpperCase() ?? '';
  return /^(CON|PRN|AUX|NUL|CONIN\$|CONOUT\$)$/.test(base) || /^(COM|LPT)[1-9\u00B9\u00B2\u00B3]$/.test(base);
}

/**
 * Why a Windows save location is not accepted, or undefined when it is allowed. Pure string rules (they run on
 * any host so they can be tested everywhere) and deliberately identical to the native helper's, so the app never
 * writes a temporary file for a path the helper would then refuse.
 *
 * Accepted: `C:\folder\a.pdf` only (a local drive letter, backslashes, no empty segments).
 * NOT supported yet: network shares (UNC `\\server\share\...`), because the helper refuses them and replacing a
 * file on a network share is untested. Also refused: `\\?\` and `\\.\` device paths, `C:a.pdf`, forward slashes,
 * the drive root, `.` and `..`, alternate data streams (`a.pdf:s`), `<>"|?*` and control characters, reserved
 * device names (`CON`, `NUL`, `COM1`, `LPT1`..., with or without an extension), names ending in a dot or space,
 * segments over 255 UTF-16 units and paths over 32000. A mapped drive letter that points at a share passes this
 * text check, but the helper's own checks may still refuse it.
 */
export function windowsPathProblem(target: string): string | undefined {
  if (/^[\\/]{2}[?.][\\/]/.test(target)) return 'The save location uses a special Windows device path, which Paperwright does not write to.';
  if (/^[\\/]{2}/.test(target)) return 'Saving to a network location (a \\\\server\\share path) is not supported yet. Save to a local drive such as C:\\.';
  if (target.length > WINDOWS_MAX_PATH_UNITS) return 'The save location is too long.';
  if (!/^[A-Za-z]:\\/.test(target)) return 'The save location is not a full file path on a local drive (for example C:\\Folder\\file.pdf).';
  const rest = target.slice(3);
  if (rest === '') return 'The save location is a drive, not a file.';
  for (const segment of rest.split('\\')) {
    if (segment === '') return 'The save location contains an empty folder name.';
    if (segment.length > WINDOWS_MAX_SEGMENT_UNITS) return 'A folder or file name in the save location is too long.';
    if (segment === '.' || segment === '..') return 'The save location is not a plain file path.';
    if (/[<>:"/|?*\u0000-\u001f]/.test(segment)) return 'The save location contains characters that Windows does not allow in file names.';
    if (/[. ]$/.test(segment)) return 'Windows does not allow file or folder names that end with a dot or a space.';
    if (isWindowsReservedName(segment)) return 'That name is reserved by Windows and cannot be used for a file.';
  }
  return undefined;
}

/**
 * Rejects save locations that are not an ordinary absolute .pdf path. The path is judged by the file
 * system it will be used on (`host`, normally this machine), not by the replace strategy: a Windows
 * host gets the strict Windows rules above, every other host the POSIX rule.
 */
export function checkTargetPath(target: string, host: NodeJS.Platform = process.platform, anyExtension = false): void {
  if (typeof target !== 'string' || target.includes('\0')) fail('save-refused', 'The save location is not valid.');
  if (host === 'win32') {
    const problem = windowsPathProblem(target);
    if (problem) fail('save-refused', problem);
  } else if (!path.posix.isAbsolute(target)) {
    fail('save-refused', 'The save location is not a full file path.');
  }
  if (!anyExtension && !/\.pdf$/i.test(target)) fail('save-refused', 'Paperwright only saves files with the .pdf extension.');
}

// One commit per target at a time, so two quick saves can never interleave their replace steps.
const locks = new Map<string, Promise<unknown>>();
async function withLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  const run = previous.then(task, task);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  locks.set(key, tail);
  try {
    return await run;
  } finally {
    if (locks.get(key) === tail) locks.delete(key);
  }
}

async function writeTemp(tempPath: string, bytes: Uint8Array): Promise<void> {
  let handle;
  let created = false;
  try {
    handle = await fs.open(tempPath, 'wx', 0o600);
    created = true;
    await handle.writeFile(bytes);
    await handle.sync();
    const stat = await handle.stat();
    if (stat.size !== bytes.length) throw new Error('short write');
  } catch (error) {
    await handle?.close().catch(() => undefined);
    // Only remove what this call created: an EEXIST means the file belongs to someone else.
    if (created) await fs.rm(tempPath, { force: true }).catch(() => undefined);
    if (code(error) === 'ENOSPC') fail('save-failed', 'There is not enough free space to save the file. Your original file was not changed.', error);
    if (code(error) === 'EACCES' || code(error) === 'EPERM' || code(error) === 'EROFS') {
      fail('save-failed', 'Paperwright cannot write to that folder. Your original file was not changed.', error);
    }
    fail('save-failed', 'The file could not be saved. Your original file was not changed.', error);
  }
  await handle.close();
}

/** Creates `target` only if it does not exist (link, or exclusive copy on file systems without links). */
async function placeNew(source: string, target: string): Promise<void> {
  try {
    await fs.link(source, target);
    return;
  } catch (error) {
    if (code(error) === 'EEXIST') fail('save-failed', 'A file with that name appeared while saving. Nothing was overwritten.', error);
    if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'ENOSYS', 'EINVAL'].includes(code(error) ?? '')) throw error;
  }
  await fs.copyFile(source, target, 1 /* COPYFILE_EXCL */);
}

async function freeBackupPath(target: string): Promise<string> {
  const dir = path.dirname(target);
  const stem = path.basename(target, path.extname(target));
  for (let n = 1; n <= 200; n++) {
    const candidate = path.join(dir, n === 1 ? `${stem}.bak` : `${stem} (${n}).bak`);
    try {
      await fs.lstat(candidate);
    } catch (error) {
      if (code(error) === 'ENOENT') return candidate;
      throw error;
    }
  }
  return fail('save-failed', 'Too many backup files already exist next to this document. Your original file was not changed.');
}

async function signatureOf(file: string): Promise<FileSignature | undefined> {
  try {
    const s = await fs.lstat(file);
    return { size: s.size, mtimeMs: s.mtimeMs };
  } catch {
    return undefined;
  }
}

const sameSignature = (a: FileSignature | undefined, b: FileSignature | undefined): boolean =>
  a !== undefined && b !== undefined && a.size === b.size && Math.abs(a.mtimeMs - b.mtimeMs) < 2;

async function hashOfFile(file: string): Promise<string | undefined> {
  try {
    return sha256(await fs.readFile(file));
  } catch {
    return undefined;
  }
}

export async function commitFile(
  target: string,
  bytes: Uint8Array,
  deps: CommitDeps,
  options: CommitOptions = {},
): Promise<CommitResult> {
  checkTargetPath(target, process.platform, options.anyExtension === true);
  return withLock(deps.platform === 'win32' ? target.toLowerCase() : target, () => commitLocked(target, bytes, deps, options));
}

async function commitLocked(target: string, bytes: Uint8Array, deps: CommitDeps, options: CommitOptions): Promise<CommitResult> {
  const notes: string[] = [];
  const dir = path.dirname(target);
  const hex = deps.randomHex ?? (() => crypto.randomBytes(8).toString('hex'));
  const tempPath = path.join(dir, `${path.basename(target, path.extname(target))}.pw-${hex()}.tmp`);

  let existing: Stats | undefined;
  try {
    existing = await fs.lstat(target);
  } catch (error) {
    if (code(error) !== 'ENOENT') fail('save-failed', 'The destination could not be checked. Your original file was not changed.', error);
  }
  if (existing && !existing.isFile()) {
    fail('save-refused', 'The destination is a shortcut or link, not an ordinary file. Use Save As to choose another file.');
  }
  const before: FileSignature | undefined = existing ? { size: existing.size, mtimeMs: existing.mtimeMs } : undefined;
  if (!existing && options.expected && !options.force) {
    // The file was opened from here and is gone: moved, renamed or deleted. Writing now would silently create a second copy at the
    // old place while the reader believes they are saving the original, so the reader decides (Save As, or Overwrite to recreate it).
    fail('save-conflict', 'The file is no longer where it was opened from. It may have been moved, renamed or deleted. Paperwright did not recreate it. Save As lets you choose where to save.');
  }
  if (existing && options.expected && !options.force && !sameSignature(before, options.expected)) {
    fail('save-conflict', 'The file was changed by another program after it was opened. Paperwright did not overwrite it. Save As keeps both versions.');
  }
  if (existing && deps.platform === 'win32' && !deps.launcher) {
    fail(
      'save-refused',
      `${deps.helperProblem ?? "Paperwright's Windows file-replacement helper is not available."} Existing files are not overwritten without it. Save As to a new name works.`,
    );
  }

  await writeTemp(tempPath, bytes);
  const newHash = sha256(bytes);
  const removeTemp = (): Promise<void> => fs.rm(tempPath, { force: true }).catch(() => undefined);

  try {
    if (!existing) {
      await placeNew(tempPath, target);
      await removeTemp();
      return { notes, signature: await signatureOf(target) };
    }

    let backupPath: string | undefined;
    if (options.backup) {
      backupPath = await freeBackupPath(target);
      if (deps.platform !== 'win32') {
        try {
          await fs.copyFile(target, backupPath, 1 /* COPYFILE_EXCL */);
        } catch (error) {
          fail('save-failed', 'The backup copy could not be made, so nothing was saved. Your original file was not changed.', error);
        }
      }
    }

    if (deps.platform !== 'win32') {
      await fs.chmod(tempPath, existing.mode & 0o7777).catch(() => undefined);
      await fs.rename(tempPath, target);
    } else {
      const outcome = await runReplace(deps.launcher as HelperLauncher, target, tempPath, deps.helperTimeoutMs, backupPath);
      const state = outcome.kind === 'response' ? outcome.response.state : 'unusable';
      if (state === 'replaced') {
        // done
      } else if (state === 'replaced-metadata-partial' && outcome.kind === 'response') {
        notes.push(`The file was saved, but some of its original properties could not be kept (${outcome.response.meta ?? 'details unavailable'}).`);
      } else if (state === 'not-replaced-original-intact') {
        // Trust but verify: the helper says nothing changed; the disk must agree.
        const now = await signatureOf(target);
        await removeTemp();
        if (sameSignature(now, before)) {
          fail('save-failed', 'The file could not be saved, most likely because another program is using it. Your original file was not changed.');
        }
        fail('save-failed', `The helper said the file was not replaced, but it has changed on disk. Paperwright left it alone; check "${path.basename(target)}".`);
      } else if (state === 'rejected' && outcome.kind === 'response') {
        await removeTemp();
        fail('save-refused', `The file could not be saved at that location (${outcome.response.reason ?? 'refused'}). Your original file was not changed.`);
      } else {
        await recoverAfterUncertain({ target, tempPath, backupPath, newHash, newLength: bytes.length, before, notes, detail: outcome.kind === 'unusable' ? outcome.detail : state });
      }
    }
    if (backupPath) notes.push(`The previous version was kept as "${path.basename(backupPath)}".`);
    return { notes, signature: await signatureOf(target) };
  } catch (error) {
    if (error instanceof PaperwrightError) {
      // Keep the temp file only when it may hold the sole copy of the new version.
      if (!/may be incomplete|Check the files/.test(error.userMessage)) await removeTemp();
      throw error;
    }
    await removeTemp();
    return fail('save-failed', 'The file could not be saved. Your original file was not changed.', error);
  }
}

interface RecoveryInput {
  target: string;
  tempPath: string;
  backupPath: string | undefined;
  newHash: string;
  newLength: number;
  before: FileSignature | undefined;
  notes: string[];
  detail: string;
}

/**
 * The helper's answer cannot be trusted (crash, timeout, garbled output, or a
 * state like "original at backup, new at temp"). Decide from the disk alone.
 */
async function recoverAfterUncertain(r: RecoveryInput): Promise<void> {
  const name = path.basename(r.target);
  const tempName = path.basename(r.tempPath);
  const removeTemp = (): Promise<void> => fs.rm(r.tempPath, { force: true }).catch(() => undefined);
  const now = await signatureOf(r.target);

  if (now) {
    if (now.size === r.newLength && (await hashOfFile(r.target)) === r.newHash) {
      await removeTemp();
      r.notes.push('The operating system gave an unclear answer while saving, but Paperwright checked the file on disk and it contains your changes.');
      return;
    }
    if (sameSignature(now, r.before)) {
      await removeTemp();
      fail('save-failed', 'The file could not be saved (the replacement did not complete). Your original file was not changed.');
    }
    fail('save-failed', `The save may be incomplete (${r.detail}): "${name}" is neither the old nor the new version. Paperwright left every file in place. Check the files in that folder; the new version is "${tempName}".`);
  }

  // The target is gone. If the new version is still there, put it in place without overwriting anything.
  if ((await signatureOf(r.tempPath)) && (await hashOfFile(r.tempPath)) === r.newHash) {
    try {
      await placeNew(r.tempPath, r.target);
      if ((await hashOfFile(r.target)) === r.newHash) {
        await removeTemp();
        r.notes.push('The save was interrupted, and Paperwright completed it from the verified temporary copy.');
        return;
      }
    } catch {
      /* fall through to the message below */
    }
  }
  const where = r.backupPath && (await signatureOf(r.backupPath)) ? ` The previous version is "${path.basename(r.backupPath)}".` : '';
  fail('save-failed', `The save may be incomplete (${r.detail}): "${name}" is missing. Check the files in that folder; the new version may be "${tempName}".${where}`);
}

/** Lists `.pw-<hex>.tmp` files next to `target` (crash leftovers or kept after an uncertain save). Never deletes. */
export async function findOrphanTemps(target: string): Promise<string[]> {
  const dir = path.dirname(target);
  const stem = path.basename(target, path.extname(target));
  try {
    return (await fs.readdir(dir)).filter((n) => n.startsWith(`${stem}.pw-`) && isTempName(n));
  } catch {
    return [];
  }
}
