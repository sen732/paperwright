/**
 * The complete, intentionally tiny IPC surface between the renderer and the
 * main process. Every channel is listed here; the preload script exposes only
 * these operations, and the main process validates every request.
 */

import { type PaperwrightErrorCode } from './errors';
import { MAX_PDF_BYTES } from './pdf-bytes';
import type { Preferences } from './preferences';

export const IPC_CHANNELS = {
  openPdfFiles: 'paperwright:open-pdf-files',
  pickPdfFile: 'paperwright:pick-pdf-file',
  pickPdfFiles: 'paperwright:pick-pdf-files',
  pickDataFile: 'paperwright:pick-data-file',
  pickConvertFiles: 'paperwright:pick-convert-files',
  exportFile: 'paperwright:export-file',
  exportFiles: 'paperwright:export-files',
  exportMoreFiles: 'paperwright:export-more-files',
  ocrStatus: 'paperwright:ocr-status',
  ocrRecognize: 'paperwright:ocr-recognize',
  ocrCancel: 'paperwright:ocr-cancel',
  convertStatus: 'paperwright:convert-status',
  convertOffice: 'paperwright:convert-office',
  convertCancel: 'paperwright:convert-cancel',
  saveFile: 'paperwright:save-file',
  saveFileAs: 'paperwright:save-file-as',
  closeFile: 'paperwright:close-file',
  exportPdf: 'paperwright:export-pdf',
  exportPdfParts: 'paperwright:export-pdf-parts',
  reportDirtyCount: 'paperwright:report-dirty-count',
  getPreferences: 'paperwright:get-preferences',
  setPreferences: 'paperwright:set-preferences',
  listRecent: 'paperwright:list-recent',
  openRecent: 'paperwright:open-recent',
  forgetRecent: 'paperwright:forget-recent',
  locateRecent: 'paperwright:locate-recent',
  reportOpenDocuments: 'paperwright:report-open-documents',
  restoreSession: 'paperwright:restore-session',
  takeLaunchFiles: 'paperwright:take-launch-files',
  recoveryWrite: 'paperwright:recovery-write',
  recoveryDiscard: 'paperwright:recovery-discard',
  recoveryList: 'paperwright:recovery-list',
  recoveryOpen: 'paperwright:recovery-open',
  recoveryForget: 'paperwright:recovery-forget',
  print: 'paperwright:print',
  listFonts: 'paperwright:list-fonts',
  readFont: 'paperwright:read-font',
  searchIndex: 'paperwright:search-index',
} as const;

/** Sent by the main process (never by the page): a file was opened from Windows and waits for `takeLaunchFiles`. */
export const LAUNCH_FILES_WAITING = 'paperwright:launch-files-waiting';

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
  /** `folderToken` (exportFiles only): lets `exportMoreFiles` add files to the same folder for a short while, without a dialog. */
  | { ok: true; names: string[]; notes: string[]; folderToken?: string }
  | { ok: false; canceled: boolean; code: PaperwrightErrorCode; message: string };

export const MAX_EXPORT_PARTS = 500;
/** Files picked at once for batch work or multi-document search. */
export const MAX_FILES_PER_PICK = 200;
/** Largest file that can be attached to a PDF or extracted from one (100 MiB). */
export const MAX_DATA_FILE_BYTES = 100 * 1024 * 1024;
export const MAX_EXPORT_FILES = 1000;
export const MAX_EXPORT_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;

/** Any file chosen for attaching: bytes and name only, never a path. */
export type PickedDataFile =
  | { canceled: true }
  | { canceled: false; ok: true; name: string; size: number; data: Uint8Array; modified: number | null }
  | { canceled: false; ok: false; name: string; code: PaperwrightErrorCode; message: string };

/** Several files of any type chosen for conversion: each is either its bytes or the reason it could not be read. */
export type PickedConvertFiles =
  | { canceled: true; files: [] }
  | { canceled: false; files: Array<{ ok: true; name: string; data: Uint8Array } | { ok: false; name: string; message: string }> };

export interface ExportItem {
  name: string;
  bytes: Uint8Array;
}

export const FILE_ID_PATTERN = /^[0-9a-f]{32}$/;

/** A recently opened document as the window sees it: a handle and a name, never a folder. */
export interface RecentDocument {
  id: string;
  name: string;
  openedAt: number;
  /** False when the file is no longer where it was (moved, renamed or deleted). */
  exists: boolean;
}

/** Work that an earlier run of Paperwright left unsaved (it was closed by a crash, a kill or a power cut). */
export interface RecoverableDocument {
  id: string;
  name: string;
  savedAt: number;
  size: number;
  /** `unchanged`: the original is as it was; `changed`: it was modified by something else; `missing`: moved, renamed or deleted; `none`: it was never saved. */
  source: 'unchanged' | 'changed' | 'missing' | 'none';
}

export type RecoveredFile =
  | { ok: true; fileId: string; name: string; data: Uint8Array; source: RecoverableDocument['source']; saveAsOnly: boolean }
  | { ok: false; message: string };

export interface RecoveryWriteInfo {
  /** The window's own id for the document; only used to replace the previous copy of the same document. */
  key: string;
  /** The file handle the document was opened from, or empty. */
  fileId: string;
  name: string;
  revision: number;
}

/** One PDF opened from Windows. `sameFileIds`: handles that already stand for this file, so an open tab can be shown instead of a second one. */
export interface LaunchFile {
  file: PdfFileResult;
  sameFileIds: string[];
}

export function isLaunchFiles(value: unknown): value is LaunchFile[] {
  return (
    Array.isArray(value) &&
    value.every((v) => {
      const r = v as Partial<LaunchFile> | null;
      return typeof r === 'object' && r !== null && isPdfFileResult(r.file) && Array.isArray(r.sameFileIds) && r.sameFileIds.every((id) => typeof id === 'string');
    })
  );
}

/** The sheets to print are already laid out in the window; this describes the paper they were laid out for. */
export interface PrintRequest {
  /** Size of a sheet as laid out, in points. */
  width: number;
  height: number;
  copies: number;
  grey: boolean;
}

export type PrintResult = { ok: true } | { ok: false; canceled: boolean; message: string };

export const MAX_COPIES = 999;
/** Half an inch to 200 inches: what a PDF page can measure and a print system still accepts. */
export const MIN_PRINT_SIDE = 36;
export const MAX_PRINT_SIDE = 14400;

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
  /** Shows an open dialog for several PDFs (batch work, multi-document search). They are registered, so any of them can be opened later and saved back. */
  pickPdfFiles(): Promise<OpenPdfFilesResult>;
  /** Shows an open dialog for one file of any type (to attach to a PDF). Only name, size, bytes and date are returned. */
  pickDataFile(): Promise<PickedDataFile>;
  /** Shows an open dialog for several pictures, text or office files to convert to PDF (at most 50 files, 100 MB each, 400 MB together). */
  pickConvertFiles(): Promise<PickedConvertFiles>;
  /** Asks where to save one file of any type (for example an attachment taken out of a PDF). Never overwrites without the dialog's own confirmation. */
  exportFile(bytes: Uint8Array, suggestedName: string): Promise<ExportPartsResult>;
  /** Whether the local recognition engine is installed, and which languages it has. Nothing leaves the computer. */
  ocrStatus(): Promise<OcrStatus>;
  /** Recognizes one page picture (PNG) with the local engine. `id` lets a later `ocrCancel(id)` stop it. */
  ocrRecognize(request: OcrRequest): Promise<OcrResponse>;
  /** Stops recognition requests that were started with this id. */
  ocrCancel(id: string): Promise<void>;
  /** Whether an office converter (LibreOffice) is installed on this computer. Nothing leaves the computer. */
  convertStatus(): Promise<ConvertStatus>;
  /** Converts one office document to PDF with the local converter. `id` lets a later `convertCancel(id)` stop it. */
  convertOffice(request: ConvertRequest): Promise<ConvertResponse>;
  convertCancel(id: string): Promise<void>;
  /** Asks for a folder and writes each file there under a safe name, never overwriting. */
  exportFiles(items: ExportItem[], title: string): Promise<ExportPartsResult>;
  /**
   * Writes more files into the folder an `exportFiles` call just wrote to (its `folderToken`, usable once, for two minutes), never
   * overwriting. For a file that must name the others as they were really saved, such as a production index.
   */
  exportMoreFiles(folderToken: string, items: ExportItem[]): Promise<ExportPartsResult>;
  /** Asks for a folder and writes each part as `<baseName>-<n>.pdf` there, never overwriting. */
  exportPdfParts(parts: Uint8Array[], baseName: string): Promise<ExportPartsResult>;
  /** Tells the main process how many documents have unsaved changes, so closing the window can warn. */
  reportDirtyCount(count: number): Promise<void>;
  /** Forgets a file handle when its tab is closed. */
  closeFile(fileId: string): Promise<void>;
  /** The saved preferences (always complete and valid). */
  getPreferences(): Promise<Preferences>;
  /** Changes some preferences; returns all of them as stored. Invalid values are replaced by the previous ones. */
  setPreferences(patch: Partial<Preferences>): Promise<Preferences>;
  listRecent(): Promise<RecentDocument[]>;
  /** Opens a recent document again. A file that is gone is reported by name, with the reason. */
  openRecent(id: string): Promise<PdfFileResult>;
  /** Removes one recent document (or all, with no id) from the list. The files themselves are never touched. */
  forgetRecent(id: string | null): Promise<void>;
  /** Asks where a moved or renamed recent document is now, and opens it from there. */
  locateRecent(id: string): Promise<PickedPdf>;
  /** Tells the main process which documents are open, for restoring them at the next start. */
  reportOpenDocuments(fileIds: string[]): Promise<void>;
  /** Opens the documents that were open when Paperwright was last closed. */
  restoreSession(): Promise<OpenPdfFilesResult>;
  /** The PDFs Windows asked Paperwright to open (double-click, "Open with") since the last call. Each is handed over once. */
  takeLaunchFiles(): Promise<LaunchFile[]>;
  /** Calls `listener` when such a file arrives while Paperwright is running. Returns a function that stops it. */
  onLaunchFiles(listener: () => void): () => void;
  /** Stores the unsaved state of one document for recovery. Never overwrites the original. */
  recoveryWrite(info: RecoveryWriteInfo, bytes: Uint8Array): Promise<void>;
  /** Removes the recovery copy of one document (saved, closed, or its changes discarded). */
  recoveryDiscard(key: string): Promise<void>;
  recoveryList(): Promise<RecoverableDocument[]>;
  recoveryOpen(id: string): Promise<RecoveredFile>;
  /** Deletes recovery copies from earlier runs: one, or all with no id. */
  recoveryForget(id: string | null): Promise<void>;
  /** Opens the system's print dialog for the sheets laid out in the window. */
  print(request: PrintRequest): Promise<PrintResult>;
  /** The typefaces installed on this computer that can be put into a document. */
  listFonts(): Promise<InstalledFontFamily[]>;
  /** The font file with an id from the list, or null when it can no longer be read. */
  readFont(id: string): Promise<Uint8Array | null>;
  /** The text kept of the PDFs in folders the reader chose to index (see `IndexRequests`). */
  searchIndex<K extends keyof IndexRequests>(what: K, argument: IndexRequests[K]['argument']): Promise<IndexRequests[K]['answer']>;
}

export type FontStyleKey = 'regular' | 'bold' | 'italic' | 'boldItalic';

export interface InstalledFontFamily {
  family: string;
  /** The styles there are, with the PostScript name and an opaque id for each. */
  names: Partial<Record<FontStyleKey, string>>;
  ids: Partial<Record<FontStyleKey, string>>;
}

export function validateFontIdArgs(args: readonly unknown[]): args is [string] {
  return args.length === 1 && typeof args[0] === 'string' && /^font-\d{1,6}$/.test(args[0]);
}

export function isInstalledFontList(value: unknown): value is InstalledFontFamily[] {
  return Array.isArray(value) && value.every((f) => typeof f === 'object' && f !== null && typeof (f as InstalledFontFamily).family === 'string' && typeof (f as InstalledFontFamily).ids === 'object' && typeof (f as InstalledFontFamily).names === 'object');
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

export function validateExportFileArgs(args: readonly unknown[]): args is [Uint8Array, string] {
  return args.length === 2 && args[0] instanceof Uint8Array && args[0].length <= MAX_DATA_FILE_BYTES && typeof args[1] === 'string' && args[1].length <= 300;
}

export interface OcrStatus {
  available: boolean;
  version: string;
  languages: string[];
  orientation: boolean;
  message: string;
}
export interface OcrRequest {
  id: string;
  png: Uint8Array;
  languages: string[];
  psm: number;
  dpi: number;
  /** Only find which way up the page is (returns `rotate`; no text is recognized). */
  orientation: boolean;
}
export type OcrResponse = { ok: true; tsv: string; rotate: number | null; rotateConfidence: number } | { ok: false; message: string };

export interface ConvertStatus {
  available: boolean;
  version: string;
  extensions: string[];
  message: string;
}
export interface ConvertRequest {
  id: string;
  extension: string;
  bytes: Uint8Array;
}
export type ConvertResponse = { ok: true; pdf: Uint8Array } | { ok: false; message: string };
export const MAX_CONVERT_BYTES = 200 * 1024 * 1024;
export const CONVERT_EXTENSIONS = ['doc', 'docx', 'dot', 'dotx', 'odt', 'ott', 'rtf', 'txt', 'html', 'htm', 'xls', 'xlsx', 'ods', 'csv', 'ppt', 'pptx', 'pps', 'ppsx', 'odp', 'odg', 'vsd', 'vsdx', 'pub'];
export function validateConvertRequestArgs(args: readonly unknown[]): args is [ConvertRequest] {
  if (args.length !== 1) return false;
  const r = args[0];
  if (!isRecord(r) || typeof r.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(r.id)) return false;
  if (typeof r.extension !== 'string' || !CONVERT_EXTENSIONS.includes(r.extension)) return false;
  return r.bytes instanceof Uint8Array && r.bytes.length > 0 && r.bytes.length <= MAX_CONVERT_BYTES;
}
export function isConvertStatus(v: unknown): v is ConvertStatus {
  return isRecord(v) && typeof v.available === 'boolean' && typeof v.version === 'string' && Array.isArray(v.extensions) && v.extensions.every((e) => typeof e === 'string') && typeof v.message === 'string';
}
export function isConvertResponse(v: unknown): v is ConvertResponse {
  if (!isRecord(v) || typeof v.ok !== 'boolean') return false;
  return v.ok ? v.pdf instanceof Uint8Array : typeof v.message === 'string';
}

export const MAX_OCR_PICTURE_BYTES = 200 * 1024 * 1024;

export function validateOcrRequestArgs(args: readonly unknown[]): args is [OcrRequest] {
  if (args.length !== 1) return false;
  const r = args[0];
  if (!isRecord(r)) return false;
  if (typeof r.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(r.id)) return false;
  if (!(r.png instanceof Uint8Array) || r.png.length === 0 || r.png.length > MAX_OCR_PICTURE_BYTES) return false;
  if (!Array.isArray(r.languages) || r.languages.length < 1 || r.languages.length > 6 || !r.languages.every((l) => typeof l === 'string' && /^[A-Za-z0-9_]{2,30}$/.test(l))) return false;
  if (!Number.isInteger(r.psm) || !Number.isInteger(r.dpi) || typeof r.orientation !== 'boolean') return false;
  return true;
}
export function validateOcrCancelArgs(args: readonly unknown[]): args is [string] {
  return args.length === 1 && typeof args[0] === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(args[0]);
}
export function isOcrStatus(v: unknown): v is OcrStatus {
  return isRecord(v) && typeof v.available === 'boolean' && typeof v.version === 'string' && Array.isArray(v.languages) && v.languages.every((l) => typeof l === 'string') && typeof v.orientation === 'boolean' && typeof v.message === 'string';
}
export function isOcrResponse(v: unknown): v is OcrResponse {
  if (!isRecord(v) || typeof v.ok !== 'boolean') return false;
  return v.ok ? typeof v.tsv === 'string' && (v.rotate === null || typeof v.rotate === 'number') && typeof v.rotateConfidence === 'number' : typeof v.message === 'string';
}

export const FOLDER_TOKEN_PATTERN = /^[0-9a-f]{32}$/;

export function validateExportMoreFilesArgs(args: readonly unknown[]): args is [string, ExportItem[]] {
  return args.length === 2 && typeof args[0] === 'string' && FOLDER_TOKEN_PATTERN.test(args[0]) && validateExportFilesArgs([args[1], '']);
}

export function validateExportFilesArgs(args: readonly unknown[]): args is [ExportItem[], string] {
  if (args.length !== 2 || !Array.isArray(args[0]) || typeof args[1] !== 'string' || args[1].length > 200) return false;
  const items = args[0] as unknown[];
  if (items.length < 1 || items.length > MAX_EXPORT_FILES) return false;
  let total = 0;
  for (const it of items) {
    if (!isRecord(it) || typeof it.name !== 'string' || it.name.length > 300 || !(it.bytes instanceof Uint8Array)) return false;
    total += it.bytes.length;
    if (it.bytes.length > MAX_PDF_BYTES || total > MAX_EXPORT_TOTAL_BYTES) return false;
  }
  return true;
}

export function isPickedConvertFiles(v: unknown): v is PickedConvertFiles {
  if (!isRecord(v) || typeof v.canceled !== 'boolean' || !Array.isArray(v.files)) return false;
  return v.files.every((f) => isRecord(f) && typeof f.name === 'string' && (f.ok === true ? f.data instanceof Uint8Array : f.ok === false && typeof f.message === 'string'));
}

export function isPickedDataFile(value: unknown): value is PickedDataFile {
  if (!isRecord(value) || typeof value.canceled !== 'boolean') return false;
  if (value.canceled) return true;
  if (value.ok === true) return typeof value.name === 'string' && typeof value.size === 'number' && value.data instanceof Uint8Array && (value.modified === null || typeof value.modified === 'number');
  return value.ok === false && typeof value.name === 'string' && typeof value.code === 'string' && typeof value.message === 'string';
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

const ID32 = /^[0-9a-f]{32}$/;

export function validateIdArg(args: readonly unknown[]): args is [string] {
  return args.length === 1 && typeof args[0] === 'string' && ID32.test(args[0]);
}

export function validateOptionalIdArg(args: readonly unknown[]): args is [string | null] {
  return args.length === 1 && (args[0] === null || (typeof args[0] === 'string' && ID32.test(args[0])));
}

export function validatePreferencesPatchArgs(args: readonly unknown[]): args is [Record<string, unknown>] {
  return args.length === 1 && typeof args[0] === 'object' && args[0] !== null && !Array.isArray(args[0]) && Object.keys(args[0]).length <= 32;
}

export function validateFileIdListArgs(args: readonly unknown[]): args is [string[]] {
  return args.length === 1 && Array.isArray(args[0]) && args[0].length <= 50 && args[0].every((x) => typeof x === 'string' && FILE_ID_PATTERN.test(x));
}

export const MAX_RECOVERY_KEY = 64;

export function validateRecoveryWriteArgs(args: readonly unknown[]): args is [RecoveryWriteInfo, Uint8Array] {
  if (args.length !== 2 || !(args[1] instanceof Uint8Array) || args[1].length === 0 || args[1].length > MAX_PDF_BYTES) return false;
  const i = args[0];
  if (typeof i !== 'object' || i === null) return false;
  const r = i as Record<string, unknown>;
  return (
    typeof r.key === 'string' && r.key.length > 0 && r.key.length <= MAX_RECOVERY_KEY && typeof r.fileId === 'string' && (r.fileId === '' || FILE_ID_PATTERN.test(r.fileId)) &&
    typeof r.name === 'string' && r.name.length <= 300 && typeof r.revision === 'number' && Number.isFinite(r.revision) && Object.keys(r).length === 4
  );
}

export function validateRecoveryKeyArgs(args: readonly unknown[]): args is [string] {
  return args.length === 1 && typeof args[0] === 'string' && args[0].length > 0 && args[0].length <= MAX_RECOVERY_KEY;
}

export function isPreferences(value: unknown): value is Preferences {
  return isRecord(value) && typeof value.theme === 'string' && typeof value.uiScale === 'number' && typeof value.accent === 'string' && typeof value.autosaveSeconds === 'number';
}

export function isRecentList(value: unknown): value is RecentDocument[] {
  return Array.isArray(value) && value.every((e) => isRecord(e) && typeof e.id === 'string' && typeof e.name === 'string' && typeof e.openedAt === 'number' && typeof e.exists === 'boolean');
}

export function isRecoverableList(value: unknown): value is RecoverableDocument[] {
  return Array.isArray(value) && value.every((e) => isRecord(e) && typeof e.id === 'string' && typeof e.name === 'string' && typeof e.savedAt === 'number' && typeof e.size === 'number' && typeof e.source === 'string');
}

export function isRecoveredFile(value: unknown): value is RecoveredFile {
  if (!isRecord(value)) return false;
  if (value.ok === true) return typeof value.fileId === 'string' && typeof value.name === 'string' && value.data instanceof Uint8Array && typeof value.source === 'string' && typeof value.saveAsOnly === 'boolean';
  return value.ok === false && typeof value.message === 'string';
}

export function isPdfFileResult(value: unknown): value is PdfFileResult {
  return isOpenPdfFilesResult({ canceled: false, files: [value] });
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

export function validatePrintArgs(args: readonly unknown[]): args is [PrintRequest] {
  const r = args[0];
  if (args.length !== 1 || !isRecord(r) || Object.keys(r).length !== 4) return false;
  const side = (v: unknown): boolean => typeof v === 'number' && v >= MIN_PRINT_SIDE && v <= MAX_PRINT_SIDE;
  return side(r.width) && side(r.height) && typeof r.copies === 'number' && Number.isInteger(r.copies) && r.copies >= 1 && r.copies <= MAX_COPIES && typeof r.grey === 'boolean';
}

export function isPrintResult(value: unknown): value is PrintResult {
  if (!isRecord(value)) return false;
  return value.ok === true || (value.ok === false && typeof value.canceled === 'boolean' && typeof value.message === 'string');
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

export interface IndexStatus {
  /** Folders by their last name only; `skipped` counts files whose text could not be read (encrypted or damaged). */
  folders: Array<{ id: string; name: string; documents: number; skipped: number }>;
  documents: number;
}

export interface IndexedDocument {
  id: string;
  name: string;
  pageCount: number;
  /** The id under which the file is open in the window, if it is. */
  openAs: string | null;
}

/** What the window can ask of the search index. */
export interface IndexRequests {
  status: { argument: null; answer: IndexStatus };
  /** Asks for a folder and adds it; null when the reader cancels. */
  'add-folder': { argument: null; answer: IndexStatus | null };
  /** Removes a folder, or all with null, and deletes the text kept for it. */
  'remove-folder': { argument: string | null; answer: IndexStatus };
  /** Finds files that are new, changed or gone. */
  scan: { argument: null; answer: { work: Array<{ id: string; name: string }>; unreachable: string[] } };
  /** The bytes of a file of the index. */
  read: { argument: string; answer: Uint8Array | null };
  store: { argument: { id: string; pages: string[]; reason: string | null }; answer: null };
  list: { argument: null; answer: IndexedDocument[] };
  /** The text of each page. */
  text: { argument: string; answer: string[] | null };
  open: { argument: string; answer: PdfFileResult | null };
}

const INDEX_ID = /^[df]\d{1,9}$/;
/** 100,000 pages and 200 million characters: far beyond any real document. */
export function validateIndexArgs(args: readonly unknown[]): args is { [K in keyof IndexRequests]: [K, IndexRequests[K]['argument']] }[keyof IndexRequests] {
  if (args.length !== 2) return false;
  const [what, a] = args;
  switch (what) {
    case 'status':
    case 'add-folder':
    case 'scan':
    case 'list':
      return a === null;
    case 'remove-folder':
      return a === null || (typeof a === 'string' && INDEX_ID.test(a));
    case 'read':
    case 'text':
    case 'open':
      return typeof a === 'string' && INDEX_ID.test(a);
    case 'store': {
      if (typeof a !== 'object' || a === null) return false;
      const { id, pages, reason } = a as Record<string, unknown>;
      if (typeof id !== 'string' || !INDEX_ID.test(id) || !Array.isArray(pages) || pages.length > 100_000 || !(reason === null || (typeof reason === 'string' && reason.length <= 300))) return false;
      let size = 0;
      return pages.every((p) => typeof p === 'string' && (size += p.length) <= 200_000_000);
    }
    default:
      return false;
  }
}
