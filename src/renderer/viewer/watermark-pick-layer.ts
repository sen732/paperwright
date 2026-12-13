/**
 * The "Remove watermark" mode: the reader points at a watermark and clicks it, as in a drawing program.
 *
 * Over each rendered page a transparent layer catches the pointer. Moving over the page outlines the object under the pointer
 * with its exact shape (turned text gets a turned outline). Clicking selects it; Shift or Ctrl+click adds or takes away
 * objects. When several objects lie under the click (a watermark over body text, a drawing group and what it draws), a small
 * list next to the pointer names each of them so the reader can choose. Selected objects keep a solid outline. Outlines are in
 * the page's own units (an SVG with the page as its view box), so they follow zoom. A preview of the page without the
 * selection can be laid over the page while the selection is being chosen.
 */

import type { MarkInfo, MarkListing } from '../../engine/edit';

export interface PickSelection {
  page: number;
  marks: MarkInfo[];
}

export interface WatermarkPickLayerOptions {
  host: HTMLElement;
  list(pages: number[], key: string): Promise<Array<{ page: number; listing: MarkListing }>>;
  /** Called whenever the selection changes (page numbers are 1-based). */
  onSelection(selection: PickSelection | null): void;
}

interface PageLayer {
  element: HTMLElement;
  svg: SVGSVGElement;
  key: string;
}

const SVG = 'http://www.w3.org/2000/svg';
export const MARK_KIND_TEXT: Record<MarkInfo['kind'], string> = { text: 'Text', image: 'Picture', 'inline-image': 'Picture', shape: 'Shape', form: 'Drawing group', annotation: 'Annotation' };

function inside(p: [number, number], poly: Array<[number, number]>, slack: number): boolean {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i]!;
    const [xj, yj] = poly[j]!;
    if (yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) c = !c;
  }
  if (c || slack <= 0) return c;
  // thin lines and small shapes get a little room around them, so they can be hit at all
  const xs = poly.map((q) => q[0]);
  const ys = poly.map((q) => q[1]);
  return p[0] >= Math.min(...xs) - slack && p[0] <= Math.max(...xs) + slack && p[1] >= Math.min(...ys) - slack && p[1] <= Math.max(...ys) + slack && (Math.max(...xs) - Math.min(...xs) < 2 * slack || Math.max(...ys) - Math.min(...ys) < 2 * slack);
}

/** Everything under a point, the one drawn last (on top) first. */
export function marksAt(marks: MarkInfo[], x: number, y: number, slack = 2): MarkInfo[] {
  return marks.filter((m) => inside([x, y], m.outline, m.kind === 'shape' ? slack : 0)).sort((a, b) => b.order - a.order || b.depth - a.depth);
}

/**
 * The object a click means: the topmost thing drawn, or, when it is the only thing a drawing group draws, that whole group
 * (removing the group takes its stored drawing out too).
 */
export function preferredMark(marks: MarkInfo[], hits: MarkInfo[]): MarkInfo | undefined {
  let m = hits.find((h) => h.kind !== 'form') ?? hits[0];
  while (m?.parent) {
    const parent = marks.find((x) => x.id === m!.parent);
    if (!parent || parent.inner !== 1) break;
    m = parent;
  }
  return m;
}

export class WatermarkPickLayer {
  private readonly layers = new Map<HTMLElement, PageLayer>();
  private readonly listings = new Map<string, MarkListing>();
  private readonly requested = new Set<string>();
  private on = false;
  private generation = 0;
  private lastKey = '';
  private busy = false;
  private selection: { page: number; ids: string[] } | null = null;
  private hover: { page: number; id: string } | null = null;
  private chooser: HTMLElement | null = null;
  private preview: { page: number; canvas: HTMLCanvasElement } | null = null;

  constructor(private readonly options: WatermarkPickLayerOptions) {}

  sync(params: { enabled: boolean; key: string; pages: number[]; rotated: boolean; busy: boolean }): void {
    const { enabled, key, pages, rotated, busy } = params;
    this.busy = busy;
    if (!enabled || rotated) {
      const had = this.selection !== null;
      this.clear();
      this.on = false;
      if (had) this.options.onSelection(null);
      return;
    }
    this.on = true;
    if (key !== this.lastKey) {
      const had = this.selection !== null;
      this.clearAll();
      this.lastKey = key;
      if (had) this.options.onSelection(null);
    }
    const missing: number[] = [];
    for (const page of pages) {
      const id = `${key}#${page}`;
      if (!this.listings.has(id) && !this.requested.has(id)) {
        missing.push(page);
        this.requested.add(id);
      }
    }
    if (missing.length > 0) {
      const generation = this.generation;
      this.options
        .list(missing, key)
        .then((results) => {
          if (generation !== this.generation) return;
          for (const { page, listing } of results) this.listings.set(`${key}#${page + 1}`, listing);
          this.paint(key, pages);
        })
        .catch(() => {
          for (const page of missing) this.requested.delete(`${key}#${page}`);
        });
    }
    this.paint(key, pages);
  }

  /** The listing of a rendered page (1-based), once it has arrived. */
  listing(page: number): MarkListing | undefined {
    return this.listings.get(`${this.lastKey}#${page}`);
  }

  clearSelection(): void {
    this.setSelection(null);
  }

  /** Selects one object by id on a page (1-based); with `add`, it is added to (or taken out of) the selection. */
  select(page: number, id: string, add = false): void {
    if (!add || !this.selection || this.selection.page !== page) {
      this.setSelection({ page, ids: [id] });
      return;
    }
    const ids = this.selection.ids.includes(id) ? this.selection.ids.filter((x) => x !== id) : [...this.selection.ids, id];
    this.setSelection(ids.length > 0 ? { page, ids } : null);
  }

  /** Lays a picture over a page (1-based) while the reader decides, or takes it away (null). */
  async showPreview(page: number | null, draw?: (canvas: HTMLCanvasElement, width: number) => Promise<void>): Promise<void> {
    this.preview?.canvas.remove();
    this.preview = null;
    if (page === null || !draw) return;
    const element = this.pageElement(page);
    if (!element) return;
    const canvas = element.ownerDocument.createElement('canvas');
    canvas.className = 'pw-wm-preview';
    canvas.dataset.testid = 'wm-live-preview';
    canvas.setAttribute('aria-label', `Preview of page ${page} after the removal`);
    const ratio = element.ownerDocument.defaultView?.devicePixelRatio ?? 1;
    const record = { page, canvas };
    this.preview = record;
    await draw(canvas, Math.max(50, Math.round(element.clientWidth * ratio)));
    if (this.preview !== record) return;
    const layer = this.layers.get(element);
    if (layer) element.insertBefore(canvas, layer.element);
    else element.append(canvas);
  }

  private pageElement(page: number): HTMLElement | null {
    const host = this.options.host.querySelector<HTMLElement>('.pw-page-host:not([hidden])');
    return host?.querySelector<HTMLElement>(`.pw-page[data-page="${page}"]`) ?? null;
  }

  private setSelection(next: { page: number; ids: string[] } | null): void {
    this.selection = next;
    this.closeChooser();
    this.redraw();
    if (!next) {
      this.options.onSelection(null);
      return;
    }
    const listing = this.listing(next.page);
    const marks = next.ids.map((id) => listing?.marks.find((m) => m.id === id)).filter((m): m is MarkInfo => m !== undefined);
    this.options.onSelection(marks.length > 0 ? { page: next.page, marks } : null);
  }

  private paint(key: string, pages: number[]): void {
    if (!this.on || key !== this.lastKey) return;
    const wanted = new Set<HTMLElement>();
    for (const page of pages) {
      const element = this.pageElement(page);
      const listing = this.listings.get(`${key}#${page}`);
      if (!element || !listing) continue;
      wanted.add(element);
      let layer = this.layers.get(element);
      if (layer && layer.key === key && layer.element.isConnected && layer.element.parentElement === element) continue;
      layer?.element.remove();
      layer = this.build(element, page, listing, key);
      this.layers.set(element, layer);
    }
    for (const [element, layer] of this.layers) {
      if (!wanted.has(element) || !element.isConnected) {
        layer.element.remove();
        this.layers.delete(element);
      }
    }
    this.redraw();
  }

  private build(pageElement: HTMLElement, page: number, listing: MarkListing, key: string): PageLayer {
    const doc = pageElement.ownerDocument;
    const layer = doc.createElement('div');
    layer.className = 'pw-wmlayer';
    layer.dataset.page = String(page);
    layer.dataset.testid = 'wm-pick-layer';
    layer.setAttribute('aria-label', `Page ${page}: click a watermark to select it`);
    const svg = doc.createElementNS(SVG, 'svg');
    svg.setAttribute('viewBox', `0 0 ${listing.pageWidth} ${listing.pageHeight}`);
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.classList.add('pw-wmsvg');
    layer.append(svg);
    if (listing.problem || listing.truncated) {
      const bar = doc.createElement('div');
      bar.className = 'pw-editlayer-problem';
      bar.textContent = listing.problem ? `Objects on this page cannot be selected: ${listing.problem}.` : 'This page has very many objects; only the first ones can be selected.';
      layer.append(bar);
    }
    const at = (event: MouseEvent): [number, number] => {
      const r = layer.getBoundingClientRect();
      return [((event.clientX - r.left) / Math.max(1, r.width)) * listing.pageWidth, ((event.clientY - r.top) / Math.max(1, r.height)) * listing.pageHeight];
    };
    layer.addEventListener('pointermove', (event) => {
      const [x, y] = at(event);
      const top = preferredMark(listing.marks, marksAt(listing.marks, x, y));
      const next = top ? { page, id: top.id } : null;
      if (next?.id !== this.hover?.id || next?.page !== this.hover?.page) {
        this.hover = next;
        layer.title = top ? `${MARK_KIND_TEXT[top.kind]}: ${top.label}` : '';
        layer.classList.toggle('is-over', top !== undefined);
        this.redraw();
      }
    });
    layer.addEventListener('pointerleave', () => {
      if (this.hover?.page === page) {
        this.hover = null;
        layer.classList.remove('is-over');
        this.redraw();
      }
    });
    layer.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      // keep the text layer from starting a selection underneath
      event.preventDefault();
    });
    layer.addEventListener('click', (event) => {
      if (event.button !== 0 || this.busy) return;
      event.stopPropagation();
      const [x, y] = at(event);
      const hits = marksAt(listing.marks, x, y);
      const add = event.shiftKey || event.ctrlKey || event.metaKey;
      const top = preferredMark(listing.marks, hits);
      if (!top) {
        if (!add) this.setSelection(null);
        return;
      }
      this.select(page, top.id, add);
      if (hits.length > 1) this.openChooser(layer, page, listing, hits, top.id, x, y, add);
    });
    pageElement.append(layer);
    return { element: layer, svg, key };
  }

  /** The list of everything under the click, to choose a different one than the one picked. */
  private openChooser(layer: HTMLElement, page: number, listing: MarkListing, hits: MarkInfo[], picked: string, x: number, y: number, add: boolean): void {
    this.closeChooser();
    const doc = layer.ownerDocument;
    const box = doc.createElement('div');
    box.className = 'pw-wm-stack';
    box.dataset.testid = 'wm-stack';
    box.setAttribute('role', 'group');
    box.setAttribute('aria-label', `${hits.length} objects here`);
    box.style.left = `${(x / listing.pageWidth) * 100}%`;
    box.style.top = `${(y / listing.pageHeight) * 100}%`;
    const title = doc.createElement('div');
    title.className = 'pw-wm-stack-title';
    title.textContent = `${hits.length} objects here: choose one`;
    box.append(title);
    let current = picked;
    for (const m of hits) {
      const b = doc.createElement('button');
      b.type = 'button';
      b.dataset.markId = m.id;
      const depth = m.depth > 0 ? ` (inside a drawing group${m.depth > 1 ? `, ${m.depth} levels down` : ''})` : '';
      b.textContent = `${MARK_KIND_TEXT[m.kind]}: ${m.label.length > 48 ? `${m.label.slice(0, 48)}…` : m.label}${depth}`;
      b.setAttribute('aria-pressed', String(m.id === picked));
      b.addEventListener('pointerdown', (e) => e.stopPropagation());
      b.addEventListener('pointerenter', () => {
        this.hover = { page, id: m.id };
        this.redraw();
      });
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        const sel = this.selection?.page === page ? this.selection.ids.filter((id) => id !== current) : [];
        current = m.id;
        const ids = add ? [...sel, m.id] : [m.id];
        this.selection = { page, ids: [...new Set(ids)] };
        for (const other of box.querySelectorAll('button')) other.setAttribute('aria-pressed', String(other.dataset.markId === m.id));
        this.redraw();
        const marks = this.selection.ids.map((id) => listing.marks.find((k) => k.id === id)).filter((k): k is MarkInfo => k !== undefined);
        this.options.onSelection({ page, marks });
      });
      box.append(b);
    }
    box.addEventListener('click', (e) => e.stopPropagation());
    layer.append(box);
    this.chooser = box;
  }

  private closeChooser(): void {
    this.chooser?.remove();
    this.chooser = null;
  }

  private redraw(): void {
    for (const [element, layer] of this.layers) {
      const page = Number(element.dataset.page);
      const listing = this.listings.get(`${this.lastKey}#${page}`);
      if (!listing) continue;
      const svg = layer.svg;
      while (svg.firstChild) svg.firstChild.remove();
      const draw = (m: MarkInfo, cls: string): void => {
        const poly = svg.ownerDocument.createElementNS(SVG, 'polygon');
        poly.setAttribute('points', m.outline.map((p) => `${p[0].toFixed(2)},${p[1].toFixed(2)}`).join(' '));
        poly.setAttribute('class', cls);
        poly.setAttribute('vector-effect', 'non-scaling-stroke');
        poly.dataset.markId = m.id;
        svg.append(poly);
      };
      const selected = this.selection?.page === page ? this.selection.ids : [];
      for (const id of selected) {
        const m = listing.marks.find((x) => x.id === id);
        if (m) draw(m, m.removable ? 'pw-wm-selected' : 'pw-wm-selected is-blocked');
      }
      if (this.hover?.page === page && !selected.includes(this.hover.id)) {
        const m = listing.marks.find((x) => x.id === this.hover!.id);
        if (m) draw(m, 'pw-wm-hover');
      }
    }
  }

  private clearAll(): void {
    for (const layer of this.layers.values()) layer.element.remove();
    this.layers.clear();
    this.listings.clear();
    this.requested.clear();
    this.selection = null;
    this.hover = null;
    this.closeChooser();
    this.preview?.canvas.remove();
    this.preview = null;
    this.generation++;
  }

  private clear(): void {
    this.clearAll();
    this.lastKey = '';
  }

  destroy(): void {
    this.clear();
  }
}
