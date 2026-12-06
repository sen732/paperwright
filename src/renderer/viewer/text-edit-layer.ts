/**
 * The "Edit text" mode: over each rendered page a transparent layer holds one box per piece of text the page shows.
 * Clicking a box opens an inline editor; Enter applies the change to the page's own content. Boxes are placed in
 * percentages of the page, so they follow zoom and scrolling without being repositioned.
 */

import type { TextLineInfo, TextRunListing } from '../../engine/edit';

export interface TextEditLayerOptions {
  /** The element that holds the viewers (one per open document). */
  host: HTMLElement;
  /** Reads the text of pages (1-based) of the document on screen, for the state named by `key`. */
  list(pages: number[], key: string): Promise<Array<{ page: number; listing: TextRunListing }>>;
  /** Applies a change to a line of text (one or several runs of the page). */
  commit(page: number, line: TextLineInfo, text: string): void;
  /** Tells the reader something (why a piece of text cannot be edited). */
  note(message: string): void;
}

interface PageLayer {
  element: HTMLElement;
  key: string;
}

const pct = (n: number, of: number): string => `${((n / of) * 100).toFixed(4)}%`;

export class TextEditLayer {
  private readonly layers = new Map<HTMLElement, PageLayer>();
  private readonly listings = new Map<string, TextRunListing>();
  private requested = new Set<string>();
  private on = false;
  private editor: HTMLInputElement | null = null;
  private generation = 0;
  private lastKey = '';

  constructor(private readonly options: TextEditLayerOptions) {}

  /** Call whenever the mode, the document state, the rendered pages or the view rotation change. */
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
      this.closeEditor();
      this.lastKey = key;
      this.generation++;
    }
    const host = this.options.host.querySelector<HTMLElement>('.pw-page-host:not([hidden])');
    if (!host) return;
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

  private build(pageElement: HTMLElement, page: number, listing: TextRunListing, key: string, busy: boolean): PageLayer {
    const doc = pageElement.ownerDocument;
    const layer = doc.createElement('div');
    layer.className = 'pw-editlayer';
    layer.dataset.page = String(page);
    if (listing.problem) {
      const bar = doc.createElement('div');
      bar.className = 'pw-editlayer-problem';
      bar.textContent = `Text on this page cannot be edited: ${listing.problem}.`;
      layer.append(bar);
    }
    const place = (box: HTMLElement, rect: TextLineInfo['rect']): void => {
      box.style.left = pct(rect.x, listing.pageWidth);
      box.style.top = pct(rect.y, listing.pageHeight);
      box.style.width = pct(rect.width, listing.pageWidth);
      box.style.height = pct(rect.height, listing.pageHeight);
    };
    const inLine = new Set(listing.lines.flatMap((l) => l.runs));
    for (const line of listing.lines) {
      const box = doc.createElement('div');
      box.className = 'pw-editbox';
      box.dataset.runId = line.runs[0] as string;
      box.dataset.runIds = line.runs.join(' ');
      box.dataset.editable = 'true';
      place(box, line.rect);
      box.title = 'Click to edit this text';
      box.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (busy) return;
        this.open(layer, pageElement, page, listing, line, box);
      });
      layer.append(box);
    }
    for (const run of listing.runs) {
      if (inLine.has(run.id) || run.editable) continue;
      const box = doc.createElement('div');
      box.className = 'pw-editbox is-locked';
      box.dataset.runId = run.id;
      box.dataset.editable = 'false';
      place(box, run.rect);
      box.title = `Cannot be edited: ${run.reason ?? ''}`;
      box.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        this.options.note(`This text cannot be edited: ${run.reason}.`);
      });
      layer.append(box);
    }
    pageElement.append(layer);
    return { element: layer, key };
  }

  private open(layer: HTMLElement, pageElement: HTMLElement, page: number, listing: TextRunListing, line: TextLineInfo, box: HTMLElement): void {
    this.closeEditor();
    const doc = layer.ownerDocument;
    const input = doc.createElement('input');
    input.type = 'text';
    input.className = 'pw-editinput';
    input.value = line.text;
    input.setAttribute('aria-label', 'Edit text');
    input.spellcheck = false;
    const scale = pageElement.clientWidth / listing.pageWidth;
    const fontPx = Math.max(8, line.fontSize * scale);
    input.style.left = box.style.left;
    input.style.top = box.style.top;
    input.style.height = `max(${box.style.height}, ${Math.ceil(fontPx * 1.3)}px)`;
    input.style.fontSize = `${fontPx}px`;
    // The field is exactly as wide as the text it holds (never narrower than the line), so it covers the line and not more.
    const measure = doc.createElement('canvas').getContext('2d');
    const fit = (): void => {
      let width = line.rect.width * scale;
      if (measure) {
        measure.font = `${fontPx}px Helvetica, Arial, sans-serif`;
        width = Math.max(width, measure.measureText(input.value).width);
      }
      input.style.width = `${Math.ceil(width) + 10}px`;
    };
    fit();
    input.addEventListener('input', fit);
    let done = false;
    const finish = (apply: boolean): void => {
      if (done) return;
      done = true;
      const text = input.value;
      this.closeEditor();
      if (apply && text !== line.text) this.options.commit(page, line, text);
    };
    input.addEventListener('keydown', (event) => {
      event.stopPropagation();
      if (event.key === 'Enter') (event.preventDefault(), finish(true));
      else if (event.key === 'Escape') (event.preventDefault(), finish(false));
    });
    input.addEventListener('blur', () => finish(true));
    layer.append(input);
    this.editor = input;
    input.focus();
    input.select();
  }

  private closeEditor(): void {
    const input = this.editor;
    this.editor = null;
    input?.remove();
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

  destroy(): void {
    this.clear();
  }
}
