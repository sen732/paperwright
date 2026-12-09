/**
 * Keeps mouse text selection on the text the pointer is over.
 *
 * Why this exists: the text layer is a stack of absolutely positioned spans, one per text run, with empty space between
 * them (leading larger than the glyph box, margins, space between words, justified or centred lines). When a drag
 * ends over that empty space the pointer is over the text layer itself, not over any span, and the browser resolves
 * the selection end to the end of the layer's content, so the selection runs on, sometimes for many lines. The amount
 * depends on the layout, which is why it looked unpredictable.
 *
 * The fix is the one pdf.js's own viewer uses: every text layer ends with an inert `endOfContent` element (user-select
 * none). While a selection is being made in a layer (class `selecting`), CSS stretches that element over the whole
 * layer, so empty space resolves to "nothing to select here" instead of "the end of the page". Selection stays a real
 * DOM selection: clipboard, search, find and accessibility are unchanged.
 *
 * One guard serves a whole viewer through event delegation, so a long document does not carry a listener per page.
 */

const SELECTING = 'selecting';

export function createEndOfContent(doc: Document): HTMLDivElement {
  const end = doc.createElement('div');
  end.className = 'endOfContent';
  return end;
}

export class TextSelectionGuard {
  private readonly doc: Document;
  private readonly abort = new AbortController();
  private pointerDown = false;
  private pending: { x: number; y: number; target: EventTarget | null } | null = null;
  private frame = 0;

  constructor(
    private readonly root: HTMLElement,
    private readonly layerSelector = '.textLayer',
  ) {
    this.doc = root.ownerDocument;
    const { signal } = this.abort;
    root.addEventListener('pointerdown', (event) => this.onPointerDown(event), { signal, capture: true });
    this.doc.addEventListener('pointerup', () => this.finish(), { signal, capture: true });
    this.doc.addEventListener('pointercancel', () => this.finish(), { signal, capture: true });
    this.doc.defaultView?.addEventListener('blur', () => this.finish(), { signal });
    this.doc.addEventListener('keyup', () => (this.pointerDown ? undefined : this.reset()), { signal });
    this.doc.addEventListener('selectionchange', () => this.onSelectionChange(), { signal });
    this.doc.addEventListener('pointermove', (event) => this.onPointerMove(event), { signal, capture: true, passive: true });
  }

  destroy(): void {
    if (this.frame) this.doc.defaultView?.cancelAnimationFrame(this.frame);
    this.abort.abort();
    this.reset();
  }

  private onPointerDown(event: Event): void {
    this.pointerDown = true;
    const layer = (event.target as Element | null)?.closest?.(this.layerSelector);
    if (layer && this.root.contains(layer)) layer.classList.add(SELECTING);
  }

  private finish(): void {
    this.pointerDown = false;
    this.pending = null;
    this.reset();
  }

  /**
   * While dragging, when the pointer is over empty space (between lines, in a margin, past the end of a line) the
   * browser has no text under it and would leave the selection where it was. Move the selection's end to the text the
   * pointer is nearest to, as a text editor does: the line the pointer is level with, clamped to that line's start or
   * end. The selection is still the browser's own: only its end point is set.
   */
  private onPointerMove(event: PointerEvent): void {
    if (!this.pointerDown || (event.buttons & 1) === 0) return;
    const target = event.target as Element | null;
    if (target?.closest?.('span') && !target.classList.contains('endOfContent') && target.closest(this.layerSelector)) return; // over text: the browser resolves it exactly
    this.pending = { x: event.clientX, y: event.clientY, target };
    if (!this.frame) {
      const view = this.doc.defaultView;
      this.frame = view ? view.requestAnimationFrame(() => this.extendToPointer()) : 0;
    }
  }

  private extendToPointer(): void {
    this.frame = 0;
    const move = this.pending;
    this.pending = null;
    if (!move || !this.pointerDown) return;
    const selection = this.doc.getSelection();
    if (!selection || !selection.anchorNode || !this.layerOf(selection.anchorNode)) return;
    const layer = this.layerAtPoint(move.x, move.y, move.target);
    if (!layer) return;
    const spot = nearestTextPosition(layer, move.x, move.y, this.pageRect(layer));
    if (!spot) return;
    try {
      selection.extend(spot.node, spot.offset);
    } catch {
      /* the anchor moved out of the document (page replaced mid-drag): leave the selection as it is */
    }
  }

  private pageRect(layer: Element): DOMRect {
    return (layer.parentElement ?? layer).getBoundingClientRect();
  }

  /** The text layer the pointer belongs to: the one it is over, else the nearest page vertically (gutters between pages). */
  private layerAtPoint(x: number, y: number, target: EventTarget | null): Element | null {
    const over = (target as Element | null)?.closest?.(this.layerSelector);
    if (over && this.root.contains(over)) return over;
    const pages = Array.from(this.root.querySelectorAll(this.layerSelector)).map((l) => l.parentElement as Element);
    if (pages.length === 0) return null;
    let lo = 0;
    let hi = pages.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((pages[mid] as Element).getBoundingClientRect().bottom < y) lo = mid + 1;
      else hi = mid;
    }
    const candidates = [pages[lo], pages[lo - 1]].filter((p): p is Element => Boolean(p));
    let best: Element | null = null;
    let bestDistance = Infinity;
    for (const page of candidates) {
      const r = page.getBoundingClientRect();
      const d = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0;
      if (d < bestDistance) {
        bestDistance = d;
        best = page;
      }
    }
    void x;
    return best?.querySelector(this.layerSelector) ?? null;
  }

  private reset(): void {
    for (const layer of this.root.querySelectorAll(`${this.layerSelector}.${SELECTING}`)) layer.classList.remove(SELECTING);
  }

  /** Layers that contain any part of the selection get `selecting`; the rest do not. */
  private onSelectionChange(): void {
    const selection = this.doc.getSelection();
    // Only a drag needs the overlay. A finished selection, a caret, or a double-click must leave the text itself
    // clickable, so outside a drag nothing is marked.
    if (!this.pointerDown || !selection || selection.rangeCount === 0) {
      this.reset();
      return;
    }
    const active = new Set<Element>();
    for (let i = 0; i < selection.rangeCount; i++) {
      const range = selection.getRangeAt(i);
      const first = this.layerOf(range.startContainer);
      const last = this.layerOf(range.endContainer);
      if (first) active.add(first);
      if (last) active.add(last);
      // Layers between the two ends (a selection across several pages): walk the pages in between.
      const a = first?.parentElement;
      const b = last?.parentElement;
      if (a && b && a !== b && a.parentElement === b.parentElement) {
        let page: Element | null = a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? a : b;
        const stop = page === a ? b : a;
        for (page = page.nextElementSibling; page && page !== stop; page = page.nextElementSibling) {
          const layer = page.querySelector(this.layerSelector);
          if (layer) active.add(layer);
        }
      }
    }
    // Touch only what changes: a long document has a layer per page.
    for (const layer of this.root.querySelectorAll(`${this.layerSelector}.${SELECTING}`)) if (!active.has(layer)) layer.classList.remove(SELECTING);
    for (const layer of active) layer.classList.add(SELECTING);
  }

  private layerOf(node: Node): Element | null {
    const element = node.nodeType === 1 ? (node as Element) : node.parentElement;
    const layer = element?.closest?.(this.layerSelector) ?? null;
    return layer && this.root.contains(layer) ? layer : null;
  }
}

// -- geometry ---------------------------------------------------------------------------------------------------

interface TextSpot {
  node: Text;
  offset: number;
}

interface Piece {
  node: Text;
  rect: DOMRect;
  rtl: boolean;
}

/**
 * The text position nearest to a screen point in a text layer. Lines are the layer's text runs level with the point
 * across the direction lines are stacked in (vertical for upright pages, horizontal for pages turned 90 or 270
 * degrees); within the line the position is clamped to its first or last character, or found by character.
 */
export function nearestTextPosition(layer: Element, x: number, y: number, pageRect: DOMRect): TextSpot | null {
  const rotation = Number(layer.getAttribute('data-main-rotation') ?? 0) % 360;
  const sideways = rotation === 90 || rotation === 270;
  // `across`: position in the stacking direction. `along`: position in the reading direction.
  const across = (px: number, py: number): number => (sideways ? px : py);
  const along = (px: number, py: number): number => [px, py, -px, -py][(rotation / 90) | 0] as number;
  const acrossRange = (r: DOMRect): [number, number] => (sideways ? [r.left, r.right] : [r.top, r.bottom]);
  const alongRange = (r: DOMRect): [number, number] => {
    const lo = along(r.left, r.top);
    const hi = along(r.right, r.bottom);
    return lo <= hi ? [lo, hi] : [hi, lo];
  };

  const pieces: Piece[] = [];
  for (const span of layer.querySelectorAll('span')) {
    // Diagonal text (`pw-oblique`, a watermark) has a tilted box as large as the area it crosses: as a "line" it would claim
    // every point of that area and pull the selection onto the watermark's own text, so it is never a candidate here.
    if (span.firstElementChild || span.classList.contains('markedContent') || span.classList.contains('pw-oblique')) continue;
    const node = span.firstChild;
    if (!node || node.nodeType !== 3 || (node.textContent ?? '') === '') continue;
    const rect = span.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) continue;
    pieces.push({ node: node as Text, rect, rtl: (span as HTMLElement).dir === 'rtl' });
  }
  if (pieces.length === 0) return null;

  const p = across(x, y);
  const pAlong = along(x, y);
  // Position in the order lines are read (first line has the lowest value): down for upright pages, leftward for 90,
  // upward for 180, rightward for 270.
  const readOrder = (px: number, py: number): number => [py, -px, -py, px][(rotation / 90) | 0] as number;
  const pageA = readOrder(pageRect.left, pageRect.top);
  const pageB = readOrder(pageRect.right, pageRect.bottom);
  const pageFirst = Math.min(pageA, pageB);
  const pageLast = Math.max(pageA, pageB);
  const edge = (first: boolean): TextSpot => {
    // Before the first or after the last line of the page.
    const ordered = [...pieces].sort((a, b) => {
      const [ac] = acrossRange(a.rect);
      const [bc] = acrossRange(b.rect);
      // Lines in reading order, then runs along the line.
      const lineOrder = readOrder(sideways ? ac : 0, sideways ? 0 : ac) - readOrder(sideways ? bc : 0, sideways ? 0 : bc);
      return lineOrder || alongRange(a.rect)[0] - alongRange(b.rect)[0];
    });
    const piece = (first ? ordered[0] : ordered[ordered.length - 1]) as Piece;
    return { node: piece.node, offset: first ? 0 : (piece.node.textContent ?? '').length };
  };
  // Beyond the page (the gutter between pages): the start of the page's text before it, the end after it.
  const here = readOrder(x, y);
  if (here < pageFirst) return edge(true);
  if (here > pageLast) return edge(false);

  // The nearest line across the stack: the run whose extent contains the point, else the closest one.
  let best: Piece | null = null;
  let bestDistance = Infinity;
  let bestOffCentre = Infinity;
  for (const piece of pieces) {
    const [c0, c1] = acrossRange(piece.rect);
    const d = p < c0 ? c0 - p : p > c1 ? p - c1 : 0;
    const off = Math.abs(p - (c0 + c1) / 2);
    if (d < bestDistance - 0.01 || (Math.abs(d - bestDistance) <= 0.01 && off < bestOffCentre)) {
      best = piece;
      bestDistance = d;
      bestOffCentre = off;
    }
  }
  if (!best) return null;
  const [bc0, bc1] = acrossRange(best.rect);
  const thickness = Math.max(1, bc1 - bc0);
  const bestMid = (bc0 + bc1) / 2;
  const line = pieces
    .filter((piece) => {
      const [c0, c1] = acrossRange(piece.rect);
      return Math.abs((c0 + c1) / 2 - bestMid) <= thickness * 0.5;
    })
    .sort((a, b) => alongRange(a.rect)[0] - alongRange(b.rect)[0]);
  const first = line[0] as Piece;
  const last = line[line.length - 1] as Piece;
  // Orientation of reading along the screen axis: 180 and 270 read toward decreasing screen position; `along()`
  // already flips for that, so alongRange is always increasing in reading direction.
  if (pAlong <= alongRange(first.rect)[0]) return { node: first.node, offset: 0 };
  if (pAlong >= alongRange(last.rect)[1]) return { node: last.node, offset: (last.node.textContent ?? '').length };
  for (let i = 0; i < line.length; i++) {
    const piece = line[i] as Piece;
    const [a0, a1] = alongRange(piece.rect);
    if (pAlong >= a0 && pAlong <= a1) return { node: piece.node, offset: offsetAt(piece, pAlong, along) };
    const next = line[i + 1];
    if (next && pAlong > a1 && pAlong < alongRange(next.rect)[0]) {
      // In the gap between two runs on one line: the nearer end.
      return pAlong - a1 <= alongRange(next.rect)[0] - pAlong
        ? { node: piece.node, offset: (piece.node.textContent ?? '').length }
        : { node: next.node, offset: 0 };
    }
  }
  return edge(false);
}

/** Character offset in a run nearest to a position along the reading direction. */
function offsetAt(piece: Piece, pAlong: number, along: (x: number, y: number) => number): number {
  const text = piece.node.textContent ?? '';
  const n = text.length;
  if (piece.rtl || n <= 1) {
    const [a0, a1] = [along(piece.rect.left, piece.rect.top), along(piece.rect.right, piece.rect.bottom)].sort((a, b) => a - b) as [number, number];
    return pAlong - a0 < a1 - pAlong ? 0 : n;
  }
  const range = piece.node.ownerDocument.createRange();
  const midOf = (i: number): number => {
    range.setStart(piece.node, i);
    range.setEnd(piece.node, i + 1);
    const r = range.getBoundingClientRect();
    return (along(r.left, r.top) + along(r.right, r.bottom)) / 2;
  };
  // First character whose middle is beyond the point; characters are in increasing reading position.
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (midOf(mid) < pAlong) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
