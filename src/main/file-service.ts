/**
 * Reads PDF files from disk for the main process. The file system is injected
 * so the logic is testable; the default implementation uses node:fs.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { classifyPdfError, PaperwrightError, USER_MESSAGES, makeError } from '../shared/errors';
import type { PdfFileResult } from '../shared/ipc';
import { MAX_PDF_BYTES, assertPdfBytes } from '../shared/pdf-bytes';

export interface FileSystemPort {
  stat(filePath: string): Promise<{ size: number; isFile: boolean; mtimeMs?: number }>;
  readFile(filePath: string): Promise<Uint8Array>;
}

export const nodeFileSystem: FileSystemPort = {
  async stat(filePath) {
    const s = await fs.stat(filePath);
    return { size: s.size, isFile: s.isFile(), mtimeMs: s.mtimeMs };
  },
  async readFile(filePath) {
    const buffer = await fs.readFile(filePath);
    return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  },
};

/**
 * Reads one file and validates it looks like a PDF. Never throws: failures are
 * returned as a result so one bad file cannot abort a multi-file open. Only the
 * file's base name is returned, never its directory.
 */
export async function readPdfFile(
  filePath: string,
  port: FileSystemPort = nodeFileSystem,
  fileId = '',
): Promise<PdfFileResult> {
  const name = path.basename(filePath);
  try {
    const stat = await port.stat(filePath);
    if (!stat.isFile) throw makeError('read-failed');
    if (stat.size > MAX_PDF_BYTES) throw makeError('file-too-large');
    let data: Uint8Array;
    try {
      data = await port.readFile(filePath);
    } catch (cause) {
      throw makeError('read-failed', cause);
    }
    assertPdfBytes(data);
    return { ok: true, fileId, name, size: data.length, data };
  } catch (error) {
    const e: PaperwrightError =
      error instanceof PaperwrightError ? error : (() => {
        const code = (error as { code?: unknown } | null)?.code;
        return code === 'ENOENT' || code === 'EACCES' || code === 'EPERM' || code === 'EISDIR'
          ? makeError('read-failed', error)
          : classifyPdfError(error);
      })();
    return { ok: false, name, code: e.code, message: e.userMessage || USER_MESSAGES[e.code] };
  }
}
