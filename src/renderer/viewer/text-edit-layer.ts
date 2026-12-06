/**
 * The "Edit text" mode: over each rendered page a transparent layer holds one box per piece of text the page shows.
 * Clicking a box opens an inline editor; Enter applies the change to the page's own content. Boxes are placed in
 * percentages of the page, so they follow zoom and scrolling without being repositioned.
 */

import type { TextBlockInfo, TextLineInfo, TextRunListing } from '../../engine/edit';

export type TextTarget = { kind: 'block'; block: TextBlockInfo } | { kind: 'line'; line: TextLineInfo; reason: string };

export interface TextEditLayerOptions {
  /** The element that holds the viewers (one per open document). */
  host: HTMLElement;
  /** Reads the text of pages (1-based) of the document on screen, for the state named by `key`. */
  list(pages: number[], key: string): Promise<Array<{ page: number; listing: TextRunListing }>>;
  /** Applies a change to a paragraph or, when the paragraph cannot be re-wrapped, to one line. */
  commit(page: number, target: TextTarget, text: string): void;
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
  private editor: HTMLTextAreaElement | null = null;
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
    // Text that cannot be edited goes first, so it lies underneath the editable text: a watermark never takes a click from
    // the body text it crosses, and its hit area is the outline of its own letters, not the square around them.
    const lineRuns = new Set(listing.blocks.flatMap((b) => b.lines.flatMap((l) => l.runs)));
    for (const run of listing.runs) {
      if (run.editable || lineRuns.has(run.id)) continue;
      const box = doc.createElement('div');
      box.className = 'pw-editbox is-locked';
      box.dataset.runId = run.id;
      box.dataset.editable = 'false';
      place(box, run.rect);
      if (run.quad.length === 4 && run.rect.width > 0 && run.rect.height > 0) {
        box.style.clipPath = `polygon(${run.quad.map(([x, y]) => `${(((x - run.rect.x) / run.rect.width) * 100).toFixed(3)}% ${(((y - run.rect.y) / run.rect.height) * 100).toFixed(3)}%`).join(', ')})`;
      }
      box.title = `Cannot be edited: ${run.reason ?? ''}`;
      box.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        this.options.note(`This text cannot be edited: ${run.reason}.`);
      });
      layer.append(box);
    }
    const add = (rect: TextLineInfo['rect'], runIds: string[], title: string, target: TextTarget): void => {
      const box = doc.createElement('div');
      box.className = 'pw-editbox';
      box.dataset.runId = runIds[0] as string;
      box.dataset.runIds = runIds.join(' ');
      box.dataset.editable = 'true';
      box.dataset.kind = target.kind;
      place(box, rect);
      box.title = title;
      box.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (busy) return;
        this.open(layer, pageElement, page, listing, target, box, event);
      });
      layer.append(box);
    };
    for (const block of listing.blocks) {
      // A lone bullet, dash or other symbol is not worth a box of its own: it would only get in the way of the text beside it.
      if (!/[\p{L}\p{N}]/u.test(block.text)) continue;
      if (block.reflowable) add(block.rect, block.lines.flatMap((l) => l.runs), 'Click to edit this paragraph', { kind: 'block', block });
      else for (const line of block.lines) add(line.rect, line.runs, `Click to edit this line (${block.reason ?? 'the paragraph cannot be re-wrapped'})`, { kind: 'line', line, reason: block.reason ?? 'the paragraph cannot be re-wrapped' });
    }
    pageElement.append(layer);
    return { element: layer, key };
  }

  /** Opens the editor over the paragraph (or line), laid out like the page, with the caret where the click was. */
  private open(layer: HTMLElement, pageElement: HTMLElement, page: number, listing: TextRunListing, target: TextTarget, box: HTMLElement, click: MouseEvent): void {
    this.closeEditor();
    if (target.kind === 'line') this.options.note(`Editing this line only: ${target.reason}.`);
    const doc = layer.ownerDocument;
    const scale = pageElement.clientWidth / listing.pageWidth;
    const block = target.kind === 'block' ? target.block : null;
    const line = target.kind === 'line' ? target.line : null;
    const text = block ? block.text : (line as TextLineInfo).text;
    const fontSize = (block ? block.fontSize : (line as TextLineInfo).fontSize) * scale;
    const family = block?.fontFamily ?? 'Arial, Helvetica, sans-serif';
    const metrics = /Courier/.test(family) ? { asc: 0.833, desc: 0.3 } : /Times/.test(family) ? { asc: 0.891, desc: 0.216 } : { asc: 0.905, desc: 0.212 };
    const area = doc.createElement('textarea');
    area.className = 'pw-edittext';
    area.value = text;
    area.setAttribute('aria-label', 'Edit text');
    area.spellcheck = false;
    area.rows = 1;
    area.wrap = block ? 'soft' : 'off';
    const first = block ? block.lines[0] : (line as TextLineInfo);
    const leading = block ? block.leading * scale : fontSize * 1.2;
    const left = (block ? block.bodyLeft : (line as TextLineInfo).rect.x) * scale;
    const baseline = (block ? block.baseline : (line as TextLineInfo).rect.y + (line as TextLineInfo).rect.height * 0.78) * scale;
    const halfLeading = (leading - (metrics.asc + metrics.desc) * fontSize) / 2;
    const rectRight = ((block ? block.rect.x + block.rect.width : (line as TextLineInfo).rect.x + (line as TextLineInfo).rect.width) + 0.5) * scale;
    const s = area.style;
    s.left = `${left}px`;
    s.top = `${baseline - halfLeading - metrics.asc * fontSize}px`;
    s.width = `${Math.max(8, rectRight - left)}px`;
    s.fontFamily = family;
    s.fontSize = `${fontSize}px`;
    s.lineHeight = `${leading}px`;
    s.fontWeight = block?.bold ? '700' : '400';
    s.fontStyle = block?.italic ? 'italic' : 'normal';
    s.color = block?.color ?? '#000';
    if (block && block.firstLeft !== block.bodyLeft) s.textIndent = `${(block.firstLeft - block.bodyLeft) * scale}px`;
    void first;
    const measure = doc.createElement('canvas').getContext('2d');
    const fit = (): void => {
      if (!block && measure) {
        measure.font = `${block ? '' : ''}${fontSize}px ${family}`;
        s.width = `${Math.max(rectRight - left, Math.ceil(measure.measureText(area.value).width) + 6)}px`;
      }
      s.height = 'auto';
      s.height = `${Math.max(area.scrollHeight, leading)}px`;
    };
    area.addEventListener('input', fit);
    // The caret goes where the click was: find the line, then the character, from the page's own text.
    let caret = text.length;
    if (block && measure) {
      const rect = pageElement.getBoundingClientRect();
      const y = (click.clientY - rect.top) / scale;
      const x = (click.clientX - rect.left) / scale;
      let index = block.lines.findIndex((l) => y >= l.rect.y && y <= l.rect.y + l.rect.height);
      if (index < 0) index = y < block.lines[0]!.rect.y ? 0 : block.lines.length - 1;
      let from = 0;
      const starts = block.lines.map((l) => {
        const at = Math.max(0, text.indexOf(l.text.trim().slice(0, 12), from));
        from = at + Math.max(1, l.text.trim().length);
        return at;
      });
      const l = block.lines[index] as TextLineInfo;
      const lead = l.text.length - l.text.trimStart().length;
      const trimmed = l.text.trim();
      measure.font = `${fontSize}px ${family}`;
      let offset = 0;
      const want = (x - l.rect.x) * scale;
      while (offset < trimmed.length && measure.measureText(trimmed.slice(0, offset + 1)).width - (measure.measureText(trimmed.slice(offset, offset + 1)).width / 2) < want) offset++;
      void lead;
      caret = Math.min(text.length, (starts[index] as number) + offset);
    }
    let done = false;
    const finish = (apply: boolean): void => {
      if (done) return;
      done = true;
      const value = area.value;
      this.closeEditor();
      if (apply && value !== text) this.options.commit(page, target, value);
    };
    area.addEventListener('keydown', (event) => {
      event.stopPropagation();
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) (event.preventDefault(), finish(true));
      else if (event.key === 'Enter') event.preventDefault();
      else if (event.key === 'Escape') (event.preventDefault(), finish(false));
    });
    area.addEventListener('blur', () => finish(true));
    area.addEventListener('paste', (event) => {
      // A pasted line break would end the paragraph: keep the words, drop the breaks.
      const data = event.clipboardData?.getData('text/plain');
      if (data && /[\r\n]/.test(data)) {
        event.preventDefault();
        area.setRangeText(data.replace(/\s*[\r\n]+\s*/g, ' '), area.selectionStart, area.selectionEnd, 'end');
        fit();
      }
    });
    layer.append(area);
    this.editor = area;
    fit();
    area.focus({ preventScroll: true });
    area.setSelectionRange(caret, caret);
    void box;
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
