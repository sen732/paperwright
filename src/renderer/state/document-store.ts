/**
 * DocumentStore: the list of open documents (tabs) and which one is active.
 * Pure TypeScript with a subscribe API (usable from React via
 * useSyncExternalStore). It owns document sessions and destroys them on close.
 */

import type { EditSession, SessionSnapshot } from '../../engine/edit';
import type { PdfDocumentSession, PdfDocumentInfo } from '../../engine/pdf/engine';
import { wipeProtection, type ProtectionState } from '../../engine/security/document';
import type { Access } from '../../engine/security/permissions';
import type { SignatureReport } from '../../engine/signature/inspect';

export interface OpenDocument {
  id: string;
  name: string;
  sizeBytes: number;
  session: PdfDocumentSession;
  info: PdfDocumentInfo | null;
  /** Main-process handle for the file on disk; null for a document that has never been bound to a path. */
  fileId?: string | null;
  /** Recovered work whose original is gone or was changed by something else: it may only be saved with Save As. */
  saveAsOnly?: boolean;
  /** Editing state (undo history, dirty flag). Absent in viewer-only contexts. */
  edit?: EditSession | null;
  /** Last published edit snapshot, so React sees changes. */
  editState?: SessionSnapshot | null;
  /** Bumped every time `session` is replaced, so views know to rebuild. */
  viewVersion?: number;
  /** Page to show when the view is rebuilt after an edit (1-based). */
  restorePage?: number;
  /** True after a save was refused because another program changed the file on disk. */
  conflict?: boolean;
  /** True while a save or export is in progress. */
  saving?: boolean;
  /** The keys and passwords needed to write this document protected (memory only, never written anywhere, wiped on close). */
  protection?: ProtectionState | null;
  /** What the person who opened the document may do with it (absent: everything). */
  access?: Access | null;
  /** True when saving writes this document password protected (kept in step with undo and redo). */
  savesProtected?: boolean;
  /** The digital signatures found in the file as it was opened or last saved, checked offline (undefined while being checked). */
  signatures?: SignatureReport[];
  /** The reader agreed to edit a signed document, knowing that it invalidates the signatures. */
  /** The cipher of the file as it was opened, e.g. "AES-256" (absent: it was not protected). */
  encryptionMethod?: string;
}

export interface StoreSnapshot {
  documents: readonly OpenDocument[];
  activeId: string | null;
  /** Most recent user-facing error, cleared on the next successful open or dismissal. */
  notice: string | null;
}

type Listener = () => void;

/** A replaced viewer session, with how its pages relate to the session being replaced. */
export interface ViewChange {
  id: string;
  /** Value of `viewVersion` after this change. */
  version: number;
  session: PdfDocumentSession;
  /** New page -> index on screen before, -1 for a page to draw. Null: unknown (everything is drawn, still without a blank frame). */
  pageMap: number[] | null;
  changedPages: number[];
  /** 1-based page to scroll to; omitted keeps the reader's place. */
  page?: number;
}

/** Returns true when the listener takes over showing the change (and destroying the session it replaces). */
export type ViewChangeListener = (change: ViewChange) => boolean;

export class DocumentStore {
  private snapshot: StoreSnapshot = { documents: [], activeId: null, notice: null };
  private readonly listeners = new Set<Listener>();
  private readonly editUnsubscribers = new Map<string, () => void>();
  private readonly viewListeners = new Set<ViewChangeListener>();

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): StoreSnapshot => this.snapshot;

  get active(): OpenDocument | null {
    return this.snapshot.documents.find((d) => d.id === this.snapshot.activeId) ?? null;
  }

  add(doc: OpenDocument): void {
    const edit = doc.edit ?? null;
    const full: OpenDocument = edit ? { ...doc, editState: edit.getSnapshot(), viewVersion: doc.viewVersion ?? 0 } : doc;
    if (edit) this.editUnsubscribers.set(doc.id, edit.subscribe(() => this.patch(doc.id, { editState: edit.getSnapshot() })));
    this.set({ documents: [...this.snapshot.documents, full], activeId: doc.id, notice: null });
  }

  get(id: string): OpenDocument | null {
    return this.snapshot.documents.find((d) => d.id === id) ?? null;
  }

  activate(id: string): void {
    if (this.snapshot.documents.some((d) => d.id === id) && id !== this.snapshot.activeId) {
      this.set({ ...this.snapshot, activeId: id });
    }
  }

  setInfo(id: string, info: PdfDocumentInfo): void {
    this.set({
      ...this.snapshot,
      documents: this.snapshot.documents.map((d) => (d.id === id ? { ...d, info } : d)),
    });
  }

  patch(id: string, changes: Partial<OpenDocument>): void {
    this.set({
      ...this.snapshot,
      documents: this.snapshot.documents.map((d) => (d.id === id ? { ...d, ...changes } : d)),
    });
  }

  /** A view registers to update in place instead of being rebuilt when a document's session is replaced. */
  onViewChange = (listener: ViewChangeListener): (() => void) => {
    this.viewListeners.add(listener);
    return () => this.viewListeners.delete(listener);
  };

  /**
   * Swaps the viewer session after the bytes changed. Returns the old session for the caller to destroy, or null when
   * a view took over (it destroys the old session once it no longer shows it) or the document is gone.
   */
  replaceSession(
    id: string,
    session: PdfDocumentSession,
    info: PdfDocumentInfo | null,
    sizeBytes: number,
    change: { pageMap: number[] | null; changedPages: number[]; page?: number } = { pageMap: null, changedPages: [] },
  ): PdfDocumentSession | null {
    const old = this.snapshot.documents.find((d) => d.id === id);
    if (!old) return null;
    const version = (old.viewVersion ?? 0) + 1;
    this.patch(id, { session, info, sizeBytes, viewVersion: version });
    const event: ViewChange = { id, version, session, pageMap: change.pageMap, changedPages: change.changedPages, ...(change.page !== undefined ? { page: change.page } : {}) };
    let handled = false;
    for (const listener of [...this.viewListeners]) if (listener(event)) handled = true;
    return handled ? null : old.session;
  }

  get dirtyDocuments(): OpenDocument[] {
    return this.snapshot.documents.filter((d) => d.editState?.dirty === true);
  }

  setNotice(notice: string | null): void {
    if (notice !== this.snapshot.notice) this.set({ ...this.snapshot, notice });
  }

  /** Closes a tab, releasing its document. The neighbouring tab becomes active. */
  async close(id: string): Promise<void> {
    const index = this.snapshot.documents.findIndex((d) => d.id === id);
    if (index === -1) return;
    const closing = this.snapshot.documents[index];
    const documents = this.snapshot.documents.filter((d) => d.id !== id);
    let activeId = this.snapshot.activeId;
    if (activeId === id) {
      activeId = (documents[index] ?? documents[index - 1])?.id ?? null;
    }
    this.set({ ...this.snapshot, documents, activeId });
    this.editUnsubscribers.get(id)?.();
    this.editUnsubscribers.delete(id);
    wipeProtection(closing?.protection);
    closing?.edit?.dispose(); // anything still running for this document is stopped and can never finish into it
    await closing?.session.destroy();
  }

  /** Closes every document (used on window unload and in tests). */
  async closeAll(): Promise<void> {
    const all = this.snapshot.documents;
    this.set({ documents: [], activeId: null, notice: null });
    for (const unsubscribe of this.editUnsubscribers.values()) unsubscribe();
    this.editUnsubscribers.clear();
    for (const d of all) {
      wipeProtection(d.protection);
      d.edit?.dispose();
    }
    await Promise.all(all.map((d) => d.session.destroy()));
  }

  private set(next: StoreSnapshot): void {
    this.snapshot = next;
    for (const listener of [...this.listeners]) listener();
  }
}
