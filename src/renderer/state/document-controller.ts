/**
 * DocumentController: turns user intents (rotate these pages, undo, save,
 * extract...) into edits on a document's EditSession, keeps the viewer in step
 * with the edited bytes, and talks to the main process for anything that
 * touches the disk. It never shows UI: failures become store notices.
 */

import {
  defaultEditRunner,
  type EditOperation,
  type EditResult,
  type EditWarning,
} from '../../engine/edit';
import type { PdfEngine } from '../../engine/pdf/engine';
import { PaperwrightError, USER_MESSAGES, classifyPdfError } from '../../shared/errors';
import type { PaperwrightApi } from '../../shared/ipc';
import type { DocumentStore, OpenDocument } from './document-store';
import { protectBytes } from '../../engine/security/document';
import type { Permissions } from '../../engine/security/standard-handler';
import { openFileBytes } from './open-files';

export interface ControllerDeps {
  engine: PdfEngine;
  store: DocumentStore;
  /** Present only inside the desktop app. */
  api: () => PaperwrightApi | undefined;
  /** Whether to keep the previous version as a .bak file when saving over a file. */
  keepBackup?: () => boolean;
}

/** How the pages of an edited document relate to the ones before the edit. */
type PageChange = { pageMap: number[]; changedPages: number[] };

export interface MergeInput {
  name: string;
  bytes: Uint8Array;
}

function messageOf(error: unknown): string {
  const e = error instanceof PaperwrightError ? error : classifyPdfError(error);
  return e.userMessage || USER_MESSAGES[e.code];
}

function warningsText(warnings: readonly EditWarning[]): string | null {
  return warnings.length > 0 ? warnings.map((w) => w.message).join('\n') : null;
}

export function baseName(name: string): string {
  return name.replace(/\.pdf$/i, '');
}

export class DocumentController {
  private readonly deps: ControllerDeps;
  private readonly chains = new Map<string, Promise<unknown>>();

  constructor(deps: ControllerDeps) {
    this.deps = deps;
  }

  private get store(): DocumentStore {
    return this.deps.store;
  }

  /** Runs `task` after every earlier task for the same document has finished. */
  private enqueue<T>(id: string, task: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(id) ?? Promise.resolve();
    const next = previous.then(task, task);
    this.chains.set(
      id,
      next.catch(() => undefined),
    );
    return next;
  }

  private editable(id: string): OpenDocument | null {
    const doc = this.store.get(id);
    if (!doc) return null;
    if (!doc.edit || doc.edit.getSnapshot().editable === false) {
      const reason = doc.edit?.getSnapshot().refusals[0]?.reason ?? 'This document cannot be edited.';
      this.store.setNotice(reason);
      return null;
    }
    return doc;
  }

  /**
   * Shows the edit session's current bytes. The viewer is updated in place from `change` (how the pages relate to
   * the ones on screen); `page` is the page to scroll to, omitted to keep the reader's place.
   */
  private async reload(id: string, page: number | undefined, change: PageChange | null): Promise<void> {
    const doc = this.store.get(id);
    if (!doc?.edit) return;
    const bytes = doc.edit.bytes;
    const session = await this.deps.engine.open(bytes);
    let info = null;
    try {
      info = await session.getInfo();
    } catch (error) {
      await session.destroy();
      throw error;
    }
    const old = this.store.replaceSession(id, session, info, bytes.length, {
      pageMap: change?.pageMap ?? null,
      changedPages: change?.changedPages ?? [],
      ...(page !== undefined ? { page } : {}),
    });
    // Null when a view took over: it destroys the old session once it no longer shows it.
    if (old) await old.destroy();
  }

  /** Applies an edit and refreshes the viewer. On any failure the document is left exactly as it was. */
  edit(id: string, operation: EditOperation, currentPage: (result: EditResult) => number): Promise<boolean> {
    return this.enqueue(id, async () => {
      const doc = this.editable(id);
      if (!doc?.edit) return false;
      let result: EditResult;
      try {
        result = await doc.edit.apply(operation);
      } catch (error) {
        // A cancelled edit (the tab was closed, the work was stopped on purpose) is not a failure to report.
        if (!(error instanceof PaperwrightError && error.code === 'cancelled')) this.store.setNotice(messageOf(error));
        return false;
      }
      try {
        await this.reload(id, currentPage(result), result);
      } catch (error) {
        // The edited file cannot be displayed: do not keep it.
        doc.edit.undo();
        try {
          // The screen never showed the failed edit, so it already matches the restored bytes: nothing moved.
          const count = doc.edit.getSnapshot().pageCount;
          await this.reload(id, undefined, { pageMap: Array.from({ length: count }, (_, i) => i), changedPages: [] });
        } catch {
          /* the previous state was displayable a moment ago */
        }
        this.store.setNotice(`${result.description} was undone because the result could not be displayed. ${messageOf(error)}`);
        return false;
      }
      const note = warningsText(result.warnings);
      this.store.setNotice(note);
      return true;
    });
  }

  private step(id: string, direction: 'undo' | 'redo'): Promise<boolean> {
    return this.enqueue(id, async () => {
      const doc = this.store.get(id);
      if (!doc?.edit) return false;
      const moved = direction === 'undo' ? doc.edit.undo() : doc.edit.redo();
      if (!moved) return false;
      try {
        await this.reload(id, undefined, doc.edit.lastMove);
        return true;
      } catch (error) {
        this.store.setNotice(messageOf(error));
        return false;
      }
    });
  }

  undo(id: string): Promise<boolean> {
    return this.step(id, 'undo');
  }

  redo(id: string): Promise<boolean> {
    return this.step(id, 'redo');
  }

  // -- saving -----------------------------------------------------------------

  save(id: string, force = false): Promise<boolean> {
    return this.enqueue(id, () => this.writeCurrent(id, false, force));
  }

  /** Marks the document to be saved password protected. The passwords stay in memory only. */
  async protect(id: string, settings: { userPassword: string; ownerPassword: string; permissions: Permissions; strength: 'aes256' | 'aes128' }, page: () => number): Promise<boolean> {
    const doc = this.editable(id);
    if (!doc) return false;
    this.store.patch(id, { passwords: { user: settings.userPassword, owner: settings.ownerPassword } });
    const ok = await this.edit(id, { kind: 'set-protection', permissions: settings.permissions, strength: settings.strength }, page);
    if (!ok) this.store.patch(id, { passwords: doc.passwords ?? null });
    return ok;
  }

  async unprotect(id: string, page: () => number): Promise<boolean> {
    const ok = await this.edit(id, { kind: 'clear-protection' }, page);
    if (ok) this.store.patch(id, { passwords: null });
    return ok;
  }

  saveAs(id: string): Promise<boolean> {
    return this.enqueue(id, () => this.writeCurrent(id, true));
  }

  private async writeCurrent(id: string, asNew: boolean, force = false): Promise<boolean> {
    const api = this.deps.api();
    const doc = this.store.get(id);
    if (!doc?.edit) return false;
    if (!api || !doc.fileId) {
      this.store.setNotice('Saving is only available in the Paperwright desktop app.');
      return false;
    }
    if (!asNew && doc.editState?.dirty === false) return true;
    const { revision, bytes: plain } = doc.edit.beginSave();
    this.store.patch(id, { saving: true });
    try {
      const bytes = doc.passwords ? await protectBytes(plain, doc.passwords.user, doc.passwords.owner) : plain;
      const options = { backup: this.deps.keepBackup?.() === true, force };
      const result = asNew ? await api.saveFileAs(doc.fileId, bytes, options) : await api.saveFile(doc.fileId, bytes, options);
      if (!result.ok) {
        if (result.code === 'save-conflict') this.store.patch(id, { conflict: true });
        else if (!result.canceled) this.store.setNotice(result.message);
        return false;
      }
      this.store.patch(id, { conflict: false });
      doc.edit.completeSave(revision);
      if (result.name !== doc.name) this.store.patch(id, { name: result.name });
      this.store.setNotice(result.notes.length > 0 ? result.notes.join('\n') : null);
      return true;
    } catch (error) {
      this.store.setNotice(messageOf(error));
      return false;
    } finally {
      this.store.patch(id, { saving: false });
    }
  }

  /** Tells the main process the document's file handle is no longer needed. */
  async release(id: string): Promise<void> {
    const doc = this.store.get(id);
    const api = this.deps.api();
    if (doc?.fileId && api) await api.closeFile(doc.fileId).catch(() => undefined);
  }

  // -- new documents from existing ones ---------------------------------------

  /** Writes `bytes` to a file the user names and opens it in a new tab. */
  private async exportAndOpen(bytes: Uint8Array, suggestedName: string): Promise<boolean> {
    const api = this.deps.api();
    if (!api) {
      this.store.setNotice('Creating new files is only available in the Paperwright desktop app.');
      return false;
    }
    const result = await api.exportPdf(bytes, suggestedName);
    if (!result.ok) {
      if (!result.canceled) this.store.setNotice(result.message);
      return false;
    }
    const failure = await openFileBytes(this.deps.engine, this.store, { name: result.name, data: bytes, fileId: result.fileId });
    if (failure) this.store.setNotice(`${failure.name}: ${failure.message}`);
    else if (result.notes.length > 0) this.store.setNotice(result.notes.join('\n'));
    return failure === null;
  }

  async extract(id: string, pages: number[]): Promise<boolean> {
    const doc = this.editable(id);
    if (!doc?.edit) return false;
    try {
      const result = await defaultEditRunner().apply(doc.edit.bytes, { kind: 'extract', pages });
      this.store.setNotice(warningsText(result.warnings));
      return await this.exportAndOpen(result.bytes, `${baseName(doc.name)} (extract)`);
    } catch (error) {
      this.store.setNotice(messageOf(error));
      return false;
    }
  }

  async merge(inputs: MergeInput[]): Promise<boolean> {
    if (inputs.length < 2) {
      this.store.setNotice('Choose at least two PDFs to merge.');
      return false;
    }
    try {
      const result = await defaultEditRunner().merge(inputs.map((i) => ({ name: i.name, bytes: i.bytes })));
      this.store.setNotice(warningsText(result.warnings));
      return await this.exportAndOpen(result.bytes, 'Merged');
    } catch (error) {
      this.store.setNotice(messageOf(error));
      return false;
    }
  }

  async split(id: string, groups: number[][]): Promise<boolean> {
    const doc = this.editable(id);
    const api = this.deps.api();
    if (!doc?.edit) return false;
    if (!api) {
      this.store.setNotice('Creating new files is only available in the Paperwright desktop app.');
      return false;
    }
    try {
      const parts = await defaultEditRunner().split(doc.edit.bytes, groups);
      const result = await api.exportPdfParts(
        parts.map((p) => p.bytes),
        baseName(doc.name),
      );
      if (!result.ok) {
        if (!result.canceled) this.store.setNotice(result.message);
        return false;
      }
      this.store.setNotice(`Saved ${result.names.length} files: ${result.names.join(', ')}`);
      return true;
    } catch (error) {
      this.store.setNotice(messageOf(error));
      return false;
    }
  }

  /** Lets the user pick a PDF and inserts all of its pages after page index `at - 1`. */
  async insertFromFile(id: string, at: number, currentPage: () => number): Promise<boolean> {
    const api = this.deps.api();
    if (!api) {
      this.store.setNotice('Choosing a file is only available in the Paperwright desktop app.');
      return false;
    }
    const picked = await api.pickPdfFile();
    if (picked.canceled || !picked.file) return false;
    if (!picked.file.ok) {
      this.store.setNotice(`${picked.file.name}: ${picked.file.message}`);
      return false;
    }
    return this.edit(id, { kind: 'insert-pages', at, source: picked.file.data }, currentPage);
  }

  /** Picks one PDF for the merge dialog. */
  async pickForMerge(): Promise<MergeInput | null> {
    const api = this.deps.api();
    if (!api) return null;
    const picked = await api.pickPdfFile();
    if (picked.canceled || !picked.file) return null;
    if (!picked.file.ok) {
      this.store.setNotice(`${picked.file.name}: ${picked.file.message}`);
      return null;
    }
    return { name: picked.file.name, bytes: picked.file.data };
  }
}
