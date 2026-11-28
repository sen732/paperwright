/** Vertical page layout for the continuous-scroll viewer. Pure and unit-tested. */

import type { Size } from './geometry';

export interface PageLayout {
  /** Top offset of each page within the scroll content, in CSS px. */
  offsets: number[];
  /** Height of each page, in CSS px. */
  heights: number[];
  /** Width of each page, in CSS px. */
  widths: number[];
  totalHeight: number;
  maxWidth: number;
}

export interface LayoutOptions {
  gap: number;
  padding: number;
}

/** `pageSizes` are already rotated and expressed at scale 1. */
export function computeLayout(
  pageSizes: readonly Size[],
  scale: number,
  options: LayoutOptions,
): PageLayout {
  const offsets: number[] = [];
  const heights: number[] = [];
  const widths: number[] = [];
  let y = options.padding;
  let maxWidth = 0;
  pageSizes.forEach((size, index) => {
    const width = size.width * scale;
    const height = size.height * scale;
    offsets.push(y);
    heights.push(height);
    widths.push(width);
    maxWidth = Math.max(maxWidth, width);
    y += height + (index < pageSizes.length - 1 ? options.gap : 0);
  });
  return {
    offsets,
    heights,
    widths,
    totalHeight: y + options.padding,
    maxWidth,
  };
}

/**
 * The page the reader is "on" for a given scroll position: the last page whose
 * top edge is at or above `anchor` (scrollTop plus a fraction of the viewport).
 * Returns a 0-based index, or -1 for an empty layout.
 */
export function pageIndexAtOffset(layout: PageLayout, anchor: number): number {
  const { offsets } = layout;
  if (offsets.length === 0) return -1;
  let lo = 0;
  let hi = offsets.length - 1;
  let result = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const top = offsets[mid] ?? 0;
    if (top <= anchor) {
      result = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return result;
}

/** Scroll offset that brings a 0-based page index to the top (minus padding). */
export function scrollOffsetForPage(layout: PageLayout, index: number, padding: number): number {
  const top = layout.offsets[index];
  if (top === undefined) return 0;
  return Math.max(0, top - padding);
}

/** Indices of pages intersecting [viewTop - margin, viewBottom + margin]. */
export function visiblePageRange(
  layout: PageLayout,
  viewTop: number,
  viewHeight: number,
  margin: number,
): { first: number; last: number } | null {
  const n = layout.offsets.length;
  if (n === 0) return null;
  const top = viewTop - margin;
  const bottom = viewTop + viewHeight + margin;
  let first = -1;
  let last = -1;
  for (let i = 0; i < n; i++) {
    const pageTop = layout.offsets[i] ?? 0;
    const pageBottom = pageTop + (layout.heights[i] ?? 0);
    if (pageBottom >= top && pageTop <= bottom) {
      if (first === -1) first = i;
      last = i;
    } else if (first !== -1) {
      break;
    }
  }
  return first === -1 ? null : { first, last };
}
