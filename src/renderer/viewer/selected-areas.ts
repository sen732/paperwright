/** Where the text selected in the pages lies, for turning it into links. */

/** Areas of one page (1-based), in points on the page as displayed, from its top-left. */
export interface LinkArea {
  page: number;
  rects: Array<{ x: number; y: number; width: number; height: number }>;
}

/** The selected text, one box for each line, here still in fractions of the page's width and height; empty when no page text is selected. */
export function selectedTextAreas(root: HTMLElement | null): LinkArea[] {
  const selection = root?.ownerDocument.getSelection();
  const host = root?.querySelector<HTMLElement>('.pw-page-host:not([hidden])');
  if (!host || !selection || selection.isCollapsed) return [];
  const out: LinkArea[] = [];
  for (const page of host.querySelectorAll<HTMLElement>('.pw-page')) {
    const layer = page.querySelector('.textLayer');
    if (!layer || !selection.containsNode(layer, true)) continue;
    const box = page.getBoundingClientRect();
    const lines: Array<{ x0: number; y0: number; x1: number; y1: number }> = [];
    for (const span of layer.querySelectorAll('span')) {
      const node = span.firstChild;
      if (span.firstElementChild || node?.nodeType !== 3 || !(node.textContent ?? '').trim() || !selection.containsNode(node, true)) continue;
      const range = root!.ownerDocument.createRange();
      range.selectNodeContents(node);
      for (let i = 0; i < selection.rangeCount; i++) {
        const chosen = selection.getRangeAt(i);
        if (node === chosen.startContainer) range.setStart(node, chosen.startOffset);
        if (node === chosen.endContainer) range.setEnd(node, chosen.endOffset);
      }
      if (range.collapsed || range.toString().trim() === '') continue;
      for (const r of range.getClientRects()) {
        if (r.width < 1 || r.height < 1) continue;
        // pieces of one line become one box
        const same = lines.find((l) => Math.min(l.y1, r.bottom) - Math.max(l.y0, r.top) > 0.5 * Math.min(l.y1 - l.y0, r.height) && r.left - l.x1 < r.height * 1.5 && l.x0 - r.right < r.height * 1.5);
        if (same) Object.assign(same, { x0: Math.min(same.x0, r.left), y0: Math.min(same.y0, r.top), x1: Math.max(same.x1, r.right), y1: Math.max(same.y1, r.bottom) });
        else lines.push({ x0: r.left, y0: r.top, x1: r.right, y1: r.bottom });
      }
    }
    if (lines.length > 0) out.push({ page: Number(page.dataset.page), rects: lines.map((l) => ({ x: (l.x0 - box.left) / box.width, y: (l.y0 - box.top) / box.height, width: (l.x1 - l.x0) / box.width, height: (l.y1 - l.y0) / box.height })) });
  }
  return out;
}
