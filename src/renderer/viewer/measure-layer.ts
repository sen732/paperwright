/**
 * The measuring tools: over each rendered page a transparent layer takes clicks. Distance and Calibrate take two clicks; Perimeter
 * and Area take a click for each corner and finish with a double-click or Enter (an area also finishes by clicking its first
 * point). While the pointer moves the value so far is shown next to it, computed by the same code that writes the measurement.
 * Backspace takes back the last point, Escape drops the whole measurement, Shift keeps the next side at a multiple of 45 degrees.
 * Points are in points on the page as displayed, from its top-left.
 */

import { UNITS_PER_INCH, computeMeasure, type MeasureKind, type MeasureScale } from '../../engine/edit';

export type MeasureTool = MeasureKind | 'calibrate';
type Pt = { x: number; y: number };
const SVG = 'http://www.w3.org/2000/svg';

export interface MeasureLayerOptions {
  host: HTMLElement;
  /** The size of a page as displayed, in points. */
  pageSize(page: number): Promise<{ width: number; height: number; userUnit: number } | null>;
  /** The scale the live value is shown in, and the digits. */
  scale(): { scale: MeasureScale; decimals: number };
  commit(page: number, kind: MeasureKind, points: Pt[]): void;
  calibrate(page: number, points: [Pt, Pt]): void;
  note(message: string): void;
}

interface SyncParams {
  tool: MeasureTool | null;
  key: string;
  pages: number[];
  rotated: boolean;
  busy: boolean;
}

interface PageLayer {
  element: HTMLElement;
  svg: SVGSVGElement;
  width: number;
  height: number;
  userUnit: number;
}

export class MeasureLayer {
  private readonly layers = new Map<HTMLElement, PageLayer>();
  private readonly sizes = new Map<string, { width: number; height: number; userUnit: number }>();
  private tool: MeasureTool | null = null;
  private lastKey = '';
  private busy = false;
  private generation = 0;
  /** The newest state the application asked for: a page size that arrives later is applied to it, never to an older one. */
  private latest: SyncParams | null = null;
  private drawing: { page: number; points: Pt[]; cursor: Pt | null; layer: PageLayer } | null = null;
  private readonly onKey = (event: KeyboardEvent): void => this.key(event);

  constructor(private readonly options: MeasureLayerOptions) {}

  sync(params: SyncParams): void {
    this.latest = params;
    this.busy = params.busy;
    if (params.tool === null || params.rotated) {
      this.clear();
      return;
    }
    if (params.tool !== this.tool || params.key !== this.lastKey) {
      // what is being drawn belongs to the old state; the layers over the pages stay (a click must never fall through between a
      // change and the rebuilding of the layer) and are replaced only when a page turns out to have a different size
      this.drawing?.layer.svg.replaceChildren();
      this.drawing = null;
      this.generation++;
    }
    if (params.key !== this.lastKey) this.sizes.clear();
    this.tool = params.tool;
    this.lastKey = params.key;
    window.addEventListener('keydown', this.onKey, true);
    const generation = this.generation;
    const host = this.options.host.querySelector<HTMLElement>('.pw-page-host:not([hidden])');
    if (!host) return;
    const wanted = new Set<HTMLElement>();
    for (const page of params.pages) {
      const element = host.querySelector<HTMLElement>(`.pw-page[data-page="${page}"]`);
      if (!element) continue;
      wanted.add(element);
      const size = this.sizes.get(`${params.key}#${page}`);
      if (!size) {
        void this.options.pageSize(page).then((s) => {
          if (!s || generation !== this.generation) return;
          this.sizes.set(`${params.key}#${page}`, s);
          // Not `params`: by now the reader may have scrolled to other pages or an edit may have finished. Re-applying the old
          // page list removed the layer of a page shown since (Windows acceptance: measuring on page 1, then going straight to
          // page 2, left page 2 with no layer, so clicks there did nothing until something else changed).
          if (this.latest) this.sync(this.latest);
        });
        continue;
      }
      const existing = this.layers.get(element);
      if (existing && existing.element.isConnected && existing.width === size.width && existing.height === size.height && existing.userUnit === size.userUnit) {
        existing.element.classList.toggle('is-busy', params.busy);
        existing.element.dataset.tool = params.tool;
        continue;
      }
      existing?.element.remove();
      this.layers.set(element, this.build(element, page, size));
    }
    for (const [element, layer] of this.layers) {
      if (!wanted.has(element) || !element.isConnected) {
        layer.element.remove();
        this.layers.delete(element);
      }
    }
  }

  destroy(): void {
    this.clear();
  }

  /** Drops a measurement that is being drawn. */
  cancel(): void {
    this.drawing?.layer.svg.replaceChildren();
    this.drawing = null;
  }

  private clear(): void {
    window.removeEventListener('keydown', this.onKey, true);
    for (const layer of this.layers.values()) layer.element.remove();
    this.layers.clear();
    this.drawing = null;
    this.tool = null;
    this.lastKey = '';
    this.latest = null;
    this.generation++;
  }

  private key(event: KeyboardEvent): void {
    if (!this.drawing || this.tool === null) return;
    const target = event.target as HTMLElement | null;
    if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.cancel();
    } else if (event.key === 'Backspace') {
      event.preventDefault();
      this.drawing.points.pop();
      if (this.drawing.points.length === 0) this.cancel();
      else this.paint();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      this.finish();
    }
  }

  private build(pageElement: HTMLElement, page: number, size: { width: number; height: number; userUnit: number }): PageLayer {
    const doc = pageElement.ownerDocument;
    const element = doc.createElement('div');
    element.className = 'pw-annotlayer pw-measurelayer';
    element.dataset.page = String(page);
    element.dataset.tool = this.tool ?? '';
    element.classList.toggle('is-busy', this.busy);
    const svg = doc.createElementNS(SVG, 'svg');
    svg.setAttribute('class', 'pw-annot-preview');
    element.append(svg);
    const layer: PageLayer = { element, svg, width: size.width, height: size.height, userUnit: size.userUnit };
    const at = (event: PointerEvent | MouseEvent, constrain: boolean): Pt => {
      const r = pageElement.getBoundingClientRect();
      const s = r.width / size.width;
      let p = { x: (event.clientX - r.left) / s, y: (event.clientY - r.top) / s };
      const prev = this.drawing?.points[this.drawing.points.length - 1];
      if (constrain && prev) {
        const dx = p.x - prev.x;
        const dy = p.y - prev.y;
        const len = Math.hypot(dx, dy);
        const angle = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
        p = { x: prev.x + len * Math.cos(angle), y: prev.y + len * Math.sin(angle) };
      }
      return p;
    };
    element.addEventListener('pointermove', (event) => {
      if (!this.drawing || this.drawing.layer !== layer) return;
      this.drawing.cursor = at(event, event.shiftKey);
      this.paint();
    });
    element.addEventListener('click', (event) => {
      if (this.tool === null || this.busy || event.button !== 0) return;
      const p = at(event, event.shiftKey);
      if (!this.drawing || this.drawing.layer !== layer) this.drawing = { page, points: [], cursor: null, layer };
      const d = this.drawing;
      if (event.detail >= 2) {
        // the second click of a double-click ends the shape; it adds no point of its own
        this.finish();
        return;
      }
      const s = pageElement.getBoundingClientRect().width / size.width;
      const first = d.points[0];
      if (this.tool === 'area' && first && d.points.length >= 3 && Math.hypot(p.x - first.x, p.y - first.y) * s < 8) {
        this.finish();
        return;
      }
      d.points.push(p);
      d.cursor = p;
      if ((this.tool === 'distance' || this.tool === 'calibrate') && d.points.length === 2) this.finish();
      else this.paint();
    });
    pageElement.append(element);
    return layer;
  }

  private finish(): void {
    const d = this.drawing;
    const tool = this.tool;
    if (!d || tool === null) return;
    const points = d.points.filter((p, i) => i === 0 || Math.hypot(p.x - (d.points[i - 1] as Pt).x, p.y - (d.points[i - 1] as Pt).y) > 0.5);
    this.cancel();
    if (tool === 'calibrate') {
      if (points.length < 2) return this.options.note('Click the two ends of a length you know.');
      return this.options.calibrate(d.page, [points[0] as Pt, points[points.length - 1] as Pt]);
    }
    const need = tool === 'area' ? 3 : 2;
    if (points.length < need) return this.options.note(tool === 'area' ? 'An area needs at least three corners.' : 'Click at least two points.');
    this.options.commit(d.page, tool, tool === 'distance' ? [points[0] as Pt, points[1] as Pt] : points);
  }

  private paint(): void {
    const d = this.drawing;
    const tool = this.tool;
    if (!d || tool === null) return;
    const { svg, width, height } = d.layer;
    const pageElement = d.layer.element.parentElement;
    const r = pageElement?.getBoundingClientRect();
    if (!r) return;
    const s = r.width / width;
    svg.setAttribute('viewBox', `0 0 ${r.width} ${r.height}`);
    svg.replaceChildren();
    const doc = svg.ownerDocument;
    const add = (tag: string, attrs: Record<string, string>, text?: string): void => {
      const el = doc.createElementNS(SVG, tag);
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
      if (text !== undefined) el.textContent = text;
      svg.append(el);
    };
    const pts = [...d.points, ...(d.cursor && (d.points.length === 0 || d.cursor !== d.points[d.points.length - 1]) ? [d.cursor] : [])];
    const closed = tool === 'area' && pts.length >= 3;
    const line = pts.map((p) => `${p.x * s},${p.y * s}`).join(' ');
    if (closed) add('polygon', { points: line, fill: 'rgba(255,0,0,0.12)', stroke: 'rgb(255,0,0)', 'stroke-width': '2' });
    else if (pts.length >= 2) add('polyline', { points: line, fill: 'none', stroke: 'rgb(255,0,0)', 'stroke-width': '2' });
    for (const p of d.points) add('circle', { cx: String(p.x * s), cy: String(p.y * s), r: '3.5', fill: 'rgb(255,0,0)' });
    // the value so far, next to the pointer
    const cursor = d.cursor ?? d.points[d.points.length - 1];
    if (!cursor || pts.length < 2) return;
    const { scale, decimals } = this.options.scale();
    const effective = tool === 'calibrate' ? { unit: 'pt' as const, unitsPerPoint: 1 } : scale.paper ? { unit: scale.unit, unitsPerPoint: (UNITS_PER_INCH[scale.unit] / 72) * d.layer.userUnit } : scale;
    let text = '';
    try {
      text = tool === 'calibrate' ? `${computeMeasure('distance', [pts[0] as Pt, pts[pts.length - 1] as Pt], effective, 1).text} on the page` : computeMeasure(tool, tool === 'distance' ? [pts[0] as Pt, pts[pts.length - 1] as Pt] : pts, effective, decimals).text;
    } catch {
      text = '';
    }
    if (text) {
      add('rect', { x: String(cursor.x * s + 10), y: String(cursor.y * s + 8), width: String(text.length * 7 + 10), height: '20', rx: '3', fill: 'white', stroke: 'rgb(255,0,0)' });
      add('text', { x: String(cursor.x * s + 15), y: String(cursor.y * s + 22), 'font-size': '12', fill: 'black', 'data-testid': 'measure-live' }, text);
    }
  }
}
