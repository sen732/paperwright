/**
 * DocumentStore: the list of open documents (tabs) and which one is active.
 * Pure TypeScript with a subscribe API (usable from React via
 * useSyncExternalStore). It owns document sessions and destroys them on close.
 */

import type { PdfDocumentSession, PdfDocumentInfo } from '../../engine/pdf/engine';

export interface OpenDocument {
  id: string;
  name: string;
  sizeBytes: number;
  session: PdfDocumentSession;
  info: PdfDocumentInfo | null;
}

export interface StoreSnapshot {
  documents: readonly OpenDocument[];
  activeId: string | null;
  /** Most recent user-facing error, cleared on the next successful open or dismissal. */
  notice: string | null;
}

type Listener = () => void;

export class DocumentStore {
  private snapshot: StoreSnapshot = { documents: [], activeId: null, notice: null };
  private readonly listeners = new Set<Listener>();

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): StoreSnapshot => this.snapshot;

  get active(): OpenDocument | null {
    return this.snapshot.documents.find((d) => d.id === this.snapshot.activeId) ?? null;
  }

  add(doc: OpenDocument): void {
    this.set({ documents: [...this.snapshot.documents, doc], activeId: doc.id, notice: null });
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
    await closing?.session.destroy();
  }

  /** Closes every document (used on window unload and in tests). */
  async closeAll(): Promise<void> {
    const all = this.snapshot.documents;
    this.set({ documents: [], activeId: null, notice: null });
    await Promise.all(all.map((d) => d.session.destroy()));
  }

  private set(next: StoreSnapshot): void {
    this.snapshot = next;
    for (const listener of [...this.listeners]) listener();
  }
}
