/**
 * DocumentView: one open document's page viewer and thumbnail strip, wired
 * together (selection, rotation) and owned as a unit so it can be created,
 * hidden when its tab is inactive, and fully released on close.
 */

import type { PdfDocumentSession } from '../../engine/pdf/engine';
import { RenderScheduler } from '../../engine/render/scheduler';
import { DocumentViewer, type ViewerState, type ViewUpdate } from './document-viewer';
import { ThumbnailStrip } from './thumbnails';

export interface DocumentViewOptions {
  session: PdfDocumentSession;
  pageHost: HTMLElement;
  thumbHost: HTMLElement;
  scheduler: RenderScheduler;
  devicePixelRatio?: () => number;
  onChange?: (state: ViewerState) => void;
  onSelectionChange?: (pages: number[]) => void;
  onMove?: (pages: number[], before: number) => void;
  documentId?: string;
  onDropFrom?: (documentId: string, pages: number[], before: number) => void;
}

export class DocumentView {
  readonly viewer: DocumentViewer;
  readonly thumbnails: ThumbnailStrip;
  private destroyed = false;
  private readonly onChange?: (state: ViewerState) => void;
  private readonly hosts: HTMLElement[];

  constructor(options: DocumentViewOptions) {
    this.onChange = options.onChange;
    this.hosts = [options.pageHost, options.thumbHost];
    this.viewer = new DocumentViewer({
      container: options.pageHost,
      session: options.session,
      scheduler: options.scheduler,
      devicePixelRatio: options.devicePixelRatio,
      onChange: (state) => this.handleChange(state),
    });
    this.thumbnails = new ThumbnailStrip({
      container: options.thumbHost,
      session: options.session,
      scheduler: options.scheduler,
      devicePixelRatio: options.devicePixelRatio,
      onSelect: (page) => this.viewer.goToPage(page),
      onSelectionChange: options.onSelectionChange,
      onMove: options.onMove,
      documentId: options.documentId,
      onDropFrom: options.onDropFrom,
    });
  }

  async init(): Promise<void> {
    await Promise.all([this.viewer.init(), this.thumbnails.init()]);
    if (this.destroyed) return;
    this.handleChange(this.viewer.state);
  }

  /**
   * Shows an edited version of the document in place. Pages that did not change keep their drawings, elements,
   * selection and focus; pages that did change are drawn off-screen first. The viewer and the thumbnails switch to the
   * new document in one synchronous step, so no frame shows a blank page. Resolves false if the view was destroyed
   * meanwhile (the caller then owns the new session).
   */
  async update(update: ViewUpdate): Promise<boolean> {
    if (this.destroyed) return false;
    const geometries = await update.session.getAllPageGeometries();
    if (this.destroyed) return false;
    const settled = await Promise.allSettled([
      this.viewer.prepareUpdate(update, geometries),
      this.thumbnails.prepareUpdate(update, geometries),
    ]);
    const prepared = settled.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
    const failure = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failure || this.destroyed) {
      for (const p of prepared) p.cancel();
      if (failure) throw failure.reason;
      return false;
    }
    const doc = this.hosts[0]?.ownerDocument;
    const focused = doc?.activeElement instanceof HTMLElement && this.hosts.some((h) => h.contains(doc.activeElement)) ? doc.activeElement : null;
    // Thumbnails first: the viewer's change notification updates the thumbnail highlight.
    prepared[1]?.commit();
    prepared[0]?.commit();
    if (focused && focused.isConnected && doc?.activeElement !== focused) focused.focus({ preventScroll: true });
    return true;
  }

  get state(): ViewerState {
    return this.viewer.state;
  }

  async whenIdle(timeoutMs?: number): Promise<void> {
    await Promise.all([this.viewer.whenIdle(timeoutMs), this.thumbnails.whenIdle(timeoutMs)]);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.viewer.destroy();
    this.thumbnails.destroy();
  }

  private handleChange(state: ViewerState): void {
    if (this.destroyed) return;
    this.thumbnails.setRotation(state.rotation);
    this.thumbnails.setSelected(state.currentPage);
    this.onChange?.(state);
  }
}
