/**
 * Turns raw file bytes (from the open dialog or from drag-and-drop) into open
 * documents, reporting per-file failures without aborting the rest.
 */

import { EditSession, defaultEditRunner } from '../../engine/edit';
import { XFA_ONLY_MESSAGE } from '../../engine/edit/xfa';
import type { PdfEngine } from '../../engine/pdf/engine';
import { PaperwrightError, classifyPdfError, USER_MESSAGES } from '../../shared/errors';
import { assertPdfBytes } from '../../shared/pdf-bytes';
import { decryptBytes, decryptBytesWithCertificate, encryptionKind, isEncrypted, markProtected, type Decrypted, type ProtectionState } from '../../engine/security/document';
import type { Access } from '../../engine/security/permissions';
import { readCredentials } from '../../engine/signature/pkcs12';
import type { DocumentStore } from './document-store';
import { verifySignatures } from '../../engine/signature/inspect';
import { loadTrusted } from './trust-store';

/**
 * Whether the bytes mention a signature at all (a quick scan, so ordinary files cost nothing): a /ByteRange, or a signature
 * field type (/Sig). A field kept inside a compressed object stream is not seen by this scan.
 */
export function mentionsSignature(bytes: Uint8Array): boolean {
  const byteRange = [0x2f, 0x42, 0x79, 0x74, 0x65, 0x52, 0x61, 0x6e, 0x67, 0x65]; // /ByteRange
  const sig = [0x2f, 0x53, 0x69, 0x67]; // /Sig
  const isNameChar = (c: number | undefined): boolean => c !== undefined && ((c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c === 0x2e || c === 0x5f || c === 0x2d);
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] !== 0x2f) continue;
    if (i + byteRange.length <= bytes.length && byteRange.every((v, k) => bytes[i + k] === v)) return true;
    if (i + sig.length <= bytes.length && sig.every((v, k) => bytes[i + k] === v) && !isNameChar(bytes[i + sig.length])) return true;
  }
  return false;
}

const SCAN_ALL_BYTES = 8 * 1024 * 1024;

/** Checks the signatures of `bytes` (offline) and records the result on the open document. */
export async function scanSignatures(store: DocumentStore, id: string, bytes: Uint8Array): Promise<void> {
  // A signature dictionary is never inside a compressed object stream, but an empty signature field can be: files up to
  // SCAN_ALL_BYTES are therefore always read properly; larger ones only when the quick scan sees a signature.
  if (bytes.length > SCAN_ALL_BYTES && !mentionsSignature(bytes)) {
    store.patch(id, { signatures: [] });
    return;
  }
  try {
    store.patch(id, { signatures: await verifySignatures(bytes, { trusted: loadTrusted() }) });
  } catch {
    store.patch(id, { signatures: [] });
  }
}

/** Asked for the password of a protected file; resolves to null when the reader gives up. */
export type PasswordAsker = (fileName: string, wrong: boolean) => Promise<string | null>;
let askPassword: PasswordAsker | null = null;
export function setPasswordAsker(fn: PasswordAsker | null): void {
  askPassword = fn;
}

/** Asked for the certificate (with its private key) and password that open a file protected for recipients; resolves to null when the reader gives up. */
export type CertificateAsker = (fileName: string, problem: string | null) => Promise<{ data: Uint8Array; password: string } | null>;
let askCertificate: CertificateAsker | null = null;
export function setCertificateAsker(fn: CertificateAsker | null): void {
  askCertificate = fn;
}

export interface OpenFileInput {
  name: string;
  data: Uint8Array;
  /** Main-process handle, when the file came from disk through the desktop app. */
  fileId?: string;
  /** The document is recovered work: unsaved from the start. */
  unsaved?: boolean;
  /** It may only be saved with Save As (its original is gone or was changed by something else). */
  saveAsOnly?: boolean;
  /** The bytes are a repaired copy of a damaged file (set by the repair path itself, so a repair is tried only once). */
  repaired?: boolean;
}

export interface OpenFailure {
  name: string;
  message: string;
}

export interface OpenFilesOutcome {
  opened: string[];
  failures: OpenFailure[];
}

/**
 * A file that cannot be read as it is: rebuild it from the objects found in it and open the result as a repaired copy. The
 * original file is never changed: the copy is unsaved from the start and can only be saved with Save As. Returns undefined when
 * nothing can be repaired, so the caller reports the original problem.
 */
async function tryRepair(engine: PdfEngine, store: DocumentStore, file: OpenFileInput, extra: Parameters<typeof openFileBytes>[3]): Promise<OpenFailure | null | undefined> {
  if (file.repaired) return undefined;
  const salvaged = await defaultEditRunner().salvage(file.data).catch(() => null);
  if (!salvaged) return undefined;
  const failure = await openFileBytes(engine, store, { ...file, data: salvaged.bytes, unsaved: true, saveAsOnly: true, repaired: true }, extra);
  if (failure) return undefined;
  const r = salvaged.report;
  const how = r.root === 'pages' ? 'The page tree was missing, so the pages were collected one by one; sizes or fonts that the old tree shared between pages may be missing.' : r.root === 'catalog' ? 'The document\'s table of contents was missing and was found by searching the file.' : 'The file\'s index was damaged and was rebuilt.';
  store.setNotice(`${file.name} was damaged and could not be opened as it is. Paperwright rebuilt it: ${r.pages} page${r.pages === 1 ? '' : 's'} recovered, ${r.objects} objects${r.lost > 0 ? `, ${r.lost} damaged object${r.lost === 1 ? '' : 's'} could not be read` : ''}. ${how} The original file has not been changed; use Save As to keep the repaired copy.`);
  return null;
}

export async function openFileBytes(
  engine: PdfEngine,
  store: DocumentStore,
  file: OpenFileInput,
  extra: { protection?: ProtectionState; access?: Access; method?: string; signedBytes?: Uint8Array } = {},
): Promise<OpenFailure | null> {
  try {
    assertPdfBytes(file.data);
    if (!extra.protection && askPassword && (await isEncrypted(file.data))) return await openProtected(engine, store, file);
    let session;
    try {
      session = await engine.open(file.data);
    } catch (error) {
      const code = (error instanceof PaperwrightError ? error : classifyPdfError(error)).code;
      if (code === 'invalid-pdf') {
        const repaired = await tryRepair(engine, store, file, extra);
        if (repaired !== undefined) return repaired;
      }
      if ((code !== 'password-required' && code !== 'incorrect-password') || !askPassword) throw error;
      return await openProtected(engine, store, file);
    }
    try {
      const info = await session.getInfo();
      let edit: EditSession | null = null;
      try {
        edit = await EditSession.open(file.data, file.unsaved ? { startUnsaved: true } : {});
      } catch (error) {
        if (error instanceof PaperwrightError && error.code === 'invalid-pdf') {
          const repaired = await tryRepair(engine, store, file, extra);
          if (repaired !== undefined) {
            await session.destroy();
            return repaired;
          }
        }
        edit = null; // viewing still works; editing is simply unavailable
      }
      const addedId = session.id;
      queueMicrotask(() => void scanSignatures(store, addedId, extra.signedBytes ?? file.data));
      store.add({ id: session.id, name: file.name, sizeBytes: file.data.length, session, info, fileId: file.fileId ?? null, ...(file.saveAsOnly ? { saveAsOnly: true } : {}), edit, ...(extra.protection ? { protection: extra.protection, savesProtected: true } : {}), ...(extra.access ? { access: extra.access } : {}), ...(extra.method ? { encryptionMethod: extra.method } : {}) });
      if (info.hasXfa && !info.hasAcroForm) store.setNotice(`${file.name}: ${XFA_ONLY_MESSAGE}`);
    } catch (error) {
      await session.destroy();
      throw error;
    }
    return null;
  } catch (error) {
    const e = error instanceof PaperwrightError ? error : classifyPdfError(error);
    return { name: file.name, message: e.userMessage || USER_MESSAGES[e.code] };
  }
}

/**
 * Unlocks a protected file: the empty password first (many files only restrict permissions), then the reader's
 * password, up to five tries. Returns the failure message when the reader gives up or the file cannot be unlocked.
 */
export async function unlockWithPrompts(name: string, data: Uint8Array): Promise<Decrypted | OpenFailure> {
  if ((await encryptionKind(data)) === 'certificate') return unlockWithCertificate(name, data);
  let wrong = false;
  let password = '';
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      return await decryptBytes(data, password);
    } catch (error) {
      const e = error instanceof PaperwrightError ? error : classifyPdfError(error);
      if (e.code !== 'incorrect-password' && e.code !== 'password-required') return { name, message: e.userMessage || USER_MESSAGES[e.code] };
    }
    if (!askPassword) return { name, message: USER_MESSAGES['password-required'] };
    if (attempt > 0) wrong = true;
    const typed = await askPassword(name, wrong);
    password = '';
    if (typed === null) return { name, message: 'The password was not entered, so the file was not opened.' };
    password = typed;
  }
  return { name, message: USER_MESSAGES['incorrect-password'] };
}

/** Opens a file protected for certificates: asks for a certificate file (with its private key) and password, and tries again until it fits or the reader gives up. */
async function unlockWithCertificate(name: string, data: Uint8Array): Promise<Decrypted | OpenFailure> {
  if (!askCertificate) return { name, message: 'This document is protected for specific certificates. It can be opened in the Paperwright desktop app with a certificate file (.pfx or .p12) that holds your private key.' };
  let problem: string | null = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    const given = await askCertificate(name, problem);
    if (given === null) return { name, message: 'No certificate was chosen, so the file was not opened.' };
    try {
      const credentials = await readCredentials(given.data, given.password);
      return await decryptBytesWithCertificate(data, credentials);
    } catch (error) {
      const e = error instanceof PaperwrightError ? error : classifyPdfError(error);
      problem = e.userMessage || e.message || USER_MESSAGES[e.code];
    }
  }
  return { name, message: problem ?? 'The document could not be opened with that certificate.' };
}

export function isFailure(x: Decrypted | OpenFailure): x is OpenFailure {
  return 'message' in x;
}

const WEAK_CIPHERS = /^RC4/;

/** Opens a protected file unlocked in memory; saving writes it back with its own encryption (same passwords and permissions). */
async function openProtected(engine: PdfEngine, store: DocumentStore, file: OpenFileInput): Promise<OpenFailure | null> {
  const unlocked = await unlockWithPrompts(file.name, file.data);
  if (isFailure(unlocked)) return unlocked;
  const byCertificate = Boolean(unlocked.encryption.info.pub);
  const access: Access = { openedAs: unlocked.openedAs, permissions: unlocked.permissions, ...(byCertificate ? { byCertificate } : {}) };
  const marked = await markProtected(unlocked.bytes, 'original', unlocked.permissions, 'aes256');
  const failure = await openFileBytes(engine, store, { ...file, data: marked }, { protection: { original: unlocked.encryption }, access, method: unlocked.method, signedBytes: file.data });
  if (!failure) {
    const lines = [
      byCertificate ? `This document is protected for specific certificates (${unlocked.method}). It was opened with your certificate and is held unlocked in memory; saving writes it protected again for the same recipients. This protection was not checked with other PDF software.` : `This document is password protected (${unlocked.method}). It was opened with the ${unlocked.openedAs === 'owner' ? 'owner' : 'opening'} password and is held unlocked in memory; saving writes it protected again with its own passwords and permissions.`,
    ];
    if (unlocked.openedAs === 'user' && !byCertificate) {
      const denied = Object.entries(unlocked.permissions).filter(([, ok]) => !ok).length;
      if (denied > 0) lines.push('Some actions are restricted by the document\'s permissions; open it with the owner password to lift that.');
    }
    if (WEAK_CIPHERS.test(unlocked.method)) lines.push(`${unlocked.method} is an old, weak cipher. It is kept as it is; the owner can choose Protect… to re-protect the document with AES-256.`);
    store.setNotice(lines.join('\n'));
  }
  return failure;
}

export async function openFiles(
  engine: PdfEngine,
  store: DocumentStore,
  files: readonly OpenFileInput[],
): Promise<OpenFilesOutcome> {
  const opened: string[] = [];
  const failures: OpenFailure[] = [];
  for (const file of files) {
    const failure = await openFileBytes(engine, store, file);
    if (failure) failures.push(failure);
    else opened.push(file.name);
  }
  if (failures.length > 0) {
    store.setNotice(failures.map((f) => `${f.name}: ${f.message}`).join('\n'));
  }
  return { opened, failures };
}

/** Reads dropped or picked browser File objects into bytes. */
export async function readBrowserFiles(files: readonly File[]): Promise<OpenFileInput[]> {
  const out: OpenFileInput[] = [];
  for (const file of files) {
    out.push({ name: file.name, data: new Uint8Array(await file.arrayBuffer()) });
  }
  return out;
}
