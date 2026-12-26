/**
 * IPC request handlers for the main process, free of any Electron import:
 * Electron's dialog is injected through a port. Each handler authenticates the
 * sending frame and validates its arguments before doing any work.
 */

import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { validateBytesForSave } from '../engine/edit/validate';
import { PaperwrightError, makeError, USER_MESSAGES } from '../shared/errors';
import {
  IPC_CHANNELS,
  validateExportArgs,
  validateExportFileArgs,
  validateExportFilesArgs,
  validateExportMoreFilesArgs,
  MAX_DATA_FILE_BYTES,
  MAX_FILES_PER_PICK,
  type PickedDataFile,
  validateExportPartsArgs,
  validateDirtyCountArgs,
  validateFileIdArgs,
  validateIndexArgs,
  validateOpenPdfFilesArgs,
  validateOcrCancelArgs,
  validateConvertRequestArgs,
  CONVERT_EXTENSIONS,
  type ConvertResponse,
  type PickedConvertFiles,
  type ConvertStatus,
  validateOcrRequestArgs,
  type OcrResponse,
  type OcrStatus,
  validateSaveArgs,
  type ExportItem,
  type ExportPartsResult,
  type ExportResult,
  type IpcChannel,
  type LaunchFile,
  type OpenPdfFilesResult,
  type PdfFileResult,
  type PickedPdf,
  type SaveResult,
} from '../shared/ipc';
import { MAX_PDF_BYTES } from '../shared/pdf-bytes';
import { DocumentRegistry } from './documents';
import { nodeFileSystem, readPdfFile, type FileSystemPort } from './file-service';
import type { CommitOptions, CommitResult } from './save/file-committer';
import { defaultOfficePort } from './convert/port';
import { defaultOcrPort } from './ocr/port';
import { createFontHandlers } from './fonts';
import { createPrintHandlers } from './print';
import { isTrustedSender } from './security';
import { createUserData, createUserDataHandlers, type UserData } from './userdata/handlers';
import os from 'node:os';

export interface OpenDialogOptions {
  title: string;
  properties: Array<'openFile' | 'multiSelections' | 'openDirectory' | 'createDirectory'>;
  filters: Array<{ name: string; extensions: string[] }>;
}

export interface SaveDialogOptions {
  title: string;
  defaultPath: string;
  filters: Array<{ name: string; extensions: string[] }>;
}

export interface DialogPort {
  showSaveDialog(options: SaveDialogOptions): Promise<{ canceled: boolean; filePath?: string }>;
  showOpenDialog(options: OpenDialogOptions): Promise<{ canceled: boolean; filePaths: string[] }>;
}

/** The slice of Electron's IpcMainInvokeEvent the handlers rely on. */
export interface IpcEventLike {
  senderFrame?: { url: string } | null;
  /** The window's contents (used for printing only). */
  sender?: unknown;
}

export type IpcHandler = (event: IpcEventLike, ...args: unknown[]) => Promise<unknown>;

export interface IpcDependencies {
  dialog: DialogPort;
  fileSystem?: FileSystemPort;
  /** Writes bytes to a path safely (see save/file-committer). */
  commit(target: string, bytes: Uint8Array, options?: CommitOptions): Promise<CommitResult>;
  registry?: DocumentRegistry;
  /** Called when the renderer reports how many documents have unsaved changes. */
  onDirtyCount?(count: number): void;
  platform?: NodeJS.Platform;
  /** The local recognition engine (replaced in tests). */
  ocr?: OcrPort;
  /** The local office converter (replaced in tests). */
  office?: OfficePort;
  /** Hands over the PDFs Windows asked to open (see launch-files). */
  takeLaunchFiles?(): string[];
  /** Preferences, recent documents and recovery copies. Without it they live in a throw-away folder. */
  userData?: UserData;
}

export interface OfficePort {
  status(): Promise<{ available: boolean; version: string; message: string }>;
  toPdf(bytes: Uint8Array, extension: string, signal: AbortSignal): Promise<Uint8Array>;
}

export interface OcrPort {
  status(): Promise<OcrStatus>;
  recognize(png: Uint8Array, o: { languages: string[]; psm: number; dpi: number; signal: AbortSignal }): Promise<string>;
  orientation(png: Uint8Array, signal: AbortSignal): Promise<{ rotate: number; confidence: number } | null>;
}

/** A file name that is safe to suggest: no folders, no reserved characters, never empty. */
export function safeBaseName(name: string): string {
  const cleaned = name
    .replace(/\.pdf$/i, '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim()
    .slice(0, 120);
  if (cleaned.length === 0) return 'document';
  // Windows device names (CON, NUL, COM1, ...) cannot be file names, with or without an extension.
  return /^(con|prn|aux|nul|conin\$|conout\$|com[1-9]|lpt[1-9])(\..*)?$/i.test(cleaned) ? `_${cleaned}` : cleaned;
}

/**
 * A file name that is safe to create in a folder the user chose, keeping its extension: no folders, no reserved characters, no
 * trailing dots or spaces, no Windows device names, never empty. Used for attachments and batch results.
 */
export function safeFileName(name: string): string {
  const leaf = name.split(/[\\/]/).pop() ?? '';
  const cleaned = leaf.replace(/[:*?"<>|\u0000-\u001f]/g, '_').replace(/^[. ]+/, '').replace(/[. ]+$/g, '').trim().slice(0, 150);
  if (cleaned.length === 0) return 'file';
  return /^(con|prn|aux|nul|conin\$|conout\$|com[1-9]|lpt[1-9])(\..*)?$/i.test(cleaned) ? `_${cleaned}` : cleaned;
}

function saveFailure(error: unknown): SaveResult {
  if (error instanceof PaperwrightError) {
    return { ok: false, canceled: false, code: error.code, message: error.userMessage || USER_MESSAGES[error.code] };
  }
  return { ok: false, canceled: false, code: 'save-failed', message: USER_MESSAGES['save-failed'] };
}

/** Upper bound on files opened by one dialog interaction. */
export const MAX_FILES_PER_OPEN = 50;

export function createIpcHandlers(deps: IpcDependencies): Record<IpcChannel, IpcHandler> {
  const fileSystem = deps.fileSystem ?? nodeFileSystem;
  const userData = deps.userData ?? createUserData(path.join(os.tmpdir(), `paperwright-userdata-${process.pid}`));
  const registry = deps.registry ?? new DocumentRegistry();
  const platform = deps.platform ?? process.platform;
  const ocr: OcrPort = deps.ocr ?? defaultOcrPort();
  const ocrRuns = new Map<string, Set<AbortController>>();
  const office: OfficePort = deps.office ?? defaultOfficePort();
  const convertRuns = new Map<string, Set<AbortController>>();
  /** Folders exportFiles just wrote to, by one-use token (see exportMoreFiles). The renderer never sees the path. */
  const folderTokens = new Map<string, { folder: string; expires: number }>();
  const FOLDER_TOKEN_MS = 120_000;
  /** The same file? Windows paths differ in case and slash style without being different files. */
  const samePath = (a: string, b: string): boolean =>
    platform === 'win32' ? path.win32.normalize(a).toLowerCase() === path.win32.normalize(b).toLowerCase() : a === b;

  async function openOne(filePath: string): Promise<PdfFileResult> {
    let signature: { size: number; mtimeMs: number } | undefined;
    try {
      const st = await fileSystem.stat(filePath);
      if (st.mtimeMs !== undefined) signature = { size: st.size, mtimeMs: st.mtimeMs };
    } catch {
      /* readPdfFile reports the failure */
    }
    const result = await readPdfFile(filePath, fileSystem);
    if (!result.ok) return result;
    const fileId = registry.register(filePath, signature);
    if (!fileId) {
      return { ok: false, name: result.name, code: 'invalid-request', message: `Too many files are open. ${USER_MESSAGES['invalid-request']}` };
    }
    // The list of recent documents is a convenience: a failure to record one never prevents opening.
    void userData.recent.add(filePath).catch(() => undefined);
    return { ...result, fileId };
  }

  async function exists(p: string): Promise<boolean> {
    try {
      await fs.lstat(p);
      return true;
    } catch {
      return false;
    }
  }

  async function checkedBytes(bytes: Uint8Array): Promise<void> {
    if (bytes.length > MAX_PDF_BYTES) throw makeError('file-too-large');
    await validateBytesForSave(bytes);
  }

  /** Writes each item into `folder` under a safe name, never over an existing file or an open document: "name (2).ext" instead. */
  async function writeInto(folder: string, items: ExportItem[]): Promise<ExportPartsResult> {
    const names: string[] = [];
    const notes: string[] = [];
    try {
      for (const it of items) {
        const base = safeFileName(it.name);
        const ext = path.extname(base);
        const stem = ext ? base.slice(0, -ext.length) : base;
        let name = base;
        for (let n = 2; (await exists(path.join(folder, name))) || (registry.idOfPath(path.join(folder, name), platform === 'win32') !== undefined); n++) name = `${stem} (${n})${ext}`;
        const result = await deps.commit(path.join(folder, name), it.bytes, { anyExtension: true });
        names.push(name);
        notes.push(...result.notes);
      }
      return { ok: true, names, notes };
    } catch (error) {
      const f = saveFailure(error);
      const done = names.length > 0 ? ` ${names.length} of ${items.length} files were already written.` : '';
      return f.ok ? { ok: false, canceled: false, code: 'save-failed', message: '' } : { ...f, message: f.message + done };
    }
  }

  const userDataHandlers = createUserDataHandlers({
    userData,
    registry,
    openOne,
    pickOne: async () => {
      const selection = await deps.dialog.showOpenDialog({ title: 'Locate the PDF', properties: ['openFile'], filters: [{ name: 'PDF documents', extensions: ['pdf'] }] });
      return selection.canceled ? undefined : selection.filePaths[0];
    },
    stat: (p) => fileSystem.stat(p),
  });

  return {
    ...userDataHandlers,
    ...createPrintHandlers(),
    ...createFontHandlers(),
    [IPC_CHANNELS.searchIndex]: async (event, ...args) => {
      if (!isTrustedSender(event.senderFrame?.url) || !validateIndexArgs(args)) throw makeError('invalid-request');
      const index = userData.searchIndex;
      const [what, argument] = args;
      switch (what) {
        case 'status':
          return index.status();
        case 'add-folder': {
          const selection = await deps.dialog.showOpenDialog({ title: 'Choose a folder to index', properties: ['openDirectory'], filters: [] });
          const folder = selection.canceled ? undefined : selection.filePaths[0];
          return folder ? index.addFolder(folder) : null;
        }
        case 'remove-folder':
          return index.removeFolder(argument);
        case 'scan':
          return index.scan();
        case 'store':
          await index.store(argument.id, argument.pages, argument.reason);
          return null;
        case 'list':
          return (await index.list()).map(({ path: p, ...d }) => ({ ...d, openAs: registry.idOfPath(p, platform === 'win32') ?? null }));
        case 'text':
          return index.text(argument);
        case 'read': {
          const p = await index.pathOf(argument);
          const r = p ? await readPdfFile(p, fileSystem) : null;
          return r?.ok ? r.data : null;
        }
        case 'open': {
          const p = await index.pathOf(argument);
          return p ? openOne(p) : null;
        }
      }
    },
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
        files.push(await openOne(filePath));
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

    [IPC_CHANNELS.takeLaunchFiles]: async (event, ...args): Promise<LaunchFile[]> => {
      if (!isTrustedSender(event.senderFrame?.url)) throw makeError('invalid-request');
      if (!validateOpenPdfFilesArgs(args)) throw makeError('invalid-request');
      const files: LaunchFile[] = [];
      for (const filePath of deps.takeLaunchFiles?.() ?? []) {
        const sameFileIds = registry.idsOfPath(filePath, platform === 'win32');
        files.push({ file: await openOne(filePath), sameFileIds });
      }
      return files;
    },

    [IPC_CHANNELS.pickPdfFile]: async (event, ...args): Promise<PickedPdf> => {
      if (!isTrustedSender(event.senderFrame?.url)) throw makeError('invalid-request');
      if (!validateOpenPdfFilesArgs(args)) throw makeError('invalid-request');
      const selection = await deps.dialog.showOpenDialog({
        title: 'Choose a PDF',
        properties: ['openFile'],
        filters: [{ name: 'PDF documents', extensions: ['pdf'] }],
      });
      const first = selection.filePaths[0];
      if (selection.canceled || first === undefined) return { canceled: true };
      return { canceled: false, file: { ...(await readPdfFile(first, fileSystem)), fileId: '' } as PdfFileResult };
    },

    [IPC_CHANNELS.pickPdfFiles]: async (event, ...args): Promise<OpenPdfFilesResult> => {
      if (!isTrustedSender(event.senderFrame?.url)) throw makeError('invalid-request');
      if (!validateOpenPdfFilesArgs(args)) throw makeError('invalid-request');
      const selection = await deps.dialog.showOpenDialog({
        title: 'Choose PDFs',
        properties: ['openFile', 'multiSelections'],
        filters: [{ name: 'PDF documents', extensions: ['pdf'] }],
      });
      if (selection.canceled || selection.filePaths.length === 0) return { canceled: true, files: [] };
      const files: PdfFileResult[] = [];
      for (const filePath of selection.filePaths.slice(0, MAX_FILES_PER_PICK)) files.push(await openOne(filePath));
      if (selection.filePaths.length > MAX_FILES_PER_PICK) {
        files.push({ ok: false, name: `${selection.filePaths.length - MAX_FILES_PER_PICK} more files`, code: 'invalid-request', message: `Only ${MAX_FILES_PER_PICK} files can be chosen at once.` });
      }
      return { canceled: false, files };
    },

    [IPC_CHANNELS.pickDataFile]: async (event, ...args): Promise<PickedDataFile> => {
      if (!isTrustedSender(event.senderFrame?.url)) throw makeError('invalid-request');
      if (!validateOpenPdfFilesArgs(args)) throw makeError('invalid-request');
      const selection = await deps.dialog.showOpenDialog({ title: 'Choose a file to attach', properties: ['openFile'], filters: [] });
      const first = selection.filePaths[0];
      if (selection.canceled || first === undefined) return { canceled: true };
      const name = path.basename(first);
      try {
        const st = await fileSystem.stat(first);
        if (!st.isFile) throw makeError('read-failed');
        if (st.size > MAX_DATA_FILE_BYTES) return { canceled: false, ok: false, name, code: 'file-too-large', message: `That file is larger than ${MAX_DATA_FILE_BYTES / 1024 / 1024} MB.` };
        const data = await fileSystem.readFile(first);
        return { canceled: false, ok: true, name, size: data.length, data, modified: st.mtimeMs ?? null };
      } catch (error) {
        const e = error instanceof PaperwrightError ? error : makeError('read-failed', error);
        return { canceled: false, ok: false, name, code: e.code, message: e.userMessage || USER_MESSAGES[e.code] };
      }
    },

    [IPC_CHANNELS.pickConvertFiles]: async (event, ...args): Promise<PickedConvertFiles> => {
      if (!isTrustedSender(event.senderFrame?.url)) throw makeError('invalid-request');
      if (!validateOpenPdfFilesArgs(args)) throw makeError('invalid-request');
      const selection = await deps.dialog.showOpenDialog({
        title: 'Choose pictures, text or office files to convert to PDF',
        properties: ['openFile', 'multiSelections'],
        filters: [{ name: 'Pictures, text and office documents', extensions: ['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'tif', 'tiff', 'txt', ...CONVERT_EXTENSIONS.filter((e) => e !== 'txt')] }, { name: 'All files', extensions: ['*'] }],
      });
      if (selection.canceled || selection.filePaths.length === 0) return { canceled: true, files: [] };
      const files: Extract<PickedConvertFiles, { canceled: false }>['files'] = [];
      let total = 0;
      for (const filePath of selection.filePaths.slice(0, 50)) {
        const name = path.basename(filePath);
        try {
          const st = await fileSystem.stat(filePath);
          if (!st.isFile) throw makeError('read-failed');
          if (st.size > MAX_DATA_FILE_BYTES) {
            files.push({ ok: false, name, message: `That file is larger than ${MAX_DATA_FILE_BYTES / 1024 / 1024} MB.` });
            continue;
          }
          if (total + st.size > 4 * MAX_DATA_FILE_BYTES) {
            files.push({ ok: false, name, message: 'The files chosen together are larger than 400 MB.' });
            continue;
          }
          total += st.size;
          files.push({ ok: true, name, data: await fileSystem.readFile(filePath) });
        } catch (error) {
          const e = error instanceof PaperwrightError ? error : makeError('read-failed', error);
          files.push({ ok: false, name, message: e.userMessage || USER_MESSAGES[e.code] });
        }
      }
      if (selection.filePaths.length > 50) files.push({ ok: false, name: `${selection.filePaths.length - 50} more files`, message: 'Only 50 files can be chosen at once.' });
      return { canceled: false, files };
    },

    [IPC_CHANNELS.exportFile]: async (event, ...args): Promise<ExportPartsResult> => {
      if (!isTrustedSender(event.senderFrame?.url)) throw makeError('invalid-request');
      if (!validateExportFileArgs(args)) throw makeError('invalid-request');
      const [bytes, suggested] = args;
      const base = safeFileName(suggested);
      const ext = path.extname(base);
      const choice = await deps.dialog.showSaveDialog({
        title: 'Save file',
        defaultPath: base,
        filters: ext ? [{ name: `${ext.slice(1).toUpperCase()} files`, extensions: [ext.slice(1)] }, { name: 'All files', extensions: ['*'] }] : [{ name: 'All files', extensions: ['*'] }],
      });
      if (choice.canceled || !choice.filePath) return { ok: false, canceled: true, code: 'cancelled', message: USER_MESSAGES.cancelled };
      if (registry.idOfPath(choice.filePath, platform === 'win32') !== undefined) {
        return { ok: false, canceled: false, code: 'save-refused', message: 'That file is open in another tab. Choose a different name.' };
      }
      try {
        const result = await deps.commit(choice.filePath, bytes, { anyExtension: true });
        return { ok: true, names: [path.basename(choice.filePath)], notes: result.notes };
      } catch (error) {
        const f = saveFailure(error);
        return f.ok ? { ok: false, canceled: false, code: 'save-failed', message: '' } : f;
      }
    },

    [IPC_CHANNELS.convertStatus]: async (event, ...args): Promise<ConvertStatus> => {
      if (!isTrustedSender(event.senderFrame?.url) || args.length !== 0) throw makeError('invalid-request');
      const s = await office.status();
      return { available: s.available, version: s.version, extensions: s.available ? CONVERT_EXTENSIONS : [], message: s.message };
    },

    [IPC_CHANNELS.convertOffice]: async (event, ...args): Promise<ConvertResponse> => {
      if (!isTrustedSender(event.senderFrame?.url)) throw makeError('invalid-request');
      if (!validateConvertRequestArgs(args)) throw makeError('invalid-request');
      const [req] = args;
      const controller = new AbortController();
      const list = convertRuns.get(req.id) ?? new Set<AbortController>();
      list.add(controller);
      convertRuns.set(req.id, list);
      try {
        const pdf = await office.toPdf(req.bytes, req.extension, controller.signal);
        return { ok: true, pdf };
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message.slice(0, 300) : 'The conversion failed.' };
      } finally {
        list.delete(controller);
        if (list.size === 0) convertRuns.delete(req.id);
      }
    },

    [IPC_CHANNELS.convertCancel]: async (event, ...args): Promise<void> => {
      if (!isTrustedSender(event.senderFrame?.url)) throw makeError('invalid-request');
      if (args.length !== 1 || typeof args[0] !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(args[0])) throw makeError('invalid-request');
      for (const c of convertRuns.get(args[0]) ?? []) c.abort();
    },

    [IPC_CHANNELS.ocrStatus]: async (event, ...args): Promise<OcrStatus> => {
      if (!isTrustedSender(event.senderFrame?.url) || args.length !== 0) throw makeError('invalid-request');
      const s = await ocr.status();
      return { available: s.available, version: s.version, languages: s.languages, orientation: s.orientation, message: s.message };
    },

    [IPC_CHANNELS.ocrRecognize]: async (event, ...args): Promise<OcrResponse> => {
      if (!isTrustedSender(event.senderFrame?.url)) throw makeError('invalid-request');
      if (!validateOcrRequestArgs(args)) throw makeError('invalid-request');
      const [req] = args;
      const controller = new AbortController();
      const list = ocrRuns.get(req.id) ?? new Set<AbortController>();
      list.add(controller);
      ocrRuns.set(req.id, list);
      try {
        if (req.orientation) {
          const o = await ocr.orientation(req.png, controller.signal);
          return { ok: true, tsv: '', rotate: o ? o.rotate : null, rotateConfidence: o ? o.confidence : 0 };
        }
        const tsv = await ocr.recognize(req.png, { languages: req.languages, psm: req.psm, dpi: req.dpi, signal: controller.signal });
        return { ok: true, tsv, rotate: null, rotateConfidence: 0 };
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message.slice(0, 300) : 'Recognition failed.' };
      } finally {
        list.delete(controller);
        if (list.size === 0) ocrRuns.delete(req.id);
      }
    },

    [IPC_CHANNELS.ocrCancel]: async (event, ...args): Promise<void> => {
      if (!isTrustedSender(event.senderFrame?.url)) throw makeError('invalid-request');
      if (!validateOcrCancelArgs(args)) throw makeError('invalid-request');
      for (const c of ocrRuns.get(args[0]) ?? []) c.abort();
    },

    [IPC_CHANNELS.exportFiles]: async (event, ...args): Promise<ExportPartsResult> => {
      if (!isTrustedSender(event.senderFrame?.url)) throw makeError('invalid-request');
      if (!validateExportFilesArgs(args)) throw makeError('invalid-request');
      const [items, title] = args;
      try {
        for (const it of items) if (/\.pdf$/i.test(it.name)) await checkedBytes(it.bytes);
      } catch (error) {
        const f = saveFailure(error);
        return f.ok ? { ok: false, canceled: false, code: 'save-failed', message: '' } : f;
      }
      const choice = await deps.dialog.showOpenDialog({ title: title || 'Choose a folder', properties: ['openDirectory', 'createDirectory'], filters: [] });
      const folder = choice.filePaths[0];
      if (choice.canceled || folder === undefined) return { ok: false, canceled: true, code: 'cancelled', message: USER_MESSAGES.cancelled };
      const r = await writeInto(folder, items);
      if (!r.ok) return r;
      const now = Date.now();
      for (const [k, v] of folderTokens) if (v.expires <= now) folderTokens.delete(k);
      const folderToken = randomBytes(16).toString('hex');
      folderTokens.set(folderToken, { folder, expires: now + FOLDER_TOKEN_MS });
      return { ...r, folderToken };
    },

    [IPC_CHANNELS.exportMoreFiles]: async (event, ...args): Promise<ExportPartsResult> => {
      if (!isTrustedSender(event.senderFrame?.url)) throw makeError('invalid-request');
      if (!validateExportMoreFilesArgs(args)) throw makeError('invalid-request');
      const [token, items] = args;
      const entry = folderTokens.get(token);
      folderTokens.delete(token);
      if (!entry || entry.expires <= Date.now()) return { ok: false, canceled: false, code: 'save-refused', message: 'The folder is no longer known. Save the files again.' };
      try {
        for (const it of items) if (/\.pdf$/i.test(it.name)) await checkedBytes(it.bytes);
      } catch (error) {
        const f = saveFailure(error);
        return f.ok ? { ok: false, canceled: false, code: 'save-failed', message: '' } : f;
      }
      return writeInto(entry.folder, items);
    },


    [IPC_CHANNELS.saveFile]: async (event, ...args): Promise<SaveResult> => {
      if (!isTrustedSender(event.senderFrame?.url)) throw makeError('invalid-request');
      if (!validateSaveArgs(args)) throw makeError('invalid-request');
      const [fileId, bytes, options] = args;
      const target = registry.pathOf(fileId);
      if (!target) throw makeError('invalid-request');
      if (registry.isSaveAsOnly(fileId)) return { ok: false, canceled: false, code: 'save-refused', message: 'This recovered document can only be saved with Save As, to a place you choose.' };
      try {
        await checkedBytes(bytes);
        const result = await deps.commit(target, bytes, {
          expected: registry.signatureOf(fileId),
          force: options?.force === true,
          backup: options?.backup === true,
        });
        registry.setSignature(fileId, result.signature);
        return { ok: true, name: path.basename(target), notes: result.notes };
      } catch (error) {
        return saveFailure(error);
      }
    },

    [IPC_CHANNELS.saveFileAs]: async (event, ...args): Promise<SaveResult> => {
      if (!isTrustedSender(event.senderFrame?.url)) throw makeError('invalid-request');
      if (!validateSaveArgs(args)) throw makeError('invalid-request');
      const [fileId, bytes, options] = args;
      const current = registry.pathOf(fileId);
      if (!current) throw makeError('invalid-request');
      try {
        await checkedBytes(bytes);
      } catch (error) {
        return saveFailure(error);
      }
      const choice = await deps.dialog.showSaveDialog({
        title: 'Save PDF as',
        defaultPath: current,
        filters: [{ name: 'PDF documents', extensions: ['pdf'] }],
      });
      if (choice.canceled || !choice.filePath) {
        return { ok: false, canceled: true, code: 'cancelled', message: USER_MESSAGES.cancelled };
      }
      let target = choice.filePath;
      if (!/\.pdf$/i.test(target)) target += '.pdf';
      const other = registry.idOfPath(target, platform === 'win32');
      if (other !== undefined && other !== fileId) {
        return { ok: false, canceled: false, code: 'save-refused', message: 'That file is open in another tab. Close it first or choose a different name.' };
      }
      try {
        const result = await deps.commit(target, bytes, {
          backup: options?.backup === true,
          expected: samePath(target, current) ? registry.signatureOf(fileId) : undefined,
          force: options?.force === true,
        });
        registry.rebind(fileId, target);
        registry.setSignature(fileId, result.signature);
        void userData.recent.add(target).catch(() => undefined);
        return { ok: true, name: path.basename(target), notes: result.notes };
      } catch (error) {
        return saveFailure(error);
      }
    },

    [IPC_CHANNELS.exportPdf]: async (event, ...args): Promise<ExportResult> => {
      if (!isTrustedSender(event.senderFrame?.url)) throw makeError('invalid-request');
      if (!validateExportArgs(args)) throw makeError('invalid-request');
      const [bytes, suggested] = args;
      try {
        await checkedBytes(bytes);
      } catch (error) {
        const f = saveFailure(error);
        return f.ok ? { ok: false, canceled: false, code: 'save-failed', message: '' } : f;
      }
      const choice = await deps.dialog.showSaveDialog({
        title: 'Save new PDF',
        defaultPath: `${safeBaseName(suggested)}.pdf`,
        filters: [{ name: 'PDF documents', extensions: ['pdf'] }],
      });
      if (choice.canceled || !choice.filePath) {
        return { ok: false, canceled: true, code: 'cancelled', message: USER_MESSAGES.cancelled };
      }
      let target = choice.filePath;
      if (!/\.pdf$/i.test(target)) target += '.pdf';
      if (registry.idOfPath(target, platform === 'win32') !== undefined) {
        return { ok: false, canceled: false, code: 'save-refused', message: 'That file is open in another tab. Close it first or choose a different name.' };
      }
      try {
        const result = await deps.commit(target, bytes);
        const fileId = registry.register(target, result.signature);
        if (!fileId) throw makeError('invalid-request');
        return { ok: true, fileId, name: path.basename(target), notes: result.notes };
      } catch (error) {
        const f = saveFailure(error);
        return f.ok ? { ok: false, canceled: false, code: 'save-failed', message: '' } : f;
      }
    },

    [IPC_CHANNELS.exportPdfParts]: async (event, ...args): Promise<ExportPartsResult> => {
      if (!isTrustedSender(event.senderFrame?.url)) throw makeError('invalid-request');
      if (!validateExportPartsArgs(args)) throw makeError('invalid-request');
      const [parts, base] = args;
      try {
        for (const part of parts) await checkedBytes(part);
      } catch (error) {
        const f = saveFailure(error);
        return f.ok ? { ok: false, canceled: false, code: 'save-failed', message: '' } : f;
      }
      const choice = await deps.dialog.showOpenDialog({
        title: 'Choose a folder for the new PDFs',
        properties: ['openDirectory', 'createDirectory'],
        filters: [],
      });
      const folder = choice.filePaths[0];
      if (choice.canceled || folder === undefined) {
        return { ok: false, canceled: true, code: 'cancelled', message: USER_MESSAGES.cancelled };
      }
      const stem = safeBaseName(base);
      const width = String(parts.length).length;
      const names: string[] = [];
      const notes: string[] = [];
      try {
        for (const [i, part] of parts.entries()) {
          let name = `${stem}-${String(i + 1).padStart(width, '0')}.pdf`;
          for (let n = 2; await exists(path.join(folder, name)); n++) {
            name = `${stem}-${String(i + 1).padStart(width, '0')} (${n}).pdf`;
          }
          const result = await deps.commit(path.join(folder, name), part);
          names.push(name);
          notes.push(...result.notes);
        }
        return { ok: true, names, notes };
      } catch (error) {
        const f = saveFailure(error);
        const done = names.length > 0 ? ` ${names.length} of ${parts.length} files were already written.` : '';
        return f.ok ? { ok: false, canceled: false, code: 'save-failed', message: '' } : { ...f, message: f.message + done };
      }
    },

    [IPC_CHANNELS.reportDirtyCount]: async (event, ...args): Promise<void> => {
      if (!isTrustedSender(event.senderFrame?.url)) throw makeError('invalid-request');
      if (!validateDirtyCountArgs(args)) throw makeError('invalid-request');
      deps.onDirtyCount?.(args[0]);
    },

    [IPC_CHANNELS.closeFile]: async (event, ...args): Promise<void> => {
      if (!isTrustedSender(event.senderFrame?.url)) throw makeError('invalid-request');
      if (!validateFileIdArgs(args)) throw makeError('invalid-request');
      registry.release(args[0]);
    },
  };
}
