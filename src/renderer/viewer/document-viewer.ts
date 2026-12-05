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
import { PageView, type PageRenderParams } from './page-view';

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
  private readonly session: PdfDocumentSession;
  private readonly scheduler: RenderScheduler;
  private readonly ownsScheduler: boolean;
  private readonly dpr: () => number;
  private readonly gap: number;
  private readonly padding: number;
  private readonly margin: number;
  private readonly onChange?: (state: ViewerState) => void;

  private readonly scroller: HTMLDivElement;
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
      this.resizeObserver = new ResizeObserver(() => this.relayout());
      this.resizeObserver.observe(this.scroller);
    }
    this.relayout();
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
    if (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > this.pages.length) return;
    this.scroller.scrollTop = scrollOffsetForPage(this.layout, pageNumber - 1, this.padding);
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

  private computeScale(sizes: Size[]): number {
    const bounds = this.scroller.getBoundingClientRect();
    const container = { width: this.scroller.clientWidth || bounds.width, height: this.scroller.clientHeight || bounds.height };
    const widest = sizes.reduce<Size>(
      (best, s) => (s.width > best.width ? s : best),
      sizes[0] ?? { width: 1, height: 1 },
    );
    const current = sizes[this.currentPage - 1] ?? widest;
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
      prevHeight > 0 ? Math.min(1, Math.max(0, (this.scroller.scrollTop - prevTop) / prevHeight)) : 0;

    this.scale = this.computeScale(sizes);
    this.layout = computeLayout(sizes, this.scale, { gap: this.gap, padding: this.padding });
    this.content.style.height = `${this.layout.totalHeight}px`;
    this.content.style.width = `${Math.max(this.layout.maxWidth + this.padding * 2, 0)}px`;
    this.pages.forEach((page, i) => {
      page.setBox(this.layout.widths[i] ?? 0, this.layout.heights[i] ?? 0);
      page.element.style.top = `${this.layout.offsets[i] ?? 0}px`;
      page.element.style.left = `${Math.max(this.padding, ((this.content.clientWidth || this.layout.maxWidth + this.padding * 2) - (this.layout.widths[i] ?? 0)) / 2)}px`;
    });

    if (previous.offsets.length === this.layout.offsets.length && previous.totalHeight > 0) {
      const top = this.layout.offsets[anchorIndex] ?? 0;
      const height = this.layout.heights[anchorIndex] ?? 0;
      this.scroller.scrollTop = top + fraction * height;
    }
    this.refreshRenderSet();
    this.emit();
  }

  private handleScroll(): void {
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
