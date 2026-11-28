/**
 * The complete, intentionally tiny IPC surface between the renderer and the
 * main process. Every channel is listed here; the preload script exposes only
 * these operations, and the main process validates every request.
 */

import { type PaperwrightErrorCode } from './errors';

export const IPC_CHANNELS = {
  openPdfFiles: 'paperwright:open-pdf-files',
} as const;

export type IpcChannel = (typeof IPC_CHANNELS)[keyof typeof IPC_CHANNELS];

export const ALL_IPC_CHANNELS: readonly string[] = Object.values(IPC_CHANNELS);

export interface OpenedPdfFile {
  ok: true;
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

/** The API surface the preload script exposes as `window.paperwright`. */
export interface PaperwrightApi {
  /** Shows a native open dialog and returns the chosen PDFs' bytes. */
  openPdfFiles(): Promise<OpenPdfFilesResult>;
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
      return typeof file.size === 'number' && file.data instanceof Uint8Array;
    }
    return file.ok === false && typeof file.code === 'string' && typeof file.message === 'string';
  });
}
