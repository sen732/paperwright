/**
 * PageView: the DOM for one page (canvas + selectable text layer) and the
 * logic to render, re-render and release it.
 */

import { TextLayer } from 'pdfjs-dist';
import type { PDFPageProxy, PageViewport } from 'pdfjs-dist';
import type { PdfDocumentSession } from '../../engine/pdf/engine';
import { renderPage, type RenderHandle } from '../../engine/render/page-renderer';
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

export class PageView {
  readonly pageNumber: number;
  readonly element: HTMLDivElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly textLayerEl: HTMLDivElement;
  private renderedKey: string | null = null;
  private activeRender: RenderHandle | null = null;
  private activeText: TextLayer | null = null;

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

  /** Sets the placeholder box so layout is stable before the canvas is drawn. */
  setBox(cssWidth: number, cssHeight: number): void {
    this.element.style.width = `${cssWidth}px`;
    this.element.style.height = `${cssHeight}px`;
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

    const page = await session.getPage(this.pageNumber);
    if (signal.aborted) return false;

    // Draw into an offscreen canvas first so the visible one never shows a
    // half-painted or blank page while re-rendering at a new scale.
    const staging = this.element.ownerDocument.createElement('canvas');
    const handle = renderPage(page, {
      scale: params.scale,
      viewRotation: params.rotation,
      outputScale: params.outputScale,
      canvas: staging,
    });
    this.activeRender = handle;
    const onAbort = (): void => handle.cancel();
    signal.addEventListener('abort', onAbort, { once: true });

    try {
      const rendered = await handle.promise;
      if (signal.aborted) return false;

      this.canvas.width = staging.width;
      this.canvas.height = staging.height;
      this.canvas.style.width = staging.style.width;
      this.canvas.style.height = staging.style.height;
      const ctx = this.canvas.getContext('2d');
      ctx?.drawImage(staging, 0, 0);

      await this.renderText(page, rendered.viewport, signal);
      if (signal.aborted) return false;
      this.renderedKey = key;
      return true;
    } catch (error) {
      if (isCancellation(error) || signal.aborted) return false;
      throw error;
    } finally {
      signal.removeEventListener('abort', onAbort);
      if (this.activeRender === handle) this.activeRender = null;
      staging.width = 0;
      staging.height = 0;
    }
  }

  private async renderText(
    page: PDFPageProxy,
    viewport: PageViewport,
    signal: AbortSignal,
  ): Promise<void> {
    this.activeText?.cancel();
    // Build the new text layer detached and swap it in only when complete, exactly like the canvas:
    // the visible layer is never empty or half-built while a re-render (zoom, resize, tab switch)
    // is in progress, so selection and search keep working throughout.
    const staging = this.element.ownerDocument.createElement('div');
    const layer = new TextLayer({
      textContentSource: page.streamTextContent(),
      container: staging,
      viewport,
    });
    this.activeText = layer;
    let completed = false;
    try {
      await layer.render();
      completed = true;
    } catch (error) {
      if (!isCancellation(error) && !signal.aborted) throw error;
    } finally {
      if (this.activeText === layer) this.activeText = null;
    }
    if (!completed || signal.aborted) return;
    this.textLayerEl.style.setProperty('--total-scale-factor', String(viewport.scale));
    this.textLayerEl.style.setProperty('--scale-factor', String(viewport.scale));
    this.textLayerEl.replaceChildren(...Array.from(staging.childNodes));
  }

  private cancelActive(): void {
    this.activeRender?.cancel();
    this.activeRender = null;
    this.activeText?.cancel();
    this.activeText = null;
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
