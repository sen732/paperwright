/**
 * DocumentViewer: a continuous-scroll PDF viewer for one document. Framework
 * free (plain DOM) so it is fully type-checked and testable in a real browser.
 *
 * Responsibilities: page layout, zoom modes (custom / fit width / fit page),
 * view rotation, current-page tracking, lazy rendering of visible pages with
 * cancellation, and releasing everything on destroy().
 */

import type { PdfDocumentSession, PageGeometry } from '../../engine/pdf/engine';
import { RenderScheduler } from '../../engine/render/scheduler';
import { isCancellation } from '../../shared/errors';
import { rotatedSize, rotateView, type Rotation, type Size } from '../../shared/geometry';
import {
  computeLayout,
  pageIndexAtOffset,
  scrollOffsetForPage,
  visiblePageRange,
  type PageLayout,
} from '../../shared/layout';
import { clampZoom, resolveScale, zoomIn, zoomOut, type ZoomMode } from '../../shared/zoom';
import { TextSelectionGuard } from './text-selection';
import { PageView, paramsKey, type PageRenderParams, type PreparedPage } from './page-view';

export interface ViewerState {
  numPages: number;
  currentPage: number;
  zoomMode: ZoomMode;
  /** Effective scale actually applied. */
  scale: number;
  rotation: Rotation;
  /** Pages currently holding a rendered canvas. */
  renderedPages: number[];
  error: string | null;
}

/** The edited document and how its pages relate to the ones on screen. */
export interface ViewUpdate {
  session: PdfDocumentSession;
  /** For each page of the new document, its index in the document on screen, or -1 for a page that must be drawn. */
  pageMap: number[];
  /** New-document indices that keep their place in `pageMap` but changed appearance (rotation). */
  changedPages: number[];
  /** 1-based page to scroll to afterwards. Omitted: keep the reader's place. */
  page?: number;
}

/** An update whose new drawings are finished off-screen: `commit()` puts everything on screen in one synchronous step. */
export interface PreparedViewUpdate {
  commit(): void;
  cancel(): void;
}

/** Makes `parent`'s children equal `wanted` (in order) while moving as few nodes as possible. */
export function syncChildren(parent: HTMLElement, wanted: readonly Node[]): void {
  let cursor: ChildNode | null = parent.firstChild;
  for (const node of wanted) {
    if (node === cursor) cursor = cursor.nextSibling;
    else parent.insertBefore(node, cursor);
  }
  while (cursor) {
    const next: ChildNode | null = cursor.nextSibling;
    parent.removeChild(cursor);
    cursor = next;
  }
}

export interface DocumentViewerOptions {
  container: HTMLElement;
  session: PdfDocumentSession;
  scheduler?: RenderScheduler;
  devicePixelRatio?: () => number;
  pageGap?: number;
  padding?: number;
  /** Extra pixels above/below the viewport in which pages are pre-rendered. */
  renderMargin?: number;
  onChange?: (state: ViewerState) => void;
}

const PAGE_GAP = 12;
const PADDING = 16;
const RENDER_MARGIN = 600;

export class DocumentViewer {
  private readonly container: HTMLElement;
  private session: PdfDocumentSession;
  private readonly scheduler: RenderScheduler;
  private readonly ownsScheduler: boolean;
  private readonly dpr: () => number;
  private readonly gap: number;
  private readonly padding: number;
  private readonly margin: number;
  private readonly onChange?: (state: ViewerState) => void;

  private readonly scroller: HTMLDivElement;
  private readonly selectionGuard: TextSelectionGuard;
  /** Last scroll position the reader had while the viewer was on screen. */
  private lastScrollTop = 0;
  /** Set while hidden (or when a position was set while hidden); the position is put back when shown again. */
  private restoreScroll = false;
  private readonly content: HTMLDivElement;
  private pages: PageView[] = [];
  private geometries: PageGeometry[] = [];
  private layout: PageLayout = {
    offsets: [],
    heights: [],
    widths: [],
    totalHeight: 0,
    maxWidth: 0,
  };

  private zoomMode: ZoomMode = 'fit-width';
  private customZoom = 1;
  private scale = 1;
  private rotation: Rotation = 0;
  private currentPage = 1;
  /** Page asked for before the pages were known (a search result opens its file and goes to a page at once). */
  private pageBeforeInit: number | null = null;
  private error: string | null = null;
  private destroyed = false;
  private resizeObserver: ResizeObserver | null = null;
  private readonly onScroll = (): void => this.handleScroll();

  constructor(options: DocumentViewerOptions) {
    this.container = options.container;
    this.session = options.session;
    this.ownsScheduler = options.scheduler === undefined;
    this.scheduler = options.scheduler ?? new RenderScheduler(2);
    this.dpr = options.devicePixelRatio ?? (() => window.devicePixelRatio || 1);
    this.gap = options.pageGap ?? PAGE_GAP;
    this.padding = options.padding ?? PADDING;
    this.margin = options.renderMargin ?? RENDER_MARGIN;
    this.onChange = options.onChange;

    const doc = this.container.ownerDocument;
    this.scroller = doc.createElement('div');
    this.scroller.className = 'pw-scroller';
    this.scroller.tabIndex = 0;
    this.scroller.setAttribute('role', 'document');
    this.scroller.setAttribute('aria-label', 'PDF pages');
    this.content = doc.createElement('div');
    this.content.className = 'pw-scroll-content';
    this.scroller.append(this.content);
    this.container.append(this.scroller);
    this.selectionGuard = new TextSelectionGuard(this.scroller);
  }

  /** Loads page geometry, builds placeholders and renders the first visible pages. */
  async init(): Promise<void> {
    try {
      this.geometries = await this.session.getAllPageGeometries();
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
      this.emit();
      throw error;
    }
    if (this.destroyed) return;

    const doc = this.container.ownerDocument;
    this.pages = this.geometries.map((g) => new PageView(g.pageNumber, doc));
    this.content.replaceChildren(...this.pages.map((p) => p.element));

    this.scroller.addEventListener('scroll', this.onScroll, { passive: true });
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.onResize());
      this.resizeObserver.observe(this.scroller);
    }
    this.relayout();
    if (this.pageBeforeInit !== null) this.goToPage(this.pageBeforeInit);
    this.pageBeforeInit = null;
  }

  // -- public API -------------------------------------------------------------

  get state(): ViewerState {
    return {
      numPages: this.session.numPages,
      currentPage: this.currentPage,
      zoomMode: this.zoomMode,
      scale: this.scale,
      rotation: this.rotation,
      renderedPages: this.pages.filter((p) => p.isRendered).map((p) => p.pageNumber),
      error: this.error,
    };
  }

  get scrollElement(): HTMLElement {
    return this.scroller;
  }

  setZoom(zoom: number): void {
    this.customZoom = clampZoom(zoom);
    this.zoomMode = 'custom';
    this.relayout();
  }

  /** Re-applies a previous view (after the document was reloaded from edited bytes). */
  restore(previous: { zoomMode: ZoomMode; scale: number; rotation: Rotation; page: number }): void {
    this.rotation = previous.rotation;
    this.zoomMode = previous.zoomMode;
    if (previous.zoomMode === 'custom') this.customZoom = clampZoom(previous.scale);
    this.currentPage = Math.min(Math.max(1, previous.page), Math.max(1, this.pages.length));
    this.relayout();
    this.goToPage(this.currentPage);
  }


  /**
   * Phase one of an in-place update after the document was edited: draws what must be (re)drawn off-screen and
   * resolves when it is ready. Nothing on screen has changed yet. Unchanged pages keep their drawings.
   */
  async prepareUpdate(update: ViewUpdate, geometries: PageGeometry[]): Promise<PreparedViewUpdate> {
    const noop: PreparedViewUpdate = { commit: () => undefined, cancel: () => undefined };
    if (this.destroyed) return noop;

    const count = geometries.length;
    const changed = new Set(update.changedPages);
    const claimed = new Set<number>();
    const reuse: Array<PageView | null> = update.pageMap.map((old) => {
      if (old < 0 || old >= this.pages.length || claimed.has(old)) return null;
      claimed.add(old);
      return this.pages[old] as PageView;
    });
    const doc = this.container.ownerDocument;
    const fresh: Array<PageView | null> = reuse.map((existing, i) => (existing ? null : new PageView(i + 1, doc)));

    // Where the reader is now: if they scroll or go to another page while this update is drawn, commit() keeps them there.
    const started = { page: this.currentPage, scrollTop: this.readScrollTop() };
    // Where the reader will be: the same page (and place on it) if it still exists, else the page now at that position.
    const oldIndex = this.currentPage - 1;
    let anchor = update.pageMap.indexOf(oldIndex);
    let fraction = 0;
    // A page to show that is the page the reader is on already keeps their place on it: an edit on the page being read (a
    // measurement, a comment) must not jump the view to the top of the page (Windows acceptance: every measurement did).
    const target = update.page !== undefined ? Math.min(Math.max(1, update.page), count) - 1 : -1;
    const jump = update.page !== undefined && !(anchor >= 0 && target === anchor);
    if (jump) anchor = target;
    else if (anchor >= 0) {
      const top = this.layout.offsets[oldIndex] ?? 0;
      const height = this.layout.heights[oldIndex] ?? 0;
      fraction = height > 0 ? Math.min(1, Math.max(0, (this.readScrollTop() - top) / height)) : 0;
    } else anchor = Math.min(oldIndex, count - 1);
    anchor = Math.max(0, anchor);

    const sizes = geometries.map((g) => rotatedSize(g.size, this.rotation));
    const scale = this.computeScale(sizes, anchor + 1);
    const layout = computeLayout(sizes, scale, { gap: this.gap, padding: this.padding });
    const scrollTop =
      jump
        ? scrollOffsetForPage(layout, anchor, this.padding)
        : (layout.offsets[anchor] ?? 0) + fraction * (layout.heights[anchor] ?? 0);
    const range = visiblePageRange(layout, scrollTop, this.scroller.clientHeight, this.margin);
    const params: PageRenderParams = { scale, rotation: this.rotation, outputScale: this.dpr() };
    const key = paramsKey(params);

    const controller = new AbortController();
    const prepared = new Map<number, PreparedPage>();
    const jobs: Array<Promise<void>> = [];
    if (range) {
      for (let i = range.first; i <= range.last; i++) {
        const view = reuse[i] ?? fresh[i];
        if (!view) continue;
        const stale = reuse[i] === null || changed.has(i) || view.renderedParamsKey !== key || !view.hasBitmap;
        if (!stale) continue;
        const task = this.scheduler.schedule(`prep-${update.session.id}-${i}`, -1000 + Math.abs(i - anchor), async (signal) => {
          const forward = (): void => controller.abort();
          signal.addEventListener('abort', forward, { once: true });
          try {
            const result = await view.prepare(update.session, i + 1, params, controller.signal);
            if (result) prepared.set(i, result);
          } finally {
            signal.removeEventListener('abort', forward);
          }
        });
        jobs.push(task.promise);
      }
    }
    const discardAll = (): void => {
      controller.abort();
      for (const p of prepared.values()) p.discard();
      prepared.clear();
    };
    try {
      await Promise.all(jobs);
    } catch (error) {
      discardAll();
      if (isCancellation(error)) return noop;
      throw error;
    }
    if (controller.signal.aborted || this.destroyed) {
      discardAll();
      return noop;
    }

    let done = false;
    return {
      cancel: () => {
        if (done) return;
        done = true;
        discardAll();
        for (const view of fresh) view?.destroy();
      },
      commit: () => {
        if (done) return;
        done = true;
        if (this.destroyed) {
          discardAll();
          for (const view of fresh) view?.destroy();
          return;
        }
        // The reader moved while the update was being drawn (Windows acceptance: measuring on page 1, then going straight to page
        // 2, put the reader back on page 1 when the edit appeared, and the click meant for page 2 went nowhere). Keep the place
        // they went to, mapped into the edited document, instead of the place computed when the update started.
        let at = anchor;
        let top = scrollTop;
        if (this.currentPage !== started.page || Math.abs(this.readScrollTop() - started.scrollTop) > 2) {
          const now = this.currentPage - 1;
          const mapped = update.pageMap.indexOf(now);
          const oldTop = this.layout.offsets[now] ?? 0;
          const oldHeight = this.layout.heights[now] ?? 0;
          const part = oldHeight > 0 ? Math.min(1, Math.max(0, (this.readScrollTop() - oldTop) / oldHeight)) : 0;
          at = Math.max(0, mapped >= 0 ? mapped : Math.min(now, count - 1));
          top = (layout.offsets[at] ?? 0) + (mapped >= 0 ? part * (layout.heights[at] ?? 0) : 0);
        }
        for (const page of this.pages) this.scheduler.cancel(`page-${this.session.id}-${page.pageNumber}`);
        const next = reuse.map((existing, i) => existing ?? (fresh[i] as PageView));
        const kept = new Set(next);
        for (const page of this.pages) if (!kept.has(page)) page.destroy();
        next.forEach((page, i) => {
          page.renumber(i + 1);
          if (changed.has(i)) page.markStale();
        });
        for (const [i, drawing] of prepared) (next[i] as PageView).adopt(drawing);
        // A changed page that is not on screen must not keep an out-of-date drawing in memory.
        next.forEach((page, i) => {
          if (changed.has(i) && !prepared.has(i)) page.release();
        });
        this.session = update.session;
        this.geometries = geometries;
        this.pages = next;
        syncChildren(this.content, next.map((p) => p.element));
        this.currentPage = at + 1;
        this.applyLayout(scale, layout);
        this.setScrollTop(top);
        this.refreshRenderSet();
        this.emit();
      },
    };
  }

  /** Shows a prepared layout: box sizes and positions of every page. */
  private applyLayout(scale: number, layout: PageLayout): void {
    this.scale = scale;
    this.layout = layout;
    this.content.style.height = `${layout.totalHeight}px`;
    this.content.style.width = `${Math.max(layout.maxWidth + this.padding * 2, 0)}px`;
    // Read the width once, after the container is sized and before any page is written: reading it per page forces the
    // browser to re-lay-out the whole document for every page (quadratic on long documents).
    const contentWidth = this.content.clientWidth || layout.maxWidth + this.padding * 2;
    this.pages.forEach((page, i) => {
      page.setBox(layout.widths[i] ?? 0, layout.heights[i] ?? 0);
      page.element.style.top = `${layout.offsets[i] ?? 0}px`;
      page.element.style.left = `${Math.max(this.padding, (contentWidth - (layout.widths[i] ?? 0)) / 2)}px`;
    });
  }

  zoomIn(): void {
    this.setZoom(zoomIn(this.scale));
  }

  zoomOut(): void {
    this.setZoom(zoomOut(this.scale));
  }

  fitWidth(): void {
    this.zoomMode = 'fit-width';
    this.relayout();
  }

  fitPage(): void {
    this.zoomMode = 'fit-page';
    this.relayout();
  }

  rotate(direction: 'cw' | 'ccw'): void {
    this.rotation = rotateView(this.rotation, direction);
    this.relayout();
  }

  goToPage(pageNumber: number): void {
    if (this.pages.length === 0) this.pageBeforeInit = pageNumber;
    if (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > this.pages.length) return;
    this.setScrollTop(scrollOffsetForPage(this.layout, pageNumber - 1, this.padding));
    this.currentPage = pageNumber;
    this.refreshRenderSet();
    this.emit();
  }

  nextPage(): void {
    this.goToPage(this.currentPage + 1);
  }

  previousPage(): void {
    this.goToPage(this.currentPage - 1);
  }

  /** Resolves once every page in the current render set has finished rendering. */
  async whenIdle(timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (this.destroyed) return;
      const range = this.currentRange();
      const pending =
        range !== null &&
        this.pages.slice(range.first, range.last + 1).some((p) => !this.isCurrent(p));
      if (!pending && this.scheduler.activeCount === 0 && this.scheduler.queuedCount === 0) return;
      if (Date.now() > deadline) throw new Error('viewer did not become idle in time');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.scroller.removeEventListener('scroll', this.onScroll);
    this.selectionGuard.destroy();
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    for (const page of this.pages) this.scheduler.cancel(`page-${this.session.id}-${page.pageNumber}`);
    if (this.ownsScheduler) this.scheduler.cancelAll();
    for (const page of this.pages) page.destroy();
    this.pages = [];
    this.scroller.remove();
  }

  // -- layout and rendering ---------------------------------------------------

  private pageSizes(): Size[] {
    return this.geometries.map((g) => rotatedSize(g.size, this.rotation));
  }

  private computeScale(sizes: Size[], currentPage = this.currentPage): number {
    const bounds = this.scroller.getBoundingClientRect();
    const container = { width: this.scroller.clientWidth || bounds.width, height: this.scroller.clientHeight || bounds.height };
    const widest = sizes.reduce<Size>(
      (best, s) => (s.width > best.width ? s : best),
      sizes[0] ?? { width: 1, height: 1 },
    );
    const current = sizes[currentPage - 1] ?? widest;
    const reference = this.zoomMode === 'fit-page' ? current : widest;
    return resolveScale(this.zoomMode, this.customZoom, container, reference, {
      padding: this.padding,
    });
  }

  /** Recomputes scale and layout, preserving the reader's position within the current page. */
  private relayout(): void {
    if (this.destroyed || this.pages.length === 0) return;
    const sizes = this.pageSizes();
    const previous = this.layout;
    const anchorIndex = this.currentPage - 1;
    const prevTop = previous.offsets[anchorIndex] ?? 0;
    const prevHeight = previous.heights[anchorIndex] ?? 0;
    const fraction =
      // Not clamped at zero: the reader may be looking at the gap above the page, and a relayout must not move them.
      prevHeight > 0 ? Math.min(1, Math.max(-1, (this.readScrollTop() - prevTop) / prevHeight)) : 0;

    this.scale = this.computeScale(sizes);
    this.layout = computeLayout(sizes, this.scale, { gap: this.gap, padding: this.padding });
    this.content.style.height = `${this.layout.totalHeight}px`;
    this.content.style.width = `${Math.max(this.layout.maxWidth + this.padding * 2, 0)}px`;
    // One read of the width, before any page is written (see applyLayout).
    const contentWidth = this.content.clientWidth || this.layout.maxWidth + this.padding * 2;
    this.pages.forEach((page, i) => {
      page.setBox(this.layout.widths[i] ?? 0, this.layout.heights[i] ?? 0);
      page.element.style.top = `${this.layout.offsets[i] ?? 0}px`;
      page.element.style.left = `${Math.max(this.padding, (contentWidth - (this.layout.widths[i] ?? 0)) / 2)}px`;
    });

    if (previous.offsets.length === this.layout.offsets.length && previous.totalHeight > 0) {
      const top = this.layout.offsets[anchorIndex] ?? 0;
      const height = this.layout.heights[anchorIndex] ?? 0;
      this.setScrollTop(top + fraction * height);
    }
    this.refreshRenderSet();
    this.emit();
  }

  /**
   * Whether the viewer is on screen. A background tab's viewer is hidden (display: none): it has no size, the browser may
   * reset its scroll offset and still deliver a scroll or resize event for it. Those events describe the hiding, not
   * the reader, and must not become the reader's position.
   */
  private onScreen(): boolean {
    return this.scroller.isConnected && this.scroller.getClientRects().length > 0;
  }

  /** The reader's scroll position: the live one on screen, the remembered one while hidden (when the live one is meaningless). */
  private readScrollTop(): number {
    return this.onScreen() ? this.scroller.scrollTop : this.lastScrollTop;
  }

  /** Sets the scroll position and remembers it, so it can be put back after the viewer has been hidden. */
  private setScrollTop(value: number): void {
    this.lastScrollTop = value;
    if (this.onScreen()) this.scroller.scrollTop = value;
    else this.restoreScroll = true;
  }

  private onResize(): void {
    if (this.destroyed) return;
    if (!this.onScreen()) {
      this.restoreScroll = true;
      return;
    }
    if (this.restoreScroll) {
      // Shown again after being hidden: the reader is where they were, whatever the browser did to the scroller.
      this.restoreScroll = false;
      this.scroller.scrollTop = this.lastScrollTop;
    }
    this.relayout();
  }

  private handleScroll(): void {
    if (!this.onScreen()) return;
    this.lastScrollTop = this.scroller.scrollTop;
    const anchor = this.scroller.scrollTop + this.scroller.clientHeight * 0.3;
    const index = pageIndexAtOffset(this.layout, anchor);
    const changed = index >= 0 && index + 1 !== this.currentPage;
    if (changed) this.currentPage = index + 1;
    this.refreshRenderSet();
    if (changed) this.emit();
  }

  private currentRange(): { first: number; last: number } | null {
    return visiblePageRange(
      this.layout,
      this.scroller.scrollTop,
      this.scroller.clientHeight,
      this.margin,
    );
  }

  private params(): PageRenderParams {
    return { scale: this.scale, rotation: this.rotation, outputScale: this.dpr() };
  }

  private isCurrent(page: PageView): boolean {
    const p = this.params();
    return page.renderedParamsKey === `${p.scale.toFixed(4)}|${p.rotation}|${p.outputScale.toFixed(3)}`;
  }

  /** Schedules renders for pages near the viewport and releases far-away pages. */
  private refreshRenderSet(): void {
    const range = this.currentRange();
    const params = this.params();
    this.pages.forEach((page, index) => {
      const key = `page-${this.session.id}-${page.pageNumber}`;
      const inRange = range !== null && index >= range.first && index <= range.last;
      if (!inRange) {
        this.scheduler.cancel(key);
        if (page.isRendered) {
          page.release();
          this.emit();
        }
        return;
      }
      if (this.isCurrent(page)) return;
      const distance = Math.abs(page.pageNumber - this.currentPage);
      this.scheduler
        .schedule(key, distance, (signal) => page.render(this.session, params, signal))
        .promise.then(
          (done) => {
            if (done) this.emit();
          },
          (error: unknown) => {
            if (isCancellation(error) || this.destroyed) return;
            this.error = error instanceof Error ? error.message : String(error);
            this.emit();
          },
        );
    });
  }

  private emit(): void {
    if (!this.destroyed) this.onChange?.(this.state);
  }
}
