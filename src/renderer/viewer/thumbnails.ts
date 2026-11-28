/**
 * ThumbnailStrip: a vertically scrolling list of page thumbnails rendered
 * lazily through the shared scheduler at low priority.
 */

import type { PageGeometry, PdfDocumentSession } from '../../engine/pdf/engine';
import { renderPage } from '../../engine/render/page-renderer';
import { RenderScheduler } from '../../engine/render/scheduler';
import { isCancellation } from '../../shared/errors';
import { rotatedSize, type Rotation } from '../../shared/geometry';
import { computeLayout, visiblePageRange, type PageLayout } from '../../shared/layout';

export interface ThumbnailStripOptions {
  container: HTMLElement;
  session: PdfDocumentSession;
  scheduler?: RenderScheduler;
  /** Thumbnail width in CSS px. */
  thumbWidth?: number;
  devicePixelRatio?: () => number;
  onSelect?: (pageNumber: number) => void;
}

const THUMB_GAP = 14;
const THUMB_PADDING = 10;
const LABEL_HEIGHT = 20;
const RENDER_MARGIN = 300;
const THUMB_PRIORITY_BASE = 1000;

export class ThumbnailStrip {
  private readonly options: ThumbnailStripOptions;
  private readonly session: PdfDocumentSession;
  private readonly scheduler: RenderScheduler;
  private readonly ownsScheduler: boolean;
  private readonly thumbWidth: number;
  private readonly dpr: () => number;
  private readonly scroller: HTMLDivElement;
  private readonly content: HTMLDivElement;
  private items: Array<{
    button: HTMLButtonElement;
    canvas: HTMLCanvasElement;
    renderedKey: string | null;
  }> = [];
  private geometries: PageGeometry[] = [];
  private layout: PageLayout = { offsets: [], heights: [], widths: [], totalHeight: 0, maxWidth: 0 };
  private rotation: Rotation = 0;
  private selectedPage = 1;
  private destroyed = false;
  private readonly onScroll = (): void => this.refresh();
  private resizeObserver: ResizeObserver | null = null;

  constructor(options: ThumbnailStripOptions) {
    this.options = options;
    this.session = options.session;
    this.ownsScheduler = options.scheduler === undefined;
    this.scheduler = options.scheduler ?? new RenderScheduler(1);
    this.thumbWidth = options.thumbWidth ?? 120;
    this.dpr = options.devicePixelRatio ?? (() => window.devicePixelRatio || 1);

    const doc = options.container.ownerDocument;
    this.scroller = doc.createElement('div');
    this.scroller.className = 'pw-thumbs';
    this.scroller.setAttribute('role', 'listbox');
    this.scroller.setAttribute('aria-label', 'Page thumbnails');
    this.content = doc.createElement('div');
    this.content.className = 'pw-thumbs-content';
    this.scroller.append(this.content);
    options.container.append(this.scroller);
  }

  async init(): Promise<void> {
    this.geometries = await this.session.getAllPageGeometries();
    if (this.destroyed) return;
    const doc = this.options.container.ownerDocument;
    this.items = this.geometries.map((g) => {
      const button = doc.createElement('button');
      button.type = 'button';
      button.className = 'pw-thumb';
      button.dataset.page = String(g.pageNumber);
      button.setAttribute('role', 'option');
      button.setAttribute('aria-label', `Page ${g.pageNumber}`);
      const canvas = doc.createElement('canvas');
      canvas.width = 0; // avoid the 300x150 default backing store until rendered
      canvas.height = 0;
      const label = doc.createElement('span');
      label.className = 'pw-thumb-label';
      label.textContent = String(g.pageNumber);
      button.append(canvas, label);
      button.addEventListener('click', () => this.options.onSelect?.(g.pageNumber));
      return { button, canvas, renderedKey: null };
    });
    this.content.replaceChildren(...this.items.map((i) => i.button));
    this.scroller.addEventListener('scroll', this.onScroll, { passive: true });
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.refresh());
      this.resizeObserver.observe(this.scroller);
    }
    this.relayout();
  }

  get renderedPages(): number[] {
    return this.items.flatMap((item, i) => (item.renderedKey ? [i + 1] : []));
  }

  setRotation(rotation: Rotation): void {
    if (rotation === this.rotation) return;
    this.rotation = rotation;
    this.relayout();
  }

  setSelected(pageNumber: number): void {
    this.selectedPage = pageNumber;
    this.items.forEach((item, i) => {
      const selected = i + 1 === pageNumber;
      item.button.classList.toggle('is-selected', selected);
      item.button.setAttribute('aria-selected', String(selected));
    });
    const top = this.layout.offsets[pageNumber - 1];
    const height = this.layout.heights[pageNumber - 1];
    if (top !== undefined && height !== undefined) {
      const viewTop = this.scroller.scrollTop;
      const viewBottom = viewTop + this.scroller.clientHeight;
      if (top < viewTop) this.scroller.scrollTop = top - THUMB_PADDING;
      else if (top + height + LABEL_HEIGHT > viewBottom) {
        this.scroller.scrollTop = top + height + LABEL_HEIGHT - this.scroller.clientHeight + THUMB_PADDING;
      }
    }
  }

  async whenIdle(timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (this.destroyed) return;
      const range = this.range();
      const pending =
        range !== null && this.items.slice(range.first, range.last + 1).some((i) => i.renderedKey === null);
      if (!pending && this.scheduler.activeCount === 0 && this.scheduler.queuedCount === 0) return;
      if (Date.now() > deadline) throw new Error('thumbnails did not become idle in time');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.scroller.removeEventListener('scroll', this.onScroll);
    this.resizeObserver?.disconnect();
    for (let i = 0; i < this.items.length; i++) this.scheduler.cancel(this.key(i + 1));
    if (this.ownsScheduler) this.scheduler.cancelAll();
    for (const item of this.items) {
      item.canvas.width = 0;
      item.canvas.height = 0;
    }
    this.items = [];
    this.scroller.remove();
  }

  // -- internals --------------------------------------------------------------

  private key(pageNumber: number): string {
    return `thumb-${this.session.id}-${pageNumber}`;
  }

  private thumbScale(index: number): number {
    const g = this.geometries[index];
    if (!g) return 1;
    const size = rotatedSize(g.size, this.rotation);
    return size.width > 0 ? this.thumbWidth / size.width : 1;
  }

  private relayout(): void {
    if (this.destroyed) return;
    const sizes = this.geometries.map((g, i) => {
      const s = rotatedSize(g.size, this.rotation);
      const scale = this.thumbScale(i);
      return { width: s.width * scale, height: s.height * scale + LABEL_HEIGHT };
    });
    this.layout = computeLayout(sizes, 1, { gap: THUMB_GAP, padding: THUMB_PADDING });
    this.content.style.height = `${this.layout.totalHeight}px`;
    this.items.forEach((item, i) => {
      const g = this.geometries[i];
      if (!g) return;
      const s = rotatedSize(g.size, this.rotation);
      const scale = this.thumbScale(i);
      item.button.style.top = `${this.layout.offsets[i] ?? 0}px`;
      item.button.style.width = `${this.thumbWidth}px`;
      item.canvas.style.width = `${s.width * scale}px`;
      item.canvas.style.height = `${s.height * scale}px`;
      item.renderedKey = null; // size or rotation changed: redraw
    });
    this.setSelected(this.selectedPage);
    this.refresh();
  }

  private range(): { first: number; last: number } | null {
    return visiblePageRange(this.layout, this.scroller.scrollTop, this.scroller.clientHeight, RENDER_MARGIN);
  }

  private refresh(): void {
    if (this.destroyed) return;
    const range = this.range();
    this.items.forEach((item, index) => {
      const pageNumber = index + 1;
      const inRange = range !== null && index >= range.first && index <= range.last;
      if (!inRange) {
        this.scheduler.cancel(this.key(pageNumber));
        if (item.renderedKey !== null) {
          item.canvas.width = 0;
          item.canvas.height = 0;
          item.renderedKey = null;
        }
        return;
      }
      const renderKey = `${this.thumbScale(index).toFixed(4)}|${this.rotation}|${this.dpr().toFixed(3)}`;
      if (item.renderedKey === renderKey) return;
      this.scheduler
        .schedule(this.key(pageNumber), THUMB_PRIORITY_BASE + pageNumber, async (signal) => {
          const page = await this.session.getPage(pageNumber);
          if (signal.aborted) return;
          const handle = renderPage(page, {
            scale: this.thumbScale(index),
            viewRotation: this.rotation,
            outputScale: this.dpr(),
            canvas: item.canvas,
          });
          const onAbort = (): void => handle.cancel();
          signal.addEventListener('abort', onAbort, { once: true });
          try {
            await handle.promise;
            if (!signal.aborted) item.renderedKey = renderKey;
          } finally {
            signal.removeEventListener('abort', onAbort);
          }
        })
        .promise.catch((error: unknown) => {
          if (!isCancellation(error) && !this.destroyed) {
            item.button.classList.add('has-error');
          }
        });
    });
  }
}
