/** Pure zoom and scale calculations for the viewer. */

import type { Size } from './geometry';

export const MIN_ZOOM = 0.1;
export const MAX_ZOOM = 8;
export const DEFAULT_ZOOM = 1;

/** Preset zoom steps used by zoom in / zoom out. */
export const ZOOM_STEPS: readonly number[] = [
  0.1, 0.25, 0.33, 0.5, 0.67, 0.75, 1, 1.25, 1.5, 2, 3, 4, 6, 8,
];

export type ZoomMode = 'custom' | 'fit-width' | 'fit-page';

const EPSILON = 1e-6;

export function clampZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return DEFAULT_ZOOM;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
}

/** Next preset strictly larger than `current`, or the maximum. */
export function zoomIn(current: number): number {
  const next = ZOOM_STEPS.find((step) => step > current + EPSILON);
  return clampZoom(next ?? MAX_ZOOM);
}

/** Next preset strictly smaller than `current`, or the minimum. */
export function zoomOut(current: number): number {
  for (let i = ZOOM_STEPS.length - 1; i >= 0; i--) {
    const step = ZOOM_STEPS[i];
    if (step !== undefined && step < current - EPSILON) return clampZoom(step);
  }
  return MIN_ZOOM;
}

export interface Container {
  width: number;
  height: number;
}

export interface FitOptions {
  /** Padding (px) reserved on every side of the page inside the container. */
  padding?: number;
}

/** Scale at which the page fills the container width. */
export function fitWidthScale(container: Container, page: Size, options: FitOptions = {}): number {
  const padding = options.padding ?? 16;
  const available = container.width - padding * 2;
  if (available <= 0 || page.width <= 0) return DEFAULT_ZOOM;
  return clampZoom(available / page.width);
}

/** Scale at which the entire page is visible inside the container. */
export function fitPageScale(container: Container, page: Size, options: FitOptions = {}): number {
  const padding = options.padding ?? 16;
  const availableW = container.width - padding * 2;
  const availableH = container.height - padding * 2;
  if (availableW <= 0 || availableH <= 0 || page.width <= 0 || page.height <= 0) {
    return DEFAULT_ZOOM;
  }
  return clampZoom(Math.min(availableW / page.width, availableH / page.height));
}

/** Resolves the effective scale for a zoom mode. `page` is the already-rotated page size. */
export function resolveScale(
  mode: ZoomMode,
  customZoom: number,
  container: Container,
  page: Size,
  options: FitOptions = {},
): number {
  switch (mode) {
    case 'custom':
      return clampZoom(customZoom);
    case 'fit-width':
      return fitWidthScale(container, page, options);
    case 'fit-page':
      return fitPageScale(container, page, options);
  }
}

export function formatZoomPercent(scale: number): string {
  return `${Math.round(scale * 100)}%`;
}

/**
 * Largest backing-store scale that keeps a canvas within `maxPixels`. Rendering
 * at a high zoom on a high-DPI display can otherwise request a canvas larger
 * than the browser can allocate. Returns `outputScale` unchanged when it fits.
 */
export function limitOutputScale(
  page: Size,
  cssScale: number,
  outputScale: number,
  maxPixels: number,
): number {
  const cssPixels = page.width * cssScale * (page.height * cssScale);
  if (cssPixels <= 0) return outputScale;
  const requested = cssPixels * outputScale * outputScale;
  if (requested <= maxPixels) return outputScale;
  return Math.max(Math.sqrt(maxPixels / cssPixels), 0.1);
}

/** Default cap for a single canvas backing store, in pixels. */
export const MAX_CANVAS_PIXELS = 64 * 1024 * 1024;
