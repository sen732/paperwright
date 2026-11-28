/**
 * IPC request handlers for the main process, free of any Electron import:
 * Electron's dialog is injected through a port. Each handler authenticates the
 * sending frame and validates its arguments before doing any work.
 */

import { makeError, USER_MESSAGES } from '../shared/errors';
import {
  IPC_CHANNELS,
  validateOpenPdfFilesArgs,
  type IpcChannel,
  type OpenPdfFilesResult,
  type PdfFileResult,
} from '../shared/ipc';
import { nodeFileSystem, readPdfFile, type FileSystemPort } from './file-service';
import { isTrustedSender } from './security';

export interface OpenDialogOptions {
  title: string;
  properties: Array<'openFile' | 'multiSelections'>;
  filters: Array<{ name: string; extensions: string[] }>;
}

export interface DialogPort {
  showOpenDialog(options: OpenDialogOptions): Promise<{ canceled: boolean; filePaths: string[] }>;
}

/** The slice of Electron's IpcMainInvokeEvent the handlers rely on. */
export interface IpcEventLike {
  senderFrame?: { url: string } | null;
}

export type IpcHandler = (event: IpcEventLike, ...args: unknown[]) => Promise<unknown>;

export interface IpcDependencies {
  dialog: DialogPort;
  fileSystem?: FileSystemPort;
}

/** Upper bound on files opened by one dialog interaction. */
export const MAX_FILES_PER_OPEN = 50;

export function createIpcHandlers(deps: IpcDependencies): Record<IpcChannel, IpcHandler> {
  const fileSystem = deps.fileSystem ?? nodeFileSystem;

  return {
    [IPC_CHANNELS.openPdfFiles]: async (event, ...args): Promise<OpenPdfFilesResult> => {
      if (!isTrustedSender(event.senderFrame?.url)) throw makeError('invalid-request');
      if (!validateOpenPdfFilesArgs(args)) throw makeError('invalid-request');

      const selection = await deps.dialog.showOpenDialog({
        title: 'Open PDF',
        properties: ['openFile', 'multiSelections'],
        filters: [{ name: 'PDF documents', extensions: ['pdf'] }],
      });
      if (selection.canceled || selection.filePaths.length === 0) {
        return { canceled: true, files: [] };
      }

      const accepted = selection.filePaths.slice(0, MAX_FILES_PER_OPEN);
      const files: PdfFileResult[] = [];
      for (const filePath of accepted) {
        files.push(await readPdfFile(filePath, fileSystem));
      }
      for (const filePath of selection.filePaths.slice(MAX_FILES_PER_OPEN)) {
        files.push({
          ok: false,
          name: filePath.split(/[\\/]/).pop() ?? 'file',
          code: 'invalid-request',
          message: `Only ${MAX_FILES_PER_OPEN} files can be opened at once. ${USER_MESSAGES['invalid-request']}`,
        });
      }
      return { canceled: false, files };
    },
  };
}
