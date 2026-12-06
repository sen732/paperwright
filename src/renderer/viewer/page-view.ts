/**
 * PageView: the DOM for one page (canvas + selectable text layer) and the
 * logic to render, re-render and release it.
 */

import { TextLayer } from 'pdfjs-dist';
import type { PDFPageProxy, PageViewport } from 'pdfjs-dist';
import type { PdfDocumentSession } from '../../engine/pdf/engine';
import { renderPage } from '../../engine/render/page-renderer';
import { isCancellation } from '../../shared/errors';
import type { Rotation } from '../../shared/geometry';

export interface PageRenderParams {
  scale: number;
  rotation: Rotation;
  outputScale: number;
}

export function paramsKey(p: PageRenderParams): string {
  return `${p.scale.toFixed(4)}|${p.rotation}|${p.outputScale.toFixed(3)}`;
}

/** A page drawn off-screen, ready to be put on screen in one synchronous step. */
export class PreparedPage {
  constructor(
    readonly key: string,
    private canvas: HTMLCanvasElement | null,
    private readonly textNodes: Node[],
    private readonly scaleFactor: number,
  ) {}

  /** Moves the drawing onto the visible canvas and text layer. Used once; the staging canvas is released. */
  applyTo(visible: HTMLCanvasElement, textLayer: HTMLElement): void {
    const staging = this.canvas;
    if (!staging) return;
    visible.width = staging.width;
    visible.height = staging.height;
    visible.style.width = staging.style.width;
    visible.style.height = staging.style.height;
    visible.getContext('2d')?.drawImage(staging, 0, 0);
    textLayer.style.setProperty('--total-scale-factor', String(this.scaleFactor));
    textLayer.style.setProperty('--scale-factor', String(this.scaleFactor));
    textLayer.replaceChildren(...this.textNodes);
    this.discard();
  }

  discard(): void {
    if (this.canvas) {
      this.canvas.width = 0;
      this.canvas.height = 0;
      this.canvas = null;
    }
  }
}

export class PageView {
  pageNumber: number;
  readonly element: HTMLDivElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly textLayerEl: HTMLDivElement;
  private renderedKey: string | null = null;

  constructor(pageNumber: number, doc: Document = document) {
    this.pageNumber = pageNumber;
    this.element = doc.createElement('div');
    this.element.className = 'pw-page';
    this.element.dataset.page = String(pageNumber);
    this.canvas = doc.createElement('canvas');
    this.canvas.className = 'pw-page-canvas';
    // A new canvas defaults to 300x150 pixels; keep unrendered pages at zero so
    // a long document does not hold a backing store for every page.
    this.canvas.width = 0;
    this.canvas.height = 0;
    this.textLayerEl = doc.createElement('div');
    this.textLayerEl.className = 'textLayer';
    this.element.append(this.canvas, this.textLayerEl);
  }

  get isRendered(): boolean {
    return this.renderedKey !== null;
  }

  get renderedParamsKey(): string | null {
    return this.renderedKey;
  }

  /** True while the canvas holds a drawing (possibly out of date: it stays visible until a replacement is ready). */
  get hasBitmap(): boolean {
    return this.canvas.width > 0;
  }

  /** The page keeps its drawing but is now page `pageNumber` of the (edited) document. */
  renumber(pageNumber: number): void {
    this.pageNumber = pageNumber;
    this.element.dataset.page = String(pageNumber);
  }

  /** The drawing is out of date (content or geometry changed) but stays on screen until a new one is adopted. */
  markStale(): void {
    this.cancelActive();
    this.renderedKey = null;
  }

  /** Sets the placeholder box so layout is stable before the canvas is drawn. */
  setBox(cssWidth: number, cssHeight: number): void {
    this.element.style.width = `${cssWidth}px`;
    this.element.style.height = `${cssHeight}px`;
  }

  /**
   * Draws page `pageNumber` of `session` off-screen. Nothing visible changes until `adopt()`. Resolves null if
   * `signal` aborted.
   */
  async prepare(
    session: PdfDocumentSession,
    pageNumber: number,
    params: PageRenderParams,
    signal: AbortSignal,
  ): Promise<PreparedPage | null> {
    const page = await session.getPage(pageNumber);
    if (signal.aborted) return null;
    // Draw into an offscreen canvas first so the visible one never shows a
    // half-painted or blank page while (re-)rendering.
    const staging = this.element.ownerDocument.createElement('canvas');
    const handle = renderPage(page, {
      scale: params.scale,
      viewRotation: params.rotation,
      outputScale: params.outputScale,
      canvas: staging,
    });
    const onAbort = (): void => handle.cancel();
    signal.addEventListener('abort', onAbort, { once: true });
    let text: { nodes: Node[]; scale: number } | null = null;
    try {
      const rendered = await handle.promise;
      if (signal.aborted) return null;
      text = await this.buildText(page, rendered.viewport, signal);
      if (signal.aborted || !text) return null;
      const prepared = new PreparedPage(paramsKey(params), staging, text.nodes, text.scale);
      return prepared;
    } catch (error) {
      if (isCancellation(error) || signal.aborted) return null;
      throw error;
    } finally {
      signal.removeEventListener('abort', onAbort);
      if (!text || signal.aborted) {
        staging.width = 0;
        staging.height = 0;
      }
    }
  }

  /** Puts a prepared drawing on screen. No await between the canvas and the text layer: one frame. */
  adopt(prepared: PreparedPage): void {
    prepared.applyTo(this.canvas, this.textLayerEl);
    this.renderedKey = prepared.key;
  }

  /**
   * Renders the page. Resolves false if `signal` aborted (the previous content,
   * if any, is left for the caller to release).
   */
  async render(
    session: PdfDocumentSession,
    params: PageRenderParams,
    signal: AbortSignal,
  ): Promise<boolean> {
    const key = paramsKey(params);
    if (this.renderedKey === key) return true;
    this.cancelActive();
    const number = this.pageNumber;
    const controller = new AbortController();
    const forward = (): void => controller.abort();
    signal.addEventListener('abort', forward, { once: true });
    this.activeAbort = controller;
    try {
      const prepared = await this.prepare(session, number, params, controller.signal);
      // The page may have been renumbered, restaled or cancelled while drawing: only an up-to-date result is shown.
      if (!prepared || signal.aborted || controller.signal.aborted || this.pageNumber !== number) {
        prepared?.discard();
        return false;
      }
      this.adopt(prepared);
      return true;
    } finally {
      signal.removeEventListener('abort', forward);
      if (this.activeAbort === controller) this.activeAbort = null;
    }
  }

  private activeAbort: AbortController | null = null;

  private async buildText(
    page: PDFPageProxy,
    viewport: PageViewport,
    signal: AbortSignal,
  ): Promise<{ nodes: Node[]; scale: number } | null> {
    // Build the new text layer detached and swap it in only when complete, exactly like the canvas:
    // the visible layer is never empty or half-built while a re-render (zoom, resize, edit) is in progress,
    // so selection and search keep working throughout.
    const staging = this.element.ownerDocument.createElement('div');
    const layer = new TextLayer({
      textContentSource: page.streamTextContent(),
      container: staging,
      viewport,
    });
    signal.addEventListener('abort', () => layer.cancel(), { once: true });
    try {
      await layer.render();
    } catch (error) {
      if (!isCancellation(error) && !signal.aborted) throw error;
      return null;
    }
    if (signal.aborted) return null;
    return { nodes: Array.from(staging.childNodes), scale: viewport.scale };
  }

  private cancelActive(): void {
    this.activeAbort?.abort();
    this.activeAbort = null;
  }

  /** Frees the canvas backing store and text spans (used when scrolled far away). */
  release(): void {
    this.cancelActive();
    this.canvas.width = 0;
    this.canvas.height = 0;
    this.textLayerEl.replaceChildren();
    this.renderedKey = null;
  }

  destroy(): void {
    this.release();
    this.element.remove();
  }
}
