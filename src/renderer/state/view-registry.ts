/**
 * ViewRegistry: keeps one DocumentView per open document alive (so scroll
 * position and zoom survive tab switches) and destroys views whose documents
 * have been closed.
 */

import { RenderScheduler } from '../../engine/render/scheduler';
import type { ViewerState } from '../viewer/document-viewer';
import { DocumentView } from '../viewer/document-view';
import type { OpenDocument, StoreSnapshot } from './document-store';

export interface ViewSlot {
  version: number;
  view: DocumentView;
  pageHost: HTMLElement;
  thumbHost: HTMLElement;
}

type Listener = () => void;

export class ViewRegistry {
  readonly scheduler = new RenderScheduler(2);
  private readonly views = new Map<string, ViewSlot>();
  private readonly states = new Map<string, ViewerState>();
  private readonly selections = new Map<string, number[]>();
  /** Set by the owner: called when pages are dropped on the thumbnail strip. */
  onMovePages: ((id: string, pages: number[], before: number) => void) | null = null;
  private readonly listeners = new Set<Listener>();
  private pageParent: HTMLElement;
  private thumbParent: HTMLElement;

  constructor(pageParent: HTMLElement, thumbParent: HTMLElement) {
    this.pageParent = pageParent;
    this.thumbParent = thumbParent;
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
    const liveIds = new Set(snapshot.documents.map((d) => d.id));
    const versions = new Map(snapshot.documents.map((d) => [d.id, d.viewVersion ?? 0]));
    const carried = new Map<string, ViewerState>();
    for (const [id, slot] of [...this.views]) {
      const stale = liveIds.has(id) && slot.version !== versions.get(id);
      if (stale) {
        const previous = this.states.get(id);
        if (previous) carried.set(id, previous);
      }
      if (!liveIds.has(id) || stale) {
        slot.view.destroy();
        slot.pageHost.remove();
        slot.thumbHost.remove();
        this.views.delete(id);
        this.states.delete(id);
        this.selections.delete(id);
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
    });
    this.views.set(doc.id, { version: doc.viewVersion ?? 0, view, pageHost, thumbHost });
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
    for (const slot of this.views.values()) {
      slot.view.destroy();
      slot.pageHost.remove();
      slot.thumbHost.remove();
    }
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
