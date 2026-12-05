/**
 * The complete, intentionally tiny IPC surface between the renderer and the
 * main process. Every channel is listed here; the preload script exposes only
 * these operations, and the main process validates every request.
 */

import { type PaperwrightErrorCode } from './errors';

export const IPC_CHANNELS = {
  openPdfFiles: 'paperwright:open-pdf-files',
  pickPdfFile: 'paperwright:pick-pdf-file',
  saveFile: 'paperwright:save-file',
  saveFileAs: 'paperwright:save-file-as',
  closeFile: 'paperwright:close-file',
  exportPdf: 'paperwright:export-pdf',
  exportPdfParts: 'paperwright:export-pdf-parts',
  reportDirtyCount: 'paperwright:report-dirty-count',
} as const;

export type IpcChannel = (typeof IPC_CHANNELS)[keyof typeof IPC_CHANNELS];

export const ALL_IPC_CHANNELS: readonly string[] = Object.values(IPC_CHANNELS);

export interface OpenedPdfFile {
  ok: true;
  /** Opaque handle the main process maps to the file's path. The renderer never sees paths. */
  fileId: string;
  name: string;
  size: number;
  data: Uint8Array;
}

export interface FailedPdfFile {
  ok: false;
  name: string;
  code: PaperwrightErrorCode;
  message: string;
}

export type PdfFileResult = OpenedPdfFile | FailedPdfFile;

export interface OpenPdfFilesResult {
  canceled: boolean;
  files: PdfFileResult[];
}

export interface SaveOptions {
  /** Keep the previous version as `<name>.bak`. */
  backup?: boolean;
  /** Overwrite even if another program changed the file since it was opened. */
  force?: boolean;
}

export type SaveResult =
  | { ok: true; name: string; notes: string[] }
  | { ok: false; canceled: boolean; code: PaperwrightErrorCode; message: string };

export interface PickedPdf {
  canceled: boolean;
  file?: PdfFileResult;
}

/** A file written by Export: bound to its path so it can be saved again. */
export type ExportResult =
  | { ok: true; fileId: string; name: string; notes: string[] }
  | { ok: false; canceled: boolean; code: PaperwrightErrorCode; message: string };

export type ExportPartsResult =
  | { ok: true; names: string[]; notes: string[] }
  | { ok: false; canceled: boolean; code: PaperwrightErrorCode; message: string };

export const MAX_EXPORT_PARTS = 500;

export const FILE_ID_PATTERN = /^[0-9a-f]{32}$/;

/** The API surface the preload script exposes as `window.paperwright`. */
export interface PaperwrightApi {
  /** Shows a native open dialog and returns the chosen PDFs' bytes. */
  openPdfFiles(): Promise<OpenPdfFilesResult>;
  /** Shows an open dialog for ONE PDF used as a source (insert, merge); it is not registered for saving. */
  pickPdfFile(): Promise<PickedPdf>;
  /** Writes `bytes` over the file `fileId` was opened from. */
  saveFile(fileId: string, bytes: Uint8Array, options?: SaveOptions): Promise<SaveResult>;
  /** Asks for a new location, writes there and rebinds `fileId` to it. */
  saveFileAs(fileId: string, bytes: Uint8Array, options?: SaveOptions): Promise<SaveResult>;
  /** Asks for a new file name, writes `bytes` there, and returns a handle bound to it. */
  exportPdf(bytes: Uint8Array, suggestedName: string): Promise<ExportResult>;
  /** Asks for a folder and writes each part as `<baseName>-<n>.pdf` there, never overwriting. */
  exportPdfParts(parts: Uint8Array[], baseName: string): Promise<ExportPartsResult>;
  /** Tells the main process how many documents have unsaved changes, so closing the window can warn. */
  reportDirtyCount(count: number): Promise<void>;
  /** Forgets a file handle when its tab is closed. */
  closeFile(fileId: string): Promise<void>;
}

export function validateSaveArgs(args: readonly unknown[]): args is [string, Uint8Array] | [string, Uint8Array, SaveOptions] {
  if (args.length < 2 || args.length > 3) return false;
  if (typeof args[0] !== 'string' || !FILE_ID_PATTERN.test(args[0]) || !(args[1] instanceof Uint8Array)) return false;
  if (args.length === 2) return true;
  const o = args[2];
  if (typeof o !== 'object' || o === null || Array.isArray(o)) return false;
  const rec = o as Record<string, unknown>;
  const known = Object.keys(rec).every((k) => k === 'backup' || k === 'force');
  return known && (rec.backup === undefined || typeof rec.backup === 'boolean') && (rec.force === undefined || typeof rec.force === 'boolean');
}

export function validateExportArgs(args: readonly unknown[]): args is [Uint8Array, string] {
  return args.length === 2 && args[0] instanceof Uint8Array && typeof args[1] === 'string' && args[1].length <= 200;
}

export function validateExportPartsArgs(args: readonly unknown[]): args is [Uint8Array[], string] {
  return (
    args.length === 2 &&
    Array.isArray(args[0]) &&
    args[0].length >= 1 &&
    args[0].length <= MAX_EXPORT_PARTS &&
    args[0].every((p) => p instanceof Uint8Array) &&
    typeof args[1] === 'string' &&
    args[1].length <= 200
  );
}

export function isExportResult(value: unknown): value is ExportResult {
  if (!isRecord(value)) return false;
  if (value.ok === true) return typeof value.fileId === 'string' && typeof value.name === 'string' && Array.isArray(value.notes);
  return value.ok === false && typeof value.canceled === 'boolean' && typeof value.code === 'string' && typeof value.message === 'string';
}

export function isExportPartsResult(value: unknown): value is ExportPartsResult {
  if (!isRecord(value)) return false;
  if (value.ok === true) return Array.isArray(value.names) && Array.isArray(value.notes);
  return value.ok === false && typeof value.canceled === 'boolean' && typeof value.code === 'string' && typeof value.message === 'string';
}

export function validateDirtyCountArgs(args: readonly unknown[]): args is [number] {
  return args.length === 1 && typeof args[0] === 'number' && Number.isInteger(args[0]) && args[0] >= 0 && args[0] <= 10_000;
}

export function validateFileIdArgs(args: readonly unknown[]): args is [string] {
  return args.length === 1 && typeof args[0] === 'string' && FILE_ID_PATTERN.test(args[0]);
}

export function isSaveResult(value: unknown): value is SaveResult {
  if (!isRecord(value)) return false;
  if (value.ok === true) return typeof value.name === 'string' && Array.isArray(value.notes) && value.notes.every((n) => typeof n === 'string');
  return value.ok === false && typeof value.canceled === 'boolean' && typeof value.code === 'string' && typeof value.message === 'string';
}

export function isPickedPdf(value: unknown): value is PickedPdf {
  if (!isRecord(value) || typeof value.canceled !== 'boolean') return false;
  return value.file === undefined || isOpenPdfFilesResult({ canceled: false, files: [value.file] });
}

/** `openPdfFiles` takes no arguments; reject anything else. */
export function validateOpenPdfFilesArgs(args: readonly unknown[]): boolean {
  return args.length === 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Defense in depth: the renderer re-validates what the main process returns. */
export function isOpenPdfFilesResult(value: unknown): value is OpenPdfFilesResult {
  if (!isRecord(value) || typeof value.canceled !== 'boolean' || !Array.isArray(value.files)) {
    return false;
  }
  return value.files.every((file: unknown) => {
    if (!isRecord(file) || typeof file.name !== 'string') return false;
    if (file.ok === true) {
      return typeof file.size === 'number' && file.data instanceof Uint8Array && typeof file.fileId === 'string';
    }
    return file.ok === false && typeof file.code === 'string' && typeof file.message === 'string';
  });
}
