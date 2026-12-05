/**
 * Turns raw file bytes (from the open dialog or from drag-and-drop) into open
 * documents, reporting per-file failures without aborting the rest.
 */

import { EditSession } from '../../engine/edit';
import type { PdfEngine } from '../../engine/pdf/engine';
import { PaperwrightError, classifyPdfError, USER_MESSAGES } from '../../shared/errors';
import { assertPdfBytes } from '../../shared/pdf-bytes';
import type { DocumentStore } from './document-store';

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
): Promise<OpenFailure | null> {
  try {
    assertPdfBytes(file.data);
    const session = await engine.open(file.data);
    try {
      const info = await session.getInfo();
      let edit: EditSession | null = null;
      try {
        edit = await EditSession.open(file.data);
      } catch {
        edit = null; // viewing still works; editing is simply unavailable
      }
      store.add({ id: session.id, name: file.name, sizeBytes: file.data.length, session, info, fileId: file.fileId ?? null, edit });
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
