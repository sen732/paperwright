/**
 * Turns raw file bytes (from the open dialog or from drag-and-drop) into open
 * documents, reporting per-file failures without aborting the rest.
 */

import { EditSession } from '../../engine/edit';
import type { PdfEngine } from '../../engine/pdf/engine';
import { PaperwrightError, classifyPdfError, USER_MESSAGES } from '../../shared/errors';
import { assertPdfBytes } from '../../shared/pdf-bytes';
import { decryptBytes, markProtected } from '../../engine/security/document';
import type { DocumentStore } from './document-store';

/** Asked for the password of a protected file; resolves to null when the reader gives up. */
export type PasswordAsker = (fileName: string, wrong: boolean) => Promise<string | null>;
let askPassword: PasswordAsker | null = null;
export function setPasswordAsker(fn: PasswordAsker | null): void {
  askPassword = fn;
}

export interface OpenFileInput {
  name: string;
  data: Uint8Array;
  /** Main-process handle, when the file came from disk through the desktop app. */
  fileId?: string;
}

export interface OpenFailure {
  name: string;
  message: string;
}

export interface OpenFilesOutcome {
  opened: string[];
  failures: OpenFailure[];
}

export async function openFileBytes(
  engine: PdfEngine,
  store: DocumentStore,
  file: OpenFileInput,
  extra: { passwords?: { user: string; owner: string }; viewOnly?: boolean } = {},
): Promise<OpenFailure | null> {
  try {
    assertPdfBytes(file.data);
    let session;
    try {
      session = await engine.open(file.data);
    } catch (error) {
      const code = (error instanceof PaperwrightError ? error : classifyPdfError(error)).code;
      if ((code !== 'password-required' && code !== 'incorrect-password') || !askPassword) throw error;
      return await openProtected(engine, store, file, code === 'incorrect-password');
    }
    try {
      const info = await session.getInfo();
      let edit: EditSession | null = null;
      try {
        edit = extra.viewOnly ? null : await EditSession.open(file.data);
      } catch {
        edit = null; // viewing still works; editing is simply unavailable
      }
      store.add({ id: session.id, name: file.name, sizeBytes: file.data.length, session, info, fileId: file.fileId ?? null, edit, ...(extra.passwords ? { passwords: extra.passwords } : {}) });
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

/** Asks for the password, unlocks the file in memory and opens it; saving writes it protected again (with the same password) unless the reader removes the protection. */
async function openProtected(engine: PdfEngine, store: DocumentStore, file: OpenFileInput, wrong: boolean): Promise<OpenFailure | null> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const password = await askPassword!(file.name, wrong || attempt > 0);
    if (password === null) return { name: file.name, message: 'The password was not entered, so the file was not opened.' };
    try {
      const unlocked = await decryptBytes(file.data, password);
      const canEdit = unlocked.openedAs === 'owner' || unlocked.permissions.modify;
      const marked = await markProtected(unlocked.bytes, unlocked.permissions, 'aes256');
      const failure = await openFileBytes(engine, store, { ...file, data: marked }, { passwords: { user: password, owner: password }, viewOnly: !canEdit });
      if (!failure) {
        store.setNotice(
          canEdit
            ? 'This document is password protected. It is open unlocked; saving keeps it protected with the password you entered (as both the opening and the permissions password). Use Protect… in the Comment row to change that.'
            : 'This document is password protected and its permissions do not allow editing, so it is open for viewing only. Open it with the owner password to edit it.',
        );
      }
      return failure;
    } catch (error) {
      const e = error instanceof PaperwrightError ? error : classifyPdfError(error);
      if (e.code === 'incorrect-password' || e.code === 'password-required') continue;
      return { name: file.name, message: e.userMessage || USER_MESSAGES[e.code] };
    }
  }
  return { name: file.name, message: USER_MESSAGES['incorrect-password'] };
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
