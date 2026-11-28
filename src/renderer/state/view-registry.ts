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
  view: DocumentView;
  pageHost: HTMLElement;
  thumbHost: HTMLElement;
}

type Listener = () => void;

export class ViewRegistry {
  readonly scheduler = new RenderScheduler(2);
  private readonly views = new Map<string, ViewSlot>();
  private readonly states = new Map<string, ViewerState>();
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

  viewFor(id: string | null): DocumentView | null {
    return id ? (this.views.get(id)?.view ?? null) : null;
  }

  /** Creates views for new documents, destroys closed ones, shows only the active one. */
  sync(snapshot: StoreSnapshot): void {
    const liveIds = new Set(snapshot.documents.map((d) => d.id));
    for (const [id, slot] of [...this.views]) {
      if (!liveIds.has(id)) {
        slot.view.destroy();
        slot.pageHost.remove();
        slot.thumbHost.remove();
        this.views.delete(id);
        this.states.delete(id);
      }
    }
    for (const doc of snapshot.documents) {
      if (!this.views.has(doc.id)) this.create(doc);
    }
    for (const [id, slot] of this.views) {
      const active = id === snapshot.activeId;
      slot.pageHost.hidden = !active;
      slot.thumbHost.hidden = !active;
    }
    this.notify();
  }

  private create(doc: OpenDocument): void {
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
    });
    this.views.set(doc.id, { view, pageHost, thumbHost });
    void view.init().catch(() => {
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
    this.scheduler.cancelAll();
    this.notify();
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }
}
