/**
 * ViewRegistry: keeps one DocumentView per open document alive (so scroll
 * position and zoom survive tab switches) and destroys views whose documents
 * have been closed.
 */

import { RenderScheduler } from '../../engine/render/scheduler';
import type { ViewerState } from '../viewer/document-viewer';
import { DocumentView } from '../viewer/document-view';
import type { PdfDocumentSession } from '../../engine/pdf/engine';
import type { OpenDocument, StoreSnapshot, ViewChange } from './document-store';

export interface ViewSlot {
  version: number;
  view: DocumentView;
  pageHost: HTMLElement;
  thumbHost: HTMLElement;
  /** The session the view is showing right now. */
  session: PdfDocumentSession;
  /** Edited versions waiting to be shown, oldest first. */
  queue: ViewChange[];
  /** Every session this slot is responsible for destroying (shown, queued or being shown). */
  owned: Set<PdfDocumentSession>;
  running: boolean;
  dead: boolean;
}

/** Composes two page maps: `later` maps newest -> middle, `earlier` maps middle -> oldest. */
export function composeChanges(
  earlier: { pageMap: number[] | null; changedPages: number[] },
  later: { pageMap: number[] | null; changedPages: number[] },
): { pageMap: number[] | null; changedPages: number[] } {
  if (!earlier.pageMap || !later.pageMap) return { pageMap: null, changedPages: [] };
  const changedEarlier = new Set(earlier.changedPages);
  const changedLater = new Set(later.changedPages);
  const pageMap = later.pageMap.map((mid) => (mid >= 0 ? (earlier.pageMap as number[])[mid] ?? -1 : -1));
  const changedPages = later.pageMap.flatMap((mid, i) => (pageMap[i] !== -1 && (changedLater.has(i) || (mid >= 0 && changedEarlier.has(mid))) ? [i] : []));
  return { pageMap, changedPages };
}

type Listener = () => void;

export class ViewRegistry {
  readonly scheduler = new RenderScheduler(2);
  private readonly views = new Map<string, ViewSlot>();
  private readonly states = new Map<string, ViewerState>();
  private readonly selections = new Map<string, number[]>();
  /** Set by the owner: called when pages are dropped on the thumbnail strip. */
  onMovePages: ((id: string, pages: number[], before: number) => void) | null = null;
  /** Pages (1-based) of document `fromId` were dropped into document `id`, before page index `before`. */
  onCopyPages: ((fromId: string, pages: number[], id: string, before: number) => void) | null = null;
  private readonly listeners = new Set<Listener>();
  private pageParent: HTMLElement;
  private thumbParent: HTMLElement;
  private lastSnapshot: StoreSnapshot | null = null;

  constructor(pageParent: HTMLElement, thumbParent: HTMLElement) {
    this.pageParent = pageParent;
    this.thumbParent = thumbParent;
  }

  /**
   * Called by the store when a document's session was replaced by an edited one. Returns true when this registry
   * will show it (in place) and destroy the session it replaces.
   */
  handleViewChange = (change: ViewChange): boolean => {
    const slot = this.views.get(change.id);
    if (!slot || slot.dead) return false;
    slot.version = change.version;
    slot.owned.add(change.session);
    slot.queue.push(change);
    if (!slot.running) void this.drain(change.id, slot);
    return true;
  };

  private async drain(id: string, slot: ViewSlot): Promise<void> {
    slot.running = true;
    try {
      while (slot.queue.length > 0 && !slot.dead) {
        // Everything that queued up while the previous update was being drawn is shown in one step.
        const batch = slot.queue.splice(0, slot.queue.length);
        let merged: { pageMap: number[] | null; changedPages: number[] } = { pageMap: batch[0]?.pageMap ?? null, changedPages: batch[0]?.changedPages ?? [] };
        for (const change of batch.slice(1)) merged = composeChanges(merged, change);
        const last = batch[batch.length - 1] as ViewChange;
        const skipped = batch.slice(0, -1).map((c) => c.session);
        for (const session of skipped) {
          slot.owned.delete(session);
          void session.destroy();
        }
        const pageMap = merged.pageMap ?? Array.from({ length: last.session.numPages }, () => -1);
        const hint = [...batch].reverse().find((c) => c.page !== undefined)?.page;
        let shown = false;
        try {
          shown = await slot.view.update({ session: last.session, pageMap, changedPages: merged.changedPages, ...(last.page !== undefined ? { page: last.page } : hint !== undefined && batch.length === 1 ? { page: hint } : {}) });
        } catch {
          if (!slot.dead) {
            this.rebuild(id, slot, last.session);
            return;
          }
        }
        if (!shown || slot.dead) break;
        const previous = slot.session;
        slot.session = last.session;
        slot.owned.delete(previous);
        void previous.destroy();
      }
    } finally {
      slot.running = false;
    }
  }

  /** Last resort when an in-place update fails: build a fresh view of the newest session (the old behaviour). */
  private rebuild(id: string, slot: ViewSlot, session: PdfDocumentSession): void {
    const previous = this.states.get(id);
    const doc = this.lastSnapshot?.documents.find((d) => d.id === id);
    this.teardown(id, slot, session);
    if (doc) this.create({ ...doc, session }, previous);
    this.notify();
  }

  /** Destroys a slot's view and every session it was responsible for, except `keep`. */
  private teardown(id: string, slot: ViewSlot, keep?: PdfDocumentSession): void {
    slot.dead = true;
    slot.view.destroy();
    slot.pageHost.remove();
    slot.thumbHost.remove();
    this.views.delete(id);
    this.states.delete(id);
    this.selections.delete(id);
    for (const session of slot.owned) if (session !== keep) void session.destroy();
    slot.owned.clear();
  }

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  stateFor(id: string | null): ViewerState | null {
    return id ? (this.states.get(id) ?? null) : null;
  }

  selectionFor(id: string | null): number[] {
    return id ? (this.selections.get(id) ?? []) : [];
  }

  viewFor(id: string | null): DocumentView | null {
    return id ? (this.views.get(id)?.view ?? null) : null;
  }

  /** Creates views for new documents, destroys closed ones, shows only the active one. */
  sync(snapshot: StoreSnapshot): void {
    this.lastSnapshot = snapshot;
    const liveIds = new Set(snapshot.documents.map((d) => d.id));
    const versions = new Map(snapshot.documents.map((d) => [d.id, d.viewVersion ?? 0]));
    const carried = new Map<string, ViewerState>();
    for (const [id, slot] of [...this.views]) {
      const stale = liveIds.has(id) && slot.version !== versions.get(id);
      if (stale) {
        const previous = this.states.get(id);
        if (previous) carried.set(id, previous);
      }
      // Edited documents are normally updated in place (handleViewChange); a version this slot never heard of
      // (no listener at the time) is the only reason left to rebuild a view.
      if (!liveIds.has(id)) this.teardown(id, slot);
      else if (stale) {
        const doc = snapshot.documents.find((d) => d.id === id);
        this.teardown(id, slot, doc?.session);
      }
    }
    for (const doc of snapshot.documents) {
      if (!this.views.has(doc.id)) this.create(doc, carried.get(doc.id));
    }
    for (const [id, slot] of this.views) {
      const active = id === snapshot.activeId;
      slot.pageHost.hidden = !active;
      slot.thumbHost.hidden = !active;
    }
    this.notify();
  }

  private create(doc: OpenDocument, previous?: ViewerState): void {
    const ownerDoc = this.pageParent.ownerDocument;
    const pageHost = ownerDoc.createElement('div');
    pageHost.className = 'pw-page-host';
    pageHost.dataset.documentId = doc.id;
    const thumbHost = ownerDoc.createElement('div');
    thumbHost.className = 'pw-thumb-host';
    thumbHost.dataset.documentId = doc.id;
    this.pageParent.append(pageHost);
    this.thumbParent.append(thumbHost);

    const view = new DocumentView({
      session: doc.session,
      pageHost,
      thumbHost,
      scheduler: this.scheduler,
      onChange: (state) => {
        this.states.set(doc.id, state);
        this.notify();
      },
      onSelectionChange: (pages) => {
        this.selections.set(doc.id, pages);
        this.notify();
      },
      onMove: (pages, before) => this.onMovePages?.(doc.id, pages, before),
      documentId: doc.id,
      onDropFrom: (fromId, pages, before) => this.onCopyPages?.(fromId, pages, doc.id, before),
    });
    this.views.set(doc.id, { version: doc.viewVersion ?? 0, view, pageHost, thumbHost, session: doc.session, queue: [], owned: new Set([doc.session]), running: false, dead: false });
    void view
      .init()
      .then(() => {
        if (previous) {
          view.viewer.restore({ zoomMode: previous.zoomMode, scale: previous.scale, rotation: previous.rotation, page: doc.restorePage ?? previous.currentPage });
        }
      })
      .catch(() => {
        // init() records the failure in the viewer state; nothing more to do here.
      });
  }

  destroyAll(): void {
    for (const [id, slot] of [...this.views]) this.teardown(id, slot);
    this.views.clear();
    this.states.clear();
    this.selections.clear();
    this.scheduler.cancelAll();
    this.notify();
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }
}
