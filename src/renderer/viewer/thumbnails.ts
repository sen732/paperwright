/**
 * ThumbnailStrip: a vertically scrolling list of page thumbnails rendered
 * lazily through the shared scheduler at low priority.
 */

import type { PageGeometry, PdfDocumentSession } from '../../engine/pdf/engine';
import { renderPage } from '../../engine/render/page-renderer';
import type { PreparedViewUpdate, ViewUpdate } from './document-viewer';
import { syncChildren } from './document-viewer';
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
  /** Called when the set of picked pages (1-based, ascending) changes. */
  onSelectionChange?: (pages: number[]) => void;
  /** Called when picked pages are dropped before page index `before` (0..numPages, 0-based, in the current order). */
  onMove?: (pages: number[], before: number) => void;
  /** Names the document in drags, so that another document's strip can tell where pages come from. */
  documentId?: string;
  /** Called when pages dragged out of another document's strip are dropped here. */
  onDropFrom?: (documentId: string, pages: number[], before: number) => void;
}

interface ThumbItem {
  button: HTMLButtonElement;
  canvas: HTMLCanvasElement;
  label: HTMLSpanElement;
  renderedKey: string | null;
}

export const PAGE_DRAG_TYPE = 'application/x-paperwright-pages';
/** The drag in progress. During a drag the browser only tells the types of its data, not the data itself. */
let dragged: { strip: ThumbnailStrip; documentId: string | undefined; pages: number[] } | null = null;
const THUMB_GAP = 14;
const THUMB_PADDING = 10;
const LABEL_HEIGHT = 20;
const RENDER_MARGIN = 300;
const THUMB_PRIORITY_BASE = 1000;

export class ThumbnailStrip {
  private readonly options: ThumbnailStripOptions;
  private session: PdfDocumentSession;
  private readonly scheduler: RenderScheduler;
  private readonly ownsScheduler: boolean;
  private readonly thumbWidth: number;
  private readonly dpr: () => number;
  private readonly scroller: HTMLDivElement;
  private readonly content: HTMLDivElement;
  private items: ThumbItem[] = [];
  private pageLabels: Array<string | null> = [];
  private geometries: PageGeometry[] = [];
  private layout: PageLayout = { offsets: [], heights: [], widths: [], totalHeight: 0, maxWidth: 0 };
  private rotation: Rotation = 0;
  private selectedPage = 1;
  private picked = new Set<number>();
  private anchor = 1;
  private readonly indicator: HTMLDivElement;
  private dropIndex: number | null = null;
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
    this.indicator = doc.createElement('div');
    this.indicator.className = 'pw-thumb-drop';
    this.indicator.hidden = true;
    this.content.append(this.indicator);
    this.scroller.append(this.content);
    options.container.append(this.scroller);
    this.scroller.addEventListener('dragover', (e) => this.onDragOver(e));
    this.scroller.addEventListener('dragleave', (e) => {
      if (e.target === this.scroller) this.hideIndicator();
    });
    this.scroller.addEventListener('drop', (e) => this.onDrop(e));
  }

  /** Picked pages, 1-based ascending. */
  get selection(): number[] {
    return [...this.picked].sort((a, b) => a - b);
  }

  setSelection(pages: readonly number[]): void {
    this.picked = new Set(pages.filter((p) => p >= 1 && p <= this.items.length));
    this.paintPicked();
    this.options.onSelectionChange?.(this.selection);
  }

  private paintPicked(): void {
    this.items.forEach((item, i) => {
      const on = this.picked.has(i + 1);
      item.button.classList.toggle('is-picked', on);
      item.button.dataset.picked = on ? 'true' : 'false';
    });
  }

  private handleClick(pageNumber: number, event: MouseEvent): void {
    if (event.shiftKey) {
      const [a, b] = [Math.min(this.anchor, pageNumber), Math.max(this.anchor, pageNumber)];
      this.setSelection(Array.from({ length: b - a + 1 }, (_, i) => a + i));
    } else if (event.ctrlKey || event.metaKey) {
      const next = new Set(this.picked);
      if (next.has(pageNumber)) next.delete(pageNumber);
      else next.add(pageNumber);
      this.anchor = pageNumber;
      this.setSelection([...next]);
    } else {
      this.anchor = pageNumber;
      this.setSelection([pageNumber]);
      this.options.onSelect?.(pageNumber);
    }
  }

  private insertionIndexAt(clientY: number): number {
    const rect = this.scroller.getBoundingClientRect();
    const y = clientY - rect.top + this.scroller.scrollTop;
    for (let i = 0; i < this.items.length; i++) {
      const top = this.layout.offsets[i] ?? 0;
      const height = (this.layout.heights[i] ?? 0);
      if (y < top + height / 2) return i;
    }
    return this.items.length;
  }

  private showIndicator(index: number): void {
    this.dropIndex = index;
    const top = index < this.items.length ? (this.layout.offsets[index] ?? 0) - 7 : (this.layout.totalHeight - 7);
    this.indicator.style.top = `${Math.max(0, top)}px`;
    this.indicator.hidden = false;
  }

  private hideIndicator(): void {
    this.dropIndex = null;
    this.indicator.hidden = true;
  }

  private onDragOver(event: DragEvent): void {
    if (!event.dataTransfer?.types.includes(PAGE_DRAG_TYPE)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = dragged && dragged.strip !== this ? 'copy' : 'move';
    this.showIndicator(this.insertionIndexAt(event.clientY));
  }

  private onDrop(event: DragEvent): void {
    if (!event.dataTransfer?.types.includes(PAGE_DRAG_TYPE)) return;
    event.preventDefault();
    const before = this.dropIndex ?? this.insertionIndexAt(event.clientY);
    this.hideIndicator();
    const from = dragged;
    dragged = null;
    if (from && from.strip !== this) {
      if (from.documentId !== undefined && from.pages.length > 0) this.options.onDropFrom?.(from.documentId, from.pages, before);
      return;
    }
    const pages = this.selection;
    if (pages.length > 0) this.options.onMove?.(pages, before);
  }

  async init(): Promise<void> {
    this.geometries = await this.session.getAllPageGeometries();
    if (this.destroyed) return;
    const doc = this.options.container.ownerDocument;
    this.items = this.geometries.map((g) => this.createItem(g.pageNumber, doc));
    this.content.replaceChildren(...this.items.map((i) => i.button), this.indicator);
    this.scroller.addEventListener('scroll', this.onScroll, { passive: true });
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.refresh());
      this.resizeObserver.observe(this.scroller);
    }
    this.relayout();
  }


  private createItem(pageNumber: number, doc: Document): ThumbItem {
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = 'pw-thumb';
    button.dataset.page = String(pageNumber);
    button.setAttribute('role', 'option');
    button.setAttribute('aria-label', `Page ${pageNumber}`);
    const canvas = doc.createElement('canvas');
    canvas.width = 0; // avoid the 300x150 default backing store until rendered
    canvas.height = 0;
    const label = doc.createElement('span');
    label.className = 'pw-thumb-label';
    label.textContent = this.pageLabels[pageNumber - 1] ?? String(pageNumber);
    button.append(canvas, label);
    // Handlers read the page number from the element: the same button is reused when pages move.
    const numberOf = (): number => Number(button.dataset.page);
    button.addEventListener('click', (event) => this.handleClick(numberOf(), event));
    button.draggable = true;
    button.addEventListener('dragstart', (event) => {
      if (!this.picked.has(numberOf())) this.setSelection([numberOf()]);
      event.dataTransfer?.setData(PAGE_DRAG_TYPE, this.selection.join(','));
      dragged = { strip: this, documentId: this.options.documentId, pages: this.selection };
      if (event.dataTransfer) event.dataTransfer.effectAllowed = 'copyMove';
    });
    button.addEventListener('dragend', () => {
      dragged = null;
      this.hideIndicator();
    });
    return { button, canvas, label, renderedKey: null };
  }

  private renumber(item: ThumbItem, pageNumber: number): void {
    item.button.dataset.page = String(pageNumber);
    item.button.setAttribute('aria-label', `Page ${pageNumber}`);
    this.paintLabel(item, pageNumber);
  }

  private paintLabel(item: ThumbItem, pageNumber: number): void {
    const named = this.pageLabels[pageNumber - 1] ?? null;
    item.label.textContent = named ?? String(pageNumber);
    item.label.title = named ? `Page ${pageNumber}` : '';
  }

  /** Names the file gives its pages (index = page - 1; null = just the number). Shown under each thumbnail. */
  setPageLabels(labels: ReadonlyArray<string | null>): void {
    this.pageLabels = [...labels];
    this.items.forEach((item, i) => this.paintLabel(item, i + 1));
  }

  private scaleOf(g: PageGeometry): number {
    const size = rotatedSize(g.size, this.rotation);
    return size.width > 0 ? this.thumbWidth / size.width : 1;
  }

  /**
   * Phase one of an in-place update (see DocumentViewer.prepareUpdate): the thumbnails that changed or are new are
   * drawn off-screen; the rest keep their drawings and their elements (and so focus and selection).
   */
  async prepareUpdate(update: ViewUpdate, geometries: PageGeometry[]): Promise<PreparedViewUpdate> {
    const noop: PreparedViewUpdate = { commit: () => undefined, cancel: () => undefined };
    if (this.destroyed) return noop;
    const changed = new Set(update.changedPages);
    const claimed = new Set<number>();
    const reuse: Array<ThumbItem | null> = update.pageMap.map((old) => {
      if (old < 0 || old >= this.items.length || claimed.has(old)) return null;
      claimed.add(old);
      return this.items[old] as ThumbItem;
    });
    const doc = this.options.container.ownerDocument;
    const fresh: Array<ThumbItem | null> = reuse.map((existing, i) => (existing ? null : this.createItem(i + 1, doc)));
    const next = reuse.map((existing, i) => existing ?? (fresh[i] as ThumbItem));

    const sizes = geometries.map((g) => {
      const s = rotatedSize(g.size, this.rotation);
      const scale = this.scaleOf(g);
      return { width: s.width * scale, height: s.height * scale + LABEL_HEIGHT };
    });
    const layout = computeLayout(sizes, 1, { gap: THUMB_GAP, padding: THUMB_PADDING });
    const range = visiblePageRange(layout, this.scroller.scrollTop, this.scroller.clientHeight, RENDER_MARGIN);
    const dpr = this.dpr();
    const controller = new AbortController();
    const drawn = new Map<number, { canvas: HTMLCanvasElement; key: string }>();
    const jobs: Array<Promise<void>> = [];
    if (range) {
      for (let i = range.first; i <= range.last; i++) {
        const item = next[i] as ThumbItem;
        const g = geometries[i] as PageGeometry;
        const key = `${this.scaleOf(g).toFixed(4)}|${this.rotation}|${dpr.toFixed(3)}`;
        if (reuse[i] !== null && !changed.has(i) && item.renderedKey === key) continue;
        const task = this.scheduler.schedule(`thumb-prep-${update.session.id}-${i}`, THUMB_PRIORITY_BASE - 500 + i, async (signal) => {
          const forward = (): void => controller.abort();
          signal.addEventListener('abort', forward, { once: true });
          const staging = doc.createElement('canvas');
          try {
            const page = await update.session.getPage(i + 1);
            if (controller.signal.aborted) return;
            const handle = renderPage(page, { scale: this.scaleOf(g), viewRotation: this.rotation, outputScale: dpr, canvas: staging });
            const onAbort = (): void => handle.cancel();
            controller.signal.addEventListener('abort', onAbort, { once: true });
            try {
              await handle.promise;
            } finally {
              controller.signal.removeEventListener('abort', onAbort);
            }
            if (controller.signal.aborted) return;
            drawn.set(i, { canvas: staging, key });
          } finally {
            signal.removeEventListener('abort', forward);
            if (!drawn.has(i)) {
              staging.width = 0;
              staging.height = 0;
            }
          }
        });
        jobs.push(task.promise);
      }
    }
    const discardAll = (): void => {
      controller.abort();
      for (const d of drawn.values()) {
        d.canvas.width = 0;
        d.canvas.height = 0;
      }
      drawn.clear();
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
      },
      commit: () => {
        if (done) return;
        done = true;
        if (this.destroyed) {
          discardAll();
          return;
        }
        for (let i = 0; i < this.items.length; i++) this.scheduler.cancel(this.key(i + 1));
        const oldNumberOf = new Map<ThumbItem, number>(this.items.map((item, i) => [item, i + 1]));
        const kept = new Set(next);
        for (const item of this.items) {
          if (!kept.has(item)) {
            item.canvas.width = 0;
            item.canvas.height = 0;
            item.button.remove();
          }
        }
        // Selection follows the pages it was on; pages that no longer exist drop out.
        const picked = new Set<number>();
        next.forEach((item, i) => {
          const was = oldNumberOf.get(item);
          if (was !== undefined && this.picked.has(was)) picked.add(i + 1);
        });
        const anchorItem = this.items[this.anchor - 1];
        const anchorAt = anchorItem ? next.indexOf(anchorItem) : -1;
        this.anchor = anchorAt >= 0 ? anchorAt + 1 : Math.min(this.anchor, next.length);

        this.session = update.session;
        this.geometries = geometries;
        this.items = next;
        next.forEach((item, i) => {
          this.renumber(item, i + 1);
          if (changed.has(i)) item.renderedKey = null;
        });
        for (const [i, d] of drawn) {
          const item = next[i] as ThumbItem;
          item.canvas.width = d.canvas.width;
          item.canvas.height = d.canvas.height;
          item.canvas.style.width = d.canvas.style.width;
          item.canvas.style.height = d.canvas.style.height;
          item.canvas.getContext('2d')?.drawImage(d.canvas, 0, 0);
          item.renderedKey = d.key;
          d.canvas.width = 0;
          d.canvas.height = 0;
        }
        drawn.clear();
        next.forEach((item, i) => {
          if (changed.has(i) && item.renderedKey === null) {
            item.canvas.width = 0;
            item.canvas.height = 0;
          }
        });
        syncChildren(this.content, [...next.map((item) => item.button), this.indicator]);
        this.picked = picked;
        this.selectedPage = Math.min(this.selectedPage, next.length);
        this.relayoutKeepingBitmaps();
        this.paintPicked();
        this.options.onSelectionChange?.(this.selection);
      },
    };
  }

  /** Positions every thumbnail for the current geometries without discarding drawings that are still valid. */
  private relayoutKeepingBitmaps(): void {
    if (this.destroyed) return;
    const sizes = this.geometries.map((g) => {
      const s = rotatedSize(g.size, this.rotation);
      const scale = this.scaleOf(g);
      return { width: s.width * scale, height: s.height * scale + LABEL_HEIGHT };
    });
    this.layout = computeLayout(sizes, 1, { gap: THUMB_GAP, padding: THUMB_PADDING });
    this.content.style.height = `${this.layout.totalHeight}px`;
    this.items.forEach((item, i) => {
      const g = this.geometries[i];
      if (!g) return;
      const s = rotatedSize(g.size, this.rotation);
      const scale = this.scaleOf(g);
      item.button.style.top = `${this.layout.offsets[i] ?? 0}px`;
      item.button.style.width = `${this.thumbWidth}px`;
      item.canvas.style.width = `${s.width * scale}px`;
      item.canvas.style.height = `${s.height * scale}px`;
    });
    this.refresh();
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
