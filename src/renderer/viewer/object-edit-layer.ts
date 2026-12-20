/**
 * The "Edit objects" mode: over each rendered page a transparent layer holds a box for every picture and shape the page
 * draws. Click selects one (the smallest under the pointer); drag moves it, the corner handles resize it, Delete removes
 * it, and for a picture a Replace button swaps the image. Boxes are in percentages of the page, so they follow zoom.
 */

import type { ObjectInfo, ObjectListing } from '../../engine/edit';

export type ObjectCommand =
  | { type: 'place'; rect: { x: number; y: number; width: number; height: number } }
  | { type: 'rotate'; degrees: number }
  | { type: 'delete' }
  | { type: 'replace-image'; bytes: Uint8Array };

export interface ObjectEditLayerOptions {
  host: HTMLElement;
  list(pages: number[], key: string): Promise<Array<{ page: number; listing: ObjectListing }>>;
  commit(page: number, object: ObjectInfo, command: ObjectCommand): void;
  note(message: string): void;
  /** Asks for the crop of a picture (opens a dialog). */
  cropPicture?(page: number, object: ObjectInfo): void;
}

interface PageLayer {
  element: HTMLElement;
  key: string;
}

const pct = (n: number, of: number): string => `${((n / of) * 100).toFixed(4)}%`;
const KIND_LABEL: Record<ObjectInfo['kind'], string> = { image: 'Picture', 'inline-image': 'Picture', form: 'Group of drawing', path: 'Shape' };
const MIN_SIZE = 4;

export class ObjectEditLayer {
  private readonly layers = new Map<HTMLElement, PageLayer>();
  private readonly listings = new Map<string, ObjectListing>();
  private requested = new Set<string>();
  private on = false;
  private generation = 0;
  private lastKey = '';
  private selected: { page: number; id: string } | null = null;
  /** After a move or resize the object has a new id: find it again by where it was put, so it stays selected. */
  private reselect: { page: number; rect: ObjectInfo['rect'] } | null = null;

  constructor(private readonly options: ObjectEditLayerOptions) {}

  sync(params: { enabled: boolean; key: string; pages: number[]; rotated: boolean; busy: boolean }): void {
    const { enabled, key, pages, rotated, busy } = params;
    if (!enabled || rotated) {
      this.clear();
      this.on = false;
      return;
    }
    this.on = true;
    if (key !== this.lastKey) {
      this.listings.clear();
      this.requested.clear();
      this.selected = null;
      this.lastKey = key;
      this.generation++;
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
          this.paint(key, pages, busy);
        })
        .catch(() => {
          for (const page of missing) this.requested.delete(`${key}#${page}`);
        });
    }
    this.paint(key, pages, busy);
  }

  private paint(key: string, pages: number[], busy: boolean): void {
    if (!this.on || key !== this.lastKey) return;
    const host = this.options.host.querySelector<HTMLElement>('.pw-page-host:not([hidden])');
    if (!host) return;
    const wanted = new Set<HTMLElement>();
    for (const page of pages) {
      const element = host.querySelector<HTMLElement>(`.pw-page[data-page="${page}"]`);
      const listing = this.listings.get(`${key}#${page}`);
      if (!element || !listing) continue;
      wanted.add(element);
      let layer = this.layers.get(element);
      if (layer && layer.key === key && layer.element.isConnected) continue;
      layer?.element.remove();
      layer = this.build(element, page, listing, key, busy);
      this.layers.set(element, layer);
    }
    for (const [element, layer] of this.layers) {
      if (!wanted.has(element) || !element.isConnected) {
        layer.element.remove();
        this.layers.delete(element);
      }
    }
  }

  private build(pageElement: HTMLElement, page: number, listing: ObjectListing, key: string, busy: boolean): PageLayer {
    const doc = pageElement.ownerDocument;
    const layer = doc.createElement('div');
    layer.className = 'pw-objlayer';
    layer.dataset.page = String(page);
    if (listing.problem || listing.truncated) {
      const bar = doc.createElement('div');
      bar.className = 'pw-editlayer-problem';
      bar.textContent = listing.problem ? `Objects on this page cannot be edited: ${listing.problem}.` : 'This page has very many objects; only the first ones can be edited.';
      layer.append(bar);
    }
    // Larger first, so that smaller objects sit on top and can be picked.
    const ordered = [...listing.objects].sort((a, b) => b.rect.width * b.rect.height - a.rect.width * a.rect.height);
    const boxes = new Map<string, HTMLElement>();
    const select = (id: string | null): void => {
      this.selected = id === null ? null : { page, id };
      for (const [boxId, box] of boxes) box.classList.toggle('is-selected', boxId === id);
      layer.querySelector('.pw-objbar')?.remove();
      const info = id === null ? undefined : listing.objects.find((o) => o.id === id);
      if (info) this.addBar(layer, pageElement, page, listing, info, boxes.get(info.id) as HTMLElement, busy);
    };
    for (const object of ordered) {
      const box = doc.createElement('div');
      box.className = 'pw-objbox';
      box.dataset.objectId = object.id;
      box.dataset.kind = object.kind;
      this.place(box, object.rect, listing);
      box.title = `${KIND_LABEL[object.kind]}: click to select, drag to move`;
      box.setAttribute('aria-label', KIND_LABEL[object.kind]);
      box.tabIndex = 0;
      box.addEventListener('pointerdown', (event) => {
        if (event.button !== 0 || busy) return;
        event.preventDefault();
        event.stopPropagation();
        box.focus();
        select(object.id);
        this.drag(event, 'move', box, pageElement, page, listing, object);
      });
      box.addEventListener('keydown', (event) => {
        if (busy) return;
        if (event.key === 'Delete' || event.key === 'Backspace') {
          event.preventDefault();
          event.stopPropagation();
          this.options.commit(page, object, { type: 'delete' });
        } else if (event.key === 'Escape') {
          event.stopPropagation();
          select(null);
        }
      });
      boxes.set(object.id, box);
      layer.append(box);
    }
    pageElement.append(layer);
    if (this.reselect && this.reselect.page === page) {
      const want = this.reselect.rect;
      const dist = (o: ObjectInfo): number => Math.abs(o.rect.x - want.x) + Math.abs(o.rect.y - want.y) + Math.abs(o.rect.width - want.width) + Math.abs(o.rect.height - want.height);
      const best = [...listing.objects].sort((a, b) => dist(a) - dist(b))[0];
      this.reselect = null;
      if (best && dist(best) < 2) select(best.id);
    } else if (this.selected && this.selected.page === page && boxes.has(this.selected.id)) select(this.selected.id);
    return { element: layer, key };
  }

  private place(el: HTMLElement, rect: ObjectInfo['rect'], listing: ObjectListing): void {
    el.style.left = pct(rect.x, listing.pageWidth);
    el.style.top = pct(rect.y, listing.pageHeight);
    el.style.width = pct(rect.width, listing.pageWidth);
    el.style.height = pct(rect.height, listing.pageHeight);
  }

  private addBar(layer: HTMLElement, pageElement: HTMLElement, page: number, listing: ObjectListing, object: ObjectInfo, box: HTMLElement, busy: boolean): void {
    const doc = layer.ownerDocument;
    const bar = doc.createElement('div');
    bar.className = 'pw-objbar';
    bar.style.left = box.style.left;
    bar.style.top = `calc(${box.style.top} + ${box.style.height})`;
    const mk = (label: string, onClick: () => void): HTMLButtonElement => {
      const b = doc.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.disabled = busy;
      b.addEventListener('pointerdown', (e) => e.stopPropagation());
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        onClick();
      });
      bar.append(b);
      return b;
    };
    mk('Delete', () => this.options.commit(page, object, { type: 'delete' }));
    const turn = (degrees: number): void => {
      const r = object.rect;
      const swap = Math.abs(degrees) === 90;
      const cx = r.x + r.width / 2;
      const cy = r.y + r.height / 2;
      const w = swap ? r.height : r.width;
      const h = swap ? r.width : r.height;
      this.reselect = { page, rect: { x: cx - w / 2, y: cy - h / 2, width: w, height: h } };
      this.options.commit(page, object, { type: 'rotate', degrees });
    };
    mk('Rotate ⟲', () => turn(-90)).setAttribute('data-action', 'rotate-left');
    mk('Rotate ⟳', () => turn(90)).setAttribute('data-action', 'rotate-right');
    if (object.kind === 'image' && this.options.cropPicture) mk('Crop…', () => this.options.cropPicture?.(page, object)).setAttribute('data-action', 'crop');
    if (object.kind === 'image') {
      mk('Replace image…', () => {
        const input = doc.createElement('input');
        input.type = 'file';
        input.accept = 'image/png,image/jpeg';
        input.addEventListener('change', () => {
          const file = input.files?.[0];
          if (!file) return;
          void file.arrayBuffer().then((buffer) => this.options.commit(page, object, { type: 'replace-image', bytes: new Uint8Array(buffer) }));
        });
        input.click();
      }).setAttribute('data-action', 'replace');
    }
    // Resize handles on the four corners.
    for (const corner of ['nw', 'ne', 'sw', 'se'] as const) {
      const h = doc.createElement('div');
      h.className = `pw-objhandle is-${corner}`;
      h.dataset.corner = corner;
      h.addEventListener('pointerdown', (event) => {
        if (event.button !== 0 || busy) return;
        event.preventDefault();
        event.stopPropagation();
        this.drag(event, corner, box, pageElement, page, listing, object);
      });
      box.append(h);
    }
    layer.append(bar);
  }

  /** Drags a box on screen, then asks for the change once, when the pointer is released. */
  private drag(start: PointerEvent, mode: 'move' | 'nw' | 'ne' | 'sw' | 'se', box: HTMLElement, pageElement: HTMLElement, page: number, listing: ObjectListing, object: ObjectInfo): void {
    const scale = pageElement.clientWidth / listing.pageWidth;
    if (!(scale > 0)) return;
    const origin = { ...object.rect };
    let rect = { ...origin };
    const win = pageElement.ownerDocument.defaultView as Window;
    const move = (event: PointerEvent): void => {
      const dx = (event.clientX - start.clientX) / scale;
      const dy = (event.clientY - start.clientY) / scale;
      if (mode === 'move') rect = { ...origin, x: origin.x + dx, y: origin.y + dy };
      else {
        let x0 = origin.x;
        let y0 = origin.y;
        let x1 = origin.x + origin.width;
        let y1 = origin.y + origin.height;
        if (mode.includes('w')) x0 = Math.min(origin.x + dx, x1 - MIN_SIZE);
        else x1 = Math.max(origin.x + origin.width + dx, x0 + MIN_SIZE);
        if (mode.includes('n')) y0 = Math.min(origin.y + dy, y1 - MIN_SIZE);
        else y1 = Math.max(origin.y + origin.height + dy, y0 + MIN_SIZE);
        rect = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
      }
      this.place(box, rect, listing);
    };
    const finish = (event: PointerEvent): void => {
      win.removeEventListener('pointermove', move);
      win.removeEventListener('pointerup', finish);
      win.removeEventListener('pointercancel', finish);
      if (event.type === 'pointercancel') {
        this.place(box, origin, listing);
        return;
      }
      const moved = Math.abs(rect.x - origin.x) + Math.abs(rect.y - origin.y) + Math.abs(rect.width - origin.width) + Math.abs(rect.height - origin.height);
      if (moved < 0.5) {
        this.place(box, origin, listing);
        return;
      }
      this.reselect = { page, rect };
      this.options.commit(page, object, { type: 'place', rect });
    };
    win.addEventListener('pointermove', move);
    win.addEventListener('pointerup', finish);
    win.addEventListener('pointercancel', finish);
  }

  private clear(): void {
    for (const layer of this.layers.values()) layer.element.remove();
    this.layers.clear();
    this.lastKey = '';
    this.selected = null;
    this.listings.clear();
    this.requested.clear();
    this.generation++;
  }

  destroy(): void {
    this.clear();
  }
}
