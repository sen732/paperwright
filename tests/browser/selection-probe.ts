/**
 * Measures where a mouse drag really ends up. For a drag from a point inside one line to a point at a chosen vertical
 * offset, it reports which text lines the browser selected and which line the pointer was actually over, using the
 * rendered text spans' own boxes as the ground truth.
 */

import type { Page } from 'playwright';

export interface LineBox {
  index: number;
  text: string;
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export interface DragResult {
  /** Selected text exactly as the browser would copy it. */
  selected: string;
  /** Distinct text lines (by index) that contain any selected character. */
  selectedLines: number[];
  /** Line the pointer ended over, or the nearest line when it ended in a gap. */
  pointerLine: number | null;
  /** Whether the pointer ended inside some line's box (false: in a gap or margin). */
  pointerOverText: boolean;
  /** The line under the pointer, or the lines on either side of it when it is between lines. */
  neighbours: number[];
  /** Last selected line minus pointer line (positive: selection ran past the pointer). */
  overshoot: number;
}

/** Text spans of the active document's page, grouped into lines by their vertical position. */
export type Axis = 'y' | 'x';

/**
 * Text spans of the active document's page, grouped into lines. `axis` is the direction lines are stacked in on screen:
 * 'y' for upright text; 'x' for a page whose text runs vertically (a 90 or 270 degree page). In the result, `top` and
 * `bottom` always mean the extent across the stack direction (the line's own thickness) and `left`/`right` the extent
 * along the line.
 */
export async function lineBoxes(page: Page, pageNumber = 1, axis: Axis = 'y'): Promise<LineBox[]> {
  return page.evaluate(({ n, axis }) => {
    const layer = document.querySelector(`.pw-page-host:not([hidden]) .pw-page[data-page="${n}"] .textLayer`);
    if (!layer) return [];
    const spans = [...layer.querySelectorAll('span[role="presentation"], span')].filter((s) => (s.textContent ?? '').trim() !== '' && !s.querySelector('span'));
    const items = spans.map((s) => {
      const r = s.getBoundingClientRect();
      return axis === 'y'
        ? { text: s.textContent ?? '', top: r.top, bottom: r.bottom, left: r.left, right: r.right }
        : { text: s.textContent ?? '', top: r.left, bottom: r.right, left: r.top, right: r.bottom };
    });
    items.sort((a, b) => (a.top + a.bottom) / 2 - (b.top + b.bottom) / 2 || a.left - b.left);
    const lines: Array<{ text: string; top: number; bottom: number; left: number; right: number; mid: number }> = [];
    for (const it of items) {
      const mid = (it.top + it.bottom) / 2;
      const last = lines[lines.length - 1];
      if (last && Math.abs(mid - last.mid) < (last.bottom - last.top) * 0.4) {
        last.text += (last.text.endsWith(' ') || it.text.startsWith(' ') ? '' : ' ') + it.text;
        last.left = Math.min(last.left, it.left);
        last.right = Math.max(last.right, it.right);
        last.top = Math.min(last.top, it.top);
        last.bottom = Math.max(last.bottom, it.bottom);
      } else lines.push({ ...it, mid });
    }
    return lines.map((l, index) => ({ index, text: l.text, top: l.top, bottom: l.bottom, left: l.left, right: l.right }));
  }, { n: pageNumber, axis });
}

/** Drags from (x0,y0) to (x1,y1) in small steps (like a hand) and reports the selection. */
export async function dragSelect(
  page: Page,
  from: { x: number; y: number },
  to: { x: number; y: number },
  lines: LineBox[],
  steps = 12,
  axis: Axis = 'y',
): Promise<DragResult> {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps });
  const result = await measureSelection(page, to, lines, axis);
  await page.mouse.up();
  return result;
}

/** Measures the current selection against the line boxes. */
export async function measureSelection(page: Page, pointer: { x: number; y: number }, lines: LineBox[], axis: Axis = 'y'): Promise<DragResult> {
  const info = await page.evaluate(() => {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return { selected: '', rects: [] as Array<{ top: number; bottom: number; left: number; right: number }> };
    const range = sel.getRangeAt(0);
    const rects: Array<{ top: number; bottom: number; left: number; right: number }> = [];
    const root = range.commonAncestorContainer;
    const walker = document.createTreeWalker(root.nodeType === 1 ? root : (root.parentNode as Node), NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!range.intersectsNode(n)) continue;
      const r = document.createRange();
      r.selectNodeContents(n);
      const start = n === range.startContainer ? range.startOffset : 0;
      const end = n === range.endContainer ? range.endOffset : (n.textContent ?? '').length;
      if (end <= start) continue;
      r.setStart(n, start);
      r.setEnd(n, end);
      const box = r.getBoundingClientRect();
      if (box.height > 0) rects.push({ top: box.top, bottom: box.bottom, left: box.left, right: box.right });
    }
    return { selected: sel.toString(), rects };
  });
  const selectedLines = new Set<number>();
  for (const rect of info.rects) {
    const mid = axis === 'y' ? (rect.top + rect.bottom) / 2 : (rect.left + rect.right) / 2;
    const line = nearestLine(lines, mid);
    if (line !== null) selectedLines.add(line);
  }
  const across = axis === 'y' ? pointer.y : pointer.x;
  const over = lines.find((l) => across >= l.top && across <= l.bottom);
  const pointerLine = over ? over.index : nearestLine(lines, across);
  // The lines on either side of the pointer when it is between lines.
  const above = [...lines].filter((l) => l.bottom <= across).pop()?.index ?? null;
  const below = lines.find((l) => l.top >= across)?.index ?? null;
  const sorted = [...selectedLines].sort((a, b) => a - b);
  const last = sorted[sorted.length - 1] ?? -1;
  return {
    selected: info.selected,
    selectedLines: sorted,
    pointerLine,
    pointerOverText: Boolean(over),
    neighbours: over ? [over.index] : [above, below].filter((n): n is number => n !== null),
    overshoot: pointerLine === null ? 0 : last - pointerLine,
  };
}

function nearestLine(lines: LineBox[], y: number): number | null {
  let best: number | null = null;
  let bestDistance = Infinity;
  for (const l of lines) {
    const d = y < l.top ? l.top - y : y > l.bottom ? y - l.bottom : 0;
    if (d < bestDistance) {
      bestDistance = d;
      best = l.index;
    }
  }
  return best;
}
