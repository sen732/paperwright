/**
 * Page rendering: draws one PDF page onto a canvas with a given CSS scale,
 * view rotation and device-pixel ratio, and returns a cancellable handle.
 */

import type { PDFPageProxy, PageViewport } from 'pdfjs-dist';
import { classifyPdfError } from '../../shared/errors';
import { totalRotation, type Rotation } from '../../shared/geometry';
import { MAX_CANVAS_PIXELS, limitOutputScale } from '../../shared/zoom';

export interface RenderPageOptions {
  /** CSS scale (1 = 72 CSS px per inch of PDF). */
  scale: number;
  /** View-only rotation added to the page's own /Rotate. */
  viewRotation: Rotation;
  /** Device-pixel ratio for the backing store. Defaults to 1. */
  outputScale?: number;
  canvas: HTMLCanvasElement;
  maxCanvasPixels?: number;
  /** CSS colour painted behind the page. Defaults to opaque white. */
  background?: string;
}

export interface RenderedPage {
  cssWidth: number;
  cssHeight: number;
  pixelWidth: number;
  pixelHeight: number;
  outputScale: number;
  rotation: Rotation;
  /** The CSS-scale viewport, for aligning the text layer. */
  viewport: PageViewport;
}

export interface RenderHandle {
  promise: Promise<RenderedPage>;
  cancel(): void;
}

/** The CSS-scale viewport for a page under a view rotation. */
export function getPageViewport(
  page: PDFPageProxy,
  scale: number,
  viewRotation: Rotation,
): PageViewport {
  return page.getViewport({ scale, rotation: totalRotation(page.rotate, viewRotation) });
}

export function renderPage(page: PDFPageProxy, options: RenderPageOptions): RenderHandle {
  const { scale, viewRotation, canvas } = options;
  const viewport = getPageViewport(page, scale, viewRotation);
  const requestedOutput = options.outputScale ?? 1;
  const outputScale = limitOutputScale(
    { width: viewport.width / scale, height: viewport.height / scale },
    scale,
    requestedOutput,
    options.maxCanvasPixels ?? MAX_CANVAS_PIXELS,
  );

  const pixelWidth = Math.max(1, Math.floor(viewport.width * outputScale));
  const pixelHeight = Math.max(1, Math.floor(viewport.height * outputScale));
  canvas.width = pixelWidth;
  canvas.height = pixelHeight;
  if ('style' in canvas && canvas.style) {
    canvas.style.width = `${viewport.width}px`;
    canvas.style.height = `${viewport.height}px`;
  }

  const task = page.render({
    canvas,
    viewport,
    transform: outputScale === 1 ? undefined : [outputScale, 0, 0, outputScale, 0, 0],
    background: options.background ?? 'rgb(255, 255, 255)',
  });

  const promise = task.promise.then(
    (): RenderedPage => ({
      cssWidth: viewport.width,
      cssHeight: viewport.height,
      pixelWidth,
      pixelHeight,
      outputScale,
      rotation: totalRotation(page.rotate, viewRotation),
      viewport,
    }),
    (error: unknown) => {
      throw classifyPdfError(error);
    },
  );

  return {
    promise,
    cancel: () => {
      task.cancel();
    },
  };
}
