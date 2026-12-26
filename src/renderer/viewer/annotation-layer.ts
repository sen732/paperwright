/**
 * The comment tools: over each rendered page a transparent layer takes drags and clicks and turns them into annotations.
 * Text markup (highlight, underline, strikethrough, squiggly) follows the lines of text under the drag; the note and the text box
 * ask for their text on the page; shapes, lines, arrows and freehand follow the pointer. Everything is measured in points on the
 * page as displayed, from its top-left, which is what the engine takes.
 */

import type { AnnotationKind, AnnotationSpec, StampArt, TextRunListing } from '../../engine/edit';

/** The tools: the comment kinds, plus 'redact': drag an area to mark it for permanent removal. */
export type ShapeTool = 'shape-square' | 'shape-circle' | 'shape-line' | 'shape-arrow' | 'shape-ink';
/** `shape-…` draws the same things as the comment kinds, but into the page itself; `link` marks text (or an area) to be linked. */
export type AnnotationTool = AnnotationKind | ShapeTool | 'redact' | 'field' | 'sign' | 'link';
export const isShapeTool = (t: AnnotationTool | null): t is ShapeTool => t !== null && t.startsWith('shape-');
export interface RedactionMark {
  page: number; // 1-based
  rect: { x: number; y: number; width: number; height: number };
}

export interface AnnotationStyle {
  color: { r: number; g: number; b: number };
  opacity: number;
  author: string;
  /** For shapes: the line's width in points and the colour inside squares and circles. */
  width?: number;
  fill?: { r: number; g: number; b: number } | null;
}

export interface AnnotationLayerOptions {
  host: HTMLElement;
  /** The text of pages (1-based), used to find the lines a text markup drag covers and the size of the page. */
  list(pages: number[], key: string): Promise<Array<{ page: number; listing: TextRunListing }>>;
  style(tool: AnnotationTool): AnnotationStyle;
  /** What the stamp tool places (a standard stamp, the reader's own wording or a picture); null when none is chosen. */
  stamp(): StampArt | null;
  create(page: number, spec: AnnotationSpec): void;
  /** A shape was drawn that belongs in the page itself. */
  draw(page: number, spec: AnnotationSpec): void;
  /** Text (one box a line) or an area was marked to become a link. */
  link(page: number, rects: Array<{ x: number; y: number; width: number; height: number }>): void;
  /** A redaction area was dragged (page is 1-based, rect in points on the displayed page). */
  mark(page: number, rect: { x: number; y: number; width: number; height: number }, tool: 'redact' | 'field' | 'sign'): void;
  note(message: string): void;
}

interface PageLayer {
  element: HTMLElement;
  key: string;
}
type Pt = { x: number; y: number };
const MARKUP: ReadonlySet<AnnotationKind> = new Set(['highlight', 'underline', 'strikeout', 'squiggly']);
const SVG = 'http://www.w3.org/2000/svg';
const CALLOUT_W = 180;
const CALLOUT_H = 50;

export class AnnotationLayer {
  private readonly layers = new Map<HTMLElement, PageLayer>();
  private readonly listings = new Map<string, TextRunListing>();
  private requested = new Set<string>();
  private tool: AnnotationTool | null = null;
  private generation = 0;
  private lastKey = '';
  private editor: HTMLElement | null = null;
  private busy = false;
  private marks: RedactionMark[] = [];

  constructor(private readonly options: AnnotationLayerOptions) {}

  sync(params: { tool: AnnotationTool | null; key: string; pages: number[]; rotated: boolean; busy: boolean }): void {
    const { tool, key, pages, rotated, busy } = params;
    this.busy = busy;
    if (tool === null || rotated) {
      this.clear();
      this.tool = null;
      return;
    }
    this.tool = tool;
    if (key !== this.lastKey) {
      this.listings.clear();
      this.requested.clear();
      this.closeEditor();
      // A layer from the previous state of the document must not take a gesture meant for the new one.
      for (const layer of this.layers.values()) layer.element.remove();
      this.layers.clear();
      this.lastKey = key;
      this.generation++;
    }
    const missing = pages.filter((p) => {
      const id = `${key}#${p}`;
      if (this.listings.has(id) || this.requested.has(id)) return false;
      this.requested.add(id);
      return true;
    });
    if (missing.length > 0) {
      const generation = this.generation;
      this.options
        .list(missing, key)
        .then((results) => {
          if (generation !== this.generation) return;
          for (const { page, listing } of results) this.listings.set(`${key}#${page + 1}`, listing);
          this.paint(key, pages, busy);
        })
        .catch(() => {
          for (const p of missing) this.requested.delete(`${key}#${p}`);
        });
    }
    this.paint(key, pages, busy);
  }

  destroy(): void {
    this.clear();
  }

  /** The areas marked for redaction, shown over the pages until they are applied or cleared. */
  setMarks(marks: RedactionMark[]): void {
    this.marks = marks;
    for (const layer of this.layers.values()) this.paintMarks(layer.element);
  }

  private paintMarks(layer: HTMLElement): void {
    const svg = layer.querySelector<SVGSVGElement>('.pw-redact-marks');
    const pageElement = layer.parentElement;
    if (!svg || !pageElement) return;
    const page = Number(layer.dataset.page);
    const r = pageElement.getBoundingClientRect();
    const first = this.listings.get(`${this.lastKey}#${page}`);
    svg.replaceChildren();
    if (!first || r.width === 0) return;
    const s = r.width / first.pageWidth;
    svg.setAttribute('viewBox', `0 0 ${r.width} ${r.height}`);
    for (const m of this.marks) {
      if (m.page !== page) continue;
      const el = layer.ownerDocument.createElementNS(SVG, 'rect');
      el.setAttribute('class', 'pw-redact-mark');
      el.setAttribute('x', String(m.rect.x * s));
      el.setAttribute('y', String(m.rect.y * s));
      el.setAttribute('width', String(m.rect.width * s));
      el.setAttribute('height', String(m.rect.height * s));
      svg.append(el);
    }
  }

  private paint(key: string, pages: number[], busy: boolean): void {
    if (this.tool === null || key !== this.lastKey) return;
    const host = this.options.host.querySelector<HTMLElement>('.pw-page-host:not([hidden])');
    if (!host) return;
    const wanted = new Set<HTMLElement>();
    for (const page of pages) {
      const element = host.querySelector<HTMLElement>(`.pw-page[data-page="${page}"]`);
      const listing = this.listings.get(`${key}#${page}`);
      if (!element || !listing) continue;
      wanted.add(element);
      const existing = this.layers.get(element);
      if (existing && existing.key === key && existing.element.isConnected) {
        existing.element.dataset.tool = this.tool;
        existing.element.classList.toggle('is-busy', busy);
        continue;
      }
      existing?.element.remove();
      this.layers.set(element, this.build(element, page, listing, key, busy));
    }
    for (const [element, layer] of this.layers) {
      if (!wanted.has(element) || !element.isConnected) {
        layer.element.remove();
        this.layers.delete(element);
      }
    }
  }

  private build(pageElement: HTMLElement, page: number, listing: TextRunListing, key: string, busy: boolean): PageLayer {
    const doc = pageElement.ownerDocument;
    const layer = doc.createElement('div');
    layer.className = 'pw-annotlayer';
    layer.dataset.page = String(page);
    layer.dataset.key = key; // which state of the document this layer belongs to (a layer from an older state is replaced, never reused)
    layer.dataset.tool = this.tool ?? '';
    layer.classList.toggle('is-busy', busy);
    const preview = doc.createElementNS(SVG, 'svg');
    preview.setAttribute('class', 'pw-annot-preview');
    layer.append(preview);
    const markSvg = doc.createElementNS(SVG, 'svg');
    markSvg.setAttribute('class', 'pw-redact-marks');
    layer.append(markSvg);

    let start: Pt | null = null;
    let points: Pt[] = [];
    const scaleOf = (): number => pageElement.getBoundingClientRect().width / listing.pageWidth;
    /** Pointer position in points on the page as displayed. */
    const at = (event: PointerEvent): Pt => {
      const r = pageElement.getBoundingClientRect();
      const s = r.width / listing.pageWidth;
      return { x: (event.clientX - r.left) / s, y: (event.clientY - r.top) / s };
    };
    const draw = (chosen: AnnotationTool, a: Pt, b: Pt, path: Pt[]): void => {
      const kind = chosen.replace('shape-', '') as AnnotationTool;
      const style = this.options.style(chosen);
      const r = pageElement.getBoundingClientRect();
      const s = scaleOf();
      preview.setAttribute('viewBox', `0 0 ${r.width} ${r.height}`);
      preview.replaceChildren();
      const { color, fill } = style;
      const css = `rgb(${Math.round(color.r * 255)}, ${Math.round(color.g * 255)}, ${Math.round(color.b * 255)})`;
      const add = (tag: string, attrs: Record<string, string>): void => {
        const el = doc.createElementNS(SVG, tag);
        for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
        el.setAttribute('stroke', css);
        el.setAttribute('fill', fill && (tag === 'rect' || tag === 'ellipse') ? `rgb(${Math.round(fill.r * 255)}, ${Math.round(fill.g * 255)}, ${Math.round(fill.b * 255)})` : 'none');
        el.setAttribute('stroke-width', String(style.width !== undefined ? style.width * s : 2));
        preview.append(el);
      };
      const x = Math.min(a.x, b.x) * s;
      const y = Math.min(a.y, b.y) * s;
      const w = Math.abs(a.x - b.x) * s;
      const h = Math.abs(a.y - b.y) * s;
      if (kind === 'ink') add('polyline', { points: path.map((p) => `${p.x * s},${p.y * s}`).join(' ') });
      else if (kind === 'callout') {
        add('line', { x1: String(a.x * s), y1: String(a.y * s), x2: String(b.x * s), y2: String(b.y * s) });
        add('rect', { x: String((b.x - CALLOUT_W / 2) * s), y: String((b.y - CALLOUT_H / 2) * s), width: String(CALLOUT_W * s), height: String(CALLOUT_H * s), 'stroke-dasharray': '4 3' });
      } else if (kind === 'line' || kind === 'arrow') add('line', { x1: String(a.x * s), y1: String(a.y * s), x2: String(b.x * s), y2: String(b.y * s) });
      else if (kind === 'circle') add('ellipse', { cx: String(x + w / 2), cy: String(y + h / 2), rx: String(w / 2), ry: String(h / 2) });
      else add('rect', { x: String(x), y: String(y), width: String(w), height: String(h), 'stroke-dasharray': kind === 'link' || MARKUP.has(kind as AnnotationKind) ? '4 3' : '0' });
    };

    layer.addEventListener('pointerdown', (event) => {
      if (this.tool === null || this.busy || event.button !== 0) return;
      if ((event.target as HTMLElement).closest('.pw-annot-editor')) return;
      this.closeEditor();
      event.preventDefault();
      layer.setPointerCapture(event.pointerId);
      start = at(event);
      points = [start];
    });
    layer.addEventListener('pointermove', (event) => {
      if (!start || this.tool === null) return;
      const here = at(event);
      if (this.tool === 'ink' || this.tool === 'shape-ink') points.push(here);
      else points = [start, here];
      draw(this.tool, start, here, points);
    });
    const finish = (event: PointerEvent): void => {
      if (!start || this.tool === null) return;
      const tool = this.tool;
      const a = start;
      const b = at(event);
      start = null;
      preview.replaceChildren();
      if (layer.hasPointerCapture(event.pointerId)) layer.releasePointerCapture(event.pointerId);
      const moved = Math.hypot(b.x - a.x, b.y - a.y) * scaleOf() >= 4;
      this.finishGesture(layer, pageElement, page, listing, tool, a, b, moved, tool === 'ink' || tool === 'shape-ink' ? points : [a, b]);
      points = [];
    };
    layer.addEventListener('pointerup', finish);
    layer.addEventListener('pointercancel', () => {
      start = null;
      points = [];
      preview.replaceChildren();
    });
    pageElement.append(layer);
    this.paintMarks(layer);
    return { element: layer, key };
  }

  private finishGesture(layer: HTMLElement, pageElement: HTMLElement, page: number, listing: TextRunListing, chosen: AnnotationTool, a: Pt, b: Pt, moved: boolean, path: Pt[]): void {
    const style = this.options.style(chosen);
    const tool = chosen.replace('shape-', '') as Exclude<AnnotationTool, ShapeTool>;
    const width = style.width ?? 2;
    const create = isShapeTool(chosen) ? this.options.draw : this.options.create;
    const common = { kind: tool as AnnotationKind, color: style.color, opacity: style.opacity, author: style.author, contents: '' };
    const box = { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) };
    if (tool === 'redact' || tool === 'field' || tool === 'sign') {
      if (!moved || box.width < 4 || box.height < 4) return this.options.note(tool === 'redact' ? 'Drag a box over what you want to remove.' : tool === 'sign' ? 'Drag a box where the signature goes.' : 'Drag a box where the field goes.');
      this.options.mark(page, box, tool);
      return;
    }
    if (tool === 'link') {
      const rects = moved ? markupRects(listing, a, b) : [];
      if (rects.length > 0) this.options.link(page, rects);
      else if (moved && box.width >= 4 && box.height >= 4) this.options.link(page, [box]);
      else this.options.note('Drag across the text (or over the area) that should open the link.');
      return;
    }
    if (MARKUP.has(tool)) {
      if (!moved) {
        this.options.note('Drag across the text you want to mark.');
        return;
      }
      const rects = markupRects(listing, a, b);
      if (rects.length === 0) {
        this.options.note('There is no text there to mark. Drag across some text.');
        return;
      }
      this.options.create(page, { ...common, rects });
      return;
    }
    switch (tool) {
      case 'note':
        this.ask(layer, pageElement, listing, { x: a.x, y: a.y, width: 20, height: 20 }, 'Comment', (text) => this.options.create(page, { ...common, contents: text, rects: [{ x: a.x, y: a.y, width: 20, height: 20 }] }), { x: a.x, y: a.y + 24 });
        return;
      case 'freetext': {
        const r = moved && box.width >= 20 && box.height >= 14 ? box : { x: a.x, y: a.y, width: 200, height: 50 };
        this.ask(layer, pageElement, listing, r, 'Text', (text) => this.options.create(page, { ...common, contents: text, rects: [r], fontSize: 12 }), { x: r.x, y: r.y }, true);
        return;
      }
      case 'stamp': {
        const art = this.options.stamp();
        if (!art) return this.options.note('Choose a stamp first.');
        const size = art.image ? { width: 140, height: 100 } : { width: 160, height: 60 };
        const r = moved && box.width >= 24 && box.height >= 14 ? box : { x: Math.max(0, a.x - size.width / 2), y: Math.max(0, a.y - size.height / 2), ...size };
        this.options.create(page, { ...common, rects: [r], stamp: art });
        return;
      }
      case 'callout': {
        if (!moved || Math.hypot(b.x - a.x, b.y - a.y) < 30) return this.options.note('Drag from the point you want to call out to where the text should go.');
        const r = { x: Math.max(0, Math.min(listing.pageWidth - CALLOUT_W, b.x - CALLOUT_W / 2)), y: Math.max(0, b.y - CALLOUT_H / 2), width: CALLOUT_W, height: CALLOUT_H };
        if (a.x > r.x - 4 && a.x < r.x + r.width + 4 && a.y > r.y - 4 && a.y < r.y + r.height + 4) return this.options.note('Drag further, so the text box does not cover the point you are calling out.');
        this.ask(layer, pageElement, listing, r, 'Text', (text) => this.options.create(page, { ...common, contents: text, rects: [r], points: [a], fontSize: 12, width: 1.5 }), { x: r.x, y: r.y }, true);
        return;
      }
      case 'square':
      case 'circle':
        if (!moved || box.width < 3 || box.height < 3) return this.options.note('Drag to draw the shape.');
        create(page, { ...common, rects: [box], width, ...(style.fill ? { fill: style.fill } : {}) });
        return;
      case 'line':
      case 'arrow':
        if (!moved) return this.options.note('Drag to draw the line.');
        create(page, { ...common, points: [a, b], width });
        return;
      case 'ink': {
        if (path.length < 2 || !moved) return;
        // Thin out the points: a point every couple of screen pixels is plenty.
        const thin = path.filter((p, i) => i === 0 || i === path.length - 1 || Math.hypot(p.x - (path[i - 1] as Pt).x, p.y - (path[i - 1] as Pt).y) * (pageElement.getBoundingClientRect().width / listing.pageWidth) >= 1.5);
        create(page, { ...common, strokes: [thin.length >= 2 ? thin : path], width });
        return;
      }
    }
  }

  /** A small text box on the page for the comment (or the text of a text box); Enter keeps it, Escape drops it. */
  private ask(layer: HTMLElement, pageElement: HTMLElement, listing: TextRunListing, where: { x: number; y: number; width: number; height: number }, label: string, done: (text: string) => void, at: Pt, fill = false): void {
    this.closeEditor();
    const doc = layer.ownerDocument;
    const s = pageElement.getBoundingClientRect().width / listing.pageWidth;
    const area = doc.createElement('textarea');
    area.className = 'pw-annot-editor';
    area.setAttribute('aria-label', label);
    area.placeholder = label === 'Comment' ? 'Type your comment, then press Enter' : 'Type the text, then press Enter';
    const st = area.style;
    st.left = `${at.x * s}px`;
    st.top = `${at.y * s}px`;
    st.width = `${(fill ? where.width : 220) * s}px`;
    st.height = `${(fill ? where.height : 64) * s}px`;
    if (fill) st.fontSize = `${12 * s}px`;
    let finished = false;
    const end = (keep: boolean): void => {
      if (finished) return;
      finished = true;
      const text = area.value.trim();
      this.closeEditor();
      if (keep && text.length > 0) done(text);
    };
    area.addEventListener('keydown', (event) => {
      event.stopPropagation();
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) (event.preventDefault(), end(true));
      else if (event.key === 'Escape') (event.preventDefault(), end(false));
    });
    area.addEventListener('blur', () => end(true));
    area.addEventListener('pointerdown', (event) => event.stopPropagation());
    layer.append(area);
    this.editor = area;
    area.focus({ preventScroll: true });
  }

  private closeEditor(): void {
    const e = this.editor;
    this.editor = null;
    e?.remove();
  }

  private clear(): void {
    this.closeEditor();
    for (const layer of this.layers.values()) layer.element.remove();
    this.layers.clear();
    this.lastKey = '';
    this.listings.clear();
    this.requested.clear();
    this.generation++;
  }
}

/** The part of each line of text that a drag from `a` to `b` covers (boxes in points on the displayed page). */
export function markupRects(listing: TextRunListing, a: Pt, b: Pt): Array<{ x: number; y: number; width: number; height: number }> {
  const top = a.y <= b.y ? a : b;
  const bottom = a.y <= b.y ? b : a;
  const covered = listing.lines
    .filter((l) => l.text.trim() !== '' && l.rect.width > 0)
    .filter((l) => {
      const overlap = Math.min(l.rect.y + l.rect.height, bottom.y) - Math.max(l.rect.y, top.y);
      // A drag no taller than a line (along the text) marks the line it touches; a taller one marks the lines it mostly covers.
      if (bottom.y === top.y) return overlap >= 0; // a perfectly level drag has no height to overlap with
      return overlap > 0 && (bottom.y - top.y < l.rect.height || overlap > 0.4 * l.rect.height);
    })
    .sort((p, q) => p.rect.y - q.rect.y || p.rect.x - q.rect.x);
  const out: Array<{ x: number; y: number; width: number; height: number }> = [];
  covered.forEach((l, i) => {
    const left = l.rect.x;
    const right = l.rect.x + l.rect.width;
    let x0 = left;
    let x1 = right;
    if (covered.length === 1) {
      x0 = Math.max(left, Math.min(a.x, b.x));
      x1 = Math.min(right, Math.max(a.x, b.x));
    } else if (i === 0) x0 = Math.max(left, top.x);
    else if (i === covered.length - 1) x1 = Math.min(right, bottom.x);
    if (x1 - x0 >= 1) out.push({ x: x0, y: l.rect.y, width: x1 - x0, height: l.rect.height });
  });
  return out;
}
