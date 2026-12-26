/**
 * The "Edit text" mode: over each rendered page a transparent layer holds one box per piece of text the page shows.
 * Clicking a box opens an inline editor; Enter applies the change to the page's own content. Boxes are placed in
 * percentages of the page, so they follow zoom and scrolling without being repositioned.
 */

import type { TextBlockInfo, TextLineInfo, TextRunListing } from '../../engine/edit';

export type TextTarget = { kind: 'block'; block: TextBlockInfo } | { kind: 'line'; line: TextLineInfo; reason: string; block: TextBlockInfo };

/** Joining the paragraph being edited to the one before or after it (Backspace at its start, Delete at its end). */
export interface TextMerge {
  with: TextBlockInfo;
  position: 'before' | 'after';
}

export interface TextFormat {
  color?: { r: number; g: number; b: number };
  bold?: boolean;
  italic?: boolean;
  /** Size in points for the whole paragraph. */
  size?: number;
  family?: 'helvetica' | 'times' | 'courier';
  /** A typeface installed on this computer, by its family name. */
  installed?: string;
  /** A multiple of the present line spacing (the whole paragraph). */
  lineSpacing?: number;
  /** Space added after every character, points (the whole paragraph). */
  charSpacing?: number;
  underline?: boolean;
  /** How the paragraph lines up (the whole paragraph). */
  align?: 'left' | 'center' | 'right' | 'justify';
  /** The width to wrap the paragraph to, points. */
  width?: number;
}

/** The colours offered by the editor's format bar. */
export const FORMAT_COLORS: Array<{ name: string; value: { r: number; g: number; b: number } }> = [
  { name: 'Black', value: { r: 0, g: 0, b: 0 } },
  { name: 'Dark grey', value: { r: 0.35, g: 0.35, b: 0.35 } },
  { name: 'Red', value: { r: 0.8, g: 0, b: 0 } },
  { name: 'Orange', value: { r: 0.9, g: 0.45, b: 0 } },
  { name: 'Green', value: { r: 0, g: 0.5, b: 0.15 } },
  { name: 'Blue', value: { r: 0, g: 0.2, b: 0.8 } },
  { name: 'Purple', value: { r: 0.45, g: 0.1, b: 0.6 } },
];

export interface TextEditLayerOptions {
  /** The element that holds the viewers (one per open document). */
  host: HTMLElement;
  /** Reads the text of pages (1-based) of the document on screen, for the state named by `key`. */
  list(pages: number[], key: string): Promise<Array<{ page: number; listing: TextRunListing }>>;
  /** Applies a change to a paragraph or, when the paragraph cannot be re-wrapped, to one line. */
  commit(page: number, target: TextTarget, text: string, merge?: TextMerge): void;
  /** Adds a new line of text at a point (points on the page as shown, from its top left). */
  add(page: number, x: number, y: number, text: string): void;
  /** Changes the colour, bold or italic of characters [from, to) of a paragraph's text, leaving the text as it is. */
  format(page: number, block: TextBlockInfo, from: number, to: number, change: TextFormat, fontName: string | null): void;
  /** The families of the typefaces installed on this computer. */
  fonts(): Promise<string[]>;
  /** Moves the paragraph or line by a distance on the page as shown (points, y down). */
  move(page: number, target: TextTarget, dx: number, dy: number): void;
  /** Takes the paragraph or line off the page. */
  remove(page: number, target: TextTarget): void;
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
  private bar: HTMLElement | null = null;
  /** The move, width and delete handles beside the editor. */
  private placing: HTMLElement | null = null;
  /** The turned frame that holds the editor on a page shown turned. */
  private frame: HTMLElement | null = null;
  private generation = 0;
  private lastKey = '';
  private adding = false;

  constructor(private readonly options: TextEditLayerOptions) {}

  /** Call whenever the mode, the document state, the rendered pages or the view rotation change. */
  sync(params: { enabled: boolean; key: string; pages: number[]; rotated: boolean; busy: boolean; adding?: boolean }): void {
    const { enabled, key, pages, rotated, busy } = params;
    this.adding = params.adding === true;
    for (const layer of this.layers.values()) layer.element.classList.toggle('is-adding', this.adding);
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
      else for (const line of block.lines) add(line.rect, line.runs, `Click to edit this line (${block.reason ?? 'the paragraph cannot be re-wrapped'})`, { kind: 'line', line, reason: block.reason ?? 'the paragraph cannot be re-wrapped', block });
    }
    layer.classList.toggle('is-adding', this.adding);
    // "Add text": a click on empty page opens a one-line editor there; Enter puts the text on the page.
    layer.addEventListener('click', (event) => {
      if (!this.adding || busy || event.target !== layer) return;
      event.preventDefault();
      this.openNew(layer, pageElement, page, listing, event);
    });
    pageElement.append(layer);
    return { element: layer, key };
  }

  /** Opens the editor over the paragraph (or line), laid out like the page, with the caret where the click was. */
  private open(layer: HTMLElement, pageElement: HTMLElement, page: number, listing: TextRunListing, target: TextTarget, box: HTMLElement, click: MouseEvent): void {
    this.closeEditor();
    if (target.kind === 'line') this.options.note(`Editing this line only: ${target.reason}.`);
    else if (target.block.mixedStyles) this.options.note('This paragraph mixes fonts or colours: the characters you leave alone keep their formatting, and new text takes the formatting beside it.');
    const doc = layer.ownerDocument;
    const pageRect = pageElement.getBoundingClientRect();
    // Points on the page -> CSS pixels. Taken from the page as it is drawn on screen, not from a rounded integer width.
    const scale = pageRect.width / listing.pageWidth;
    // On a page shown turned (its /Rotate), the editable text is turned with it. The editor is laid out in the page's upright frame,
    // where that text runs left to right, and the frame is turned onto the page, so the editor lies exactly over the text it edits.
    const rotation = listing.textRotation ?? 0;
    const frameWidth = listing.frameWidth ?? listing.pageWidth;
    const frameHeight = listing.frameHeight ?? listing.pageHeight;
    const R = (r: { rect: TextLineInfo['rect']; frameRect?: TextLineInfo['rect'] }): TextLineInfo['rect'] => (rotation !== 0 && r.frameRect ? r.frameRect : r.rect);
    /** A point on the page as shown (points from its top left) in the upright frame. */
    const toFrame = (x: number, y: number): [number, number] =>
      rotation === 90 ? [y, frameHeight - x] : rotation === 180 ? [frameWidth - x, frameHeight - y] : rotation === 270 ? [frameWidth - y, x] : [x, y];
    let container: HTMLElement = layer;
    if (rotation !== 0) {
      const frame = doc.createElement('div');
      frame.className = 'pw-editframe';
      const fw = frameWidth * scale;
      const fh = frameHeight * scale;
      frame.style.width = `${fw}px`;
      frame.style.height = `${fh}px`;
      frame.style.transform = rotation === 90 ? `translate(${fh}px, 0px) rotate(90deg)` : rotation === 180 ? `translate(${fw}px, ${fh}px) rotate(180deg)` : `translate(0px, ${fw}px) rotate(270deg)`;
      layer.append(frame);
      this.frame = frame;
      container = frame;
    }
    const block = target.kind === 'block' ? target.block : null;
    const line = target.kind === 'line' ? target.line : null;
    const style = target.kind === 'block' ? target.block : target.block;
    const text = block ? block.text : (line as TextLineInfo).text;
    const fontSize = (block ? block.fontSize : (line as TextLineInfo).fontSize) * scale;
    const family = style.fontFamily;
    const metrics = /Courier/.test(family) ? { asc: 0.833, desc: 0.3 } : /Times/.test(family) ? { asc: 0.891, desc: 0.216 } : { asc: 0.905, desc: 0.212 };
    const align = block ? block.align : 'left';
    const lined = align === 'center' || align === 'right';
    const area = doc.createElement('textarea');
    area.className = 'pw-edittext';
    area.value = text;
    area.setAttribute('aria-label', 'Edit text');
    area.spellcheck = false;
    area.rows = 1;
    area.wrap = block ? 'soft' : 'off';
    const leading = block ? block.leading * scale : fontSize * 1.2;
    const boxRect = R(block ?? (line as TextLineInfo));
    const left = (block ? (lined ? boxRect.x : block.bodyLeft) : boxRect.x) * scale;
    const baseline = (block ? block.baseline : boxRect.y + boxRect.height * 0.78) * scale;
    const halfLeading = (leading - (metrics.asc + metrics.desc) * fontSize) / 2;
    const rectRight = (boxRect.x + boxRect.width + 0.5) * scale;
    const s = area.style;
    s.left = `${left}px`;
    s.top = `${baseline - halfLeading - metrics.asc * fontSize}px`;
    s.width = `${Math.max(8, rectRight - left)}px`;
    s.fontFamily = family;
    s.fontSize = `${fontSize}px`;
    s.lineHeight = `${leading}px`;
    s.fontWeight = style.bold ? '700' : '400';
    s.fontStyle = style.italic ? 'italic' : 'normal';
    s.color = style.color ?? '#000';
    s.textAlign = align === 'justify' ? 'justify' : align;
    s.tabSize = '1';
    const smallCaps = block?.smallCaps === true;
    if (smallCaps) s.fontVariantCaps = 'small-caps';
    if (block && !lined && block.firstLeft !== block.bodyLeft) s.textIndent = `${(block.firstLeft - block.bodyLeft) * scale}px`;
    const measure = doc.createElement('canvas').getContext('2d');
    const setFont = (): void => {
      if (!measure) return;
      measure.font = `${style.italic ? 'italic ' : ''}${style.bold ? '700 ' : ''}${fontSize}px ${family}`;
      (measure as unknown as { fontKerning: string }).fontKerning = 'none';
      (measure as unknown as { fontVariantCaps: string }).fontVariantCaps = smallCaps ? 'small-caps' : 'normal';
      (measure as unknown as { letterSpacing: string }).letterSpacing = '0px';
    };
    setFont();
    // The PDF's own font is not available here, so the text is drawn in the nearest installed font. Its letters are a little
    // wider or narrower than the PDF's; the difference is measured on the paragraph's own lines (each is a known width on the
    // page) and spread over the letters, so the lines break where they break on the page and the text does not run on or wrap early.
    const lineList = block ? block.lines : [line as TextLineInfo];
    const measuredLines = lineList.map((l) => ({ chars: l.text.trim().length, pdf: R(l).width * scale, css: measure ? measure.measureText(l.text.trim()).width : 0 }));
    // Pieces that are known on their own: each word the page places separately, without the gaps between them.
    const byId = new Map(listing.runs.map((r) => [r.id, r] as const));
    const pieces = lineList.flatMap((l) => (l.runs.length >= 3 ? l.runs : [])).flatMap((id) => {
      const r = byId.get(id);
      const t = r?.text.trim() ?? '';
      return r && t.length >= 3 && r.text === t && measure ? [{ chars: t.length, pdf: (rotation === 90 || rotation === 270 ? r.rect.height : r.rect.width) * scale, css: measure.measureText(t).width }] : [];
    });
    // The lines of a justified paragraph are stretched on the page, so there only its words and its last line show the natural width.
    const lines = align === 'justify' ? measuredLines.slice(-1) : measuredLines;
    const usable = pieces.reduce((n, m) => n + m.chars, 0) >= 20 ? pieces : lines.filter((m) => m.chars >= 8);
    const totalChars = usable.reduce((n, m) => n + m.chars, 0);
    const limit = 0.25 * fontSize;
    let spacing = totalChars > 0 ? usable.reduce((n, m) => n + (m.pdf - m.css), 0) / totalChars : 0;
    spacing = Math.max(-limit, Math.min(limit, spacing));
    s.letterSpacing = `${spacing}px`;
    const fit = (): void => {
      if (!block && measure) {
        setFont();
        (measure as unknown as { letterSpacing: string }).letterSpacing = `${spacing}px`;
        s.width = `${Math.max(rectRight - left, Math.ceil(measure.measureText(area.value).width) + 6)}px`;
      }
      s.height = 'auto';
      s.height = `${Math.max(area.scrollHeight, leading)}px`;
    };
    area.addEventListener('input', fit);
    // The caret goes where the click was: find the line, then the character, from the page's own text.
    let caret = text.length;
    if (block && measure) {
      const [x, y] = toFrame((click.clientX - pageRect.left) / scale, (click.clientY - pageRect.top) / scale);
      let index = block.lines.findIndex((l) => y >= R(l).y && y <= R(l).y + R(l).height);
      if (index < 0) index = y < R(block.lines[0]!).y ? 0 : block.lines.length - 1;
      let from = 0;
      const starts = block.lines.map((l) => {
        const at = Math.max(0, text.indexOf(l.text.trim().slice(0, 12), from));
        from = at + Math.max(1, l.text.trim().length);
        return at;
      });
      const l = block.lines[index] as TextLineInfo;
      const trimmed = l.text.trim();
      setFont();
      (measure as unknown as { letterSpacing: string }).letterSpacing = `${spacing}px`;
      let offset = 0;
      const want = (x - R(l).x) * scale;
      while (offset < trimmed.length && measure.measureText(trimmed.slice(0, offset + 1)).width - measure.measureText(trimmed.slice(offset, offset + 1)).width / 2 < want) offset++;
      caret = Math.min(text.length, (starts[index] as number) + offset);
    }
    let done = false;
    let merge: TextMerge | undefined;
    const finish = (apply: boolean): void => {
      if (done) return;
      done = true;
      const value = area.value;
      this.closeEditor();
      if (apply && (value !== text || merge)) this.options.commit(page, target, value, merge);
    };
    // The paragraphs next to this one that Backspace (at the start) and Delete (at the end) may join it to: the reflowable
    // paragraph directly above or below, in the same typeface, size and alignment. The engine checks again and refuses if not.
    const sorted = listing.blocks.filter((b) => b.reflowable && /[\p{L}\p{N}]/u.test(b.text)).sort((a, b) => R(a).y - R(b).y);
    const at = block ? sorted.indexOf(block) : -1;
    const neighbour = (step: -1 | 1): TextBlockInfo | null => {
      const other = at >= 0 ? sorted[at + step] : undefined;
      if (!block || !other) return null;
      return other.fontSize === block.fontSize && other.fontFamily === block.fontFamily && other.align === block.align ? other : null;
    };
    area.addEventListener('keydown', (event) => {
      event.stopPropagation();
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) (event.preventDefault(), finish(true));
      else if (event.key === 'Enter') {
        // Shift+Enter ends the paragraph here: the text after the caret becomes a paragraph of its own.
        event.preventDefault();
        area.setRangeText('\n', area.selectionStart, area.selectionEnd, 'end');
        fit();
      } else if (event.key === 'Escape') (event.preventDefault(), finish(false));
      else if ((event.key === 'Backspace' || event.key === 'Delete') && !event.isComposing && area.selectionStart === area.selectionEnd && !area.value.includes('\n')) {
        const atStart = event.key === 'Backspace' && area.selectionStart === 0;
        const atEnd = event.key === 'Delete' && area.selectionStart === area.value.length;
        const other = atStart ? neighbour(-1) : atEnd ? neighbour(1) : null;
        if (other) {
          event.preventDefault();
          merge = { with: other, position: atStart ? 'before' : 'after' };
          finish(true);
        }
      }
    });
    // Moving to the format bar (its size box or typeface list) does not end the edit.
    area.addEventListener('blur', (event) => {
      if (event.relatedTarget instanceof Node && (this.bar?.contains(event.relatedTarget) || this.placing?.contains(event.relatedTarget))) return;
      finish(true);
    });
    area.addEventListener('paste', (event) => {
      // A pasted line break would end the paragraph: keep the words, drop the breaks.
      const data = event.clipboardData?.getData('text/plain');
      if (data && /[\r\n\t]/.test(data)) {
        event.preventDefault();
        area.setRangeText(data.replace(/\s*[\r\n]+\s*/g, ' ').replace(/\t/g, ' '), area.selectionStart, area.selectionEnd, 'end');
        fit();
      }
    });
    container.append(area);
    this.editor = area;
    // Format bar: bold, italic and colour for the selected characters (the whole paragraph when nothing is selected). It acts on the
    // text as it is on the page, so a change typed but not yet applied has to be applied (Enter) first.
    if (block) {
      const apply = (change: TextFormat): void => {
        if (done) return;
        if (area.value !== text) {
          this.options.note('Press Enter to apply your text change first; then format the text.');
          area.focus({ preventScroll: true });
          return;
        }
        const whole = area.selectionStart === area.selectionEnd || change.size !== undefined || change.lineSpacing !== undefined || change.charSpacing !== undefined || change.align !== undefined || change.width !== undefined;
        const from = whole ? 0 : area.selectionStart;
        const to = whole ? text.length : area.selectionEnd;
        done = true;
        this.closeEditor();
        this.options.format(page, block, from, to, change, listing.runs.find((r) => r.id === block.lines[0]?.runs[0])?.fontName ?? null);
      };
      const bar = doc.createElement('div');
      bar.className = 'pw-formatbar';
      bar.setAttribute('role', 'toolbar');
      bar.setAttribute('aria-label', 'Text formatting');
      const wholeBold = block.bold && !block.mixedStyles;
      const wholeItalic = block.italic && !block.mixedStyles;
      /** Whether the selected characters (or the whole paragraph) are underlined on the page: then the button takes the line away. */
      const underlinedHere = (): boolean => {
        if (block.underline !== 'some' || area.selectionStart === area.selectionEnd) return block.underline === 'all';
        const chosen = text.slice(area.selectionStart, area.selectionEnd).trim();
        const under = listing.runs.filter((r) => r.underlined && block.lines.some((l) => l.runs.includes(r.id))).map((r) => r.text.trim());
        return chosen !== '' && under.some((t) => t.includes(chosen));
      };
      const make = (label: string, title: string, change: () => TextFormat, extra = ''): HTMLButtonElement => {
        const b = doc.createElement('button');
        b.type = 'button';
        b.textContent = label;
        b.title = title;
        b.setAttribute('aria-label', title);
        if (extra) b.className = extra;
        // Keep the focus (and the selection) in the editor: a click on the bar must not end the edit.
        b.addEventListener('mousedown', (event) => event.preventDefault());
        b.addEventListener('click', (event) => {
          event.preventDefault();
          event.stopPropagation();
          apply(change());
        });
        return b;
      };
      bar.append(make('B', 'Bold (Ctrl+B)', () => ({ bold: !wholeBold }), 'pw-fmt-bold'), make('I', 'Italic (Ctrl+I)', () => ({ italic: !wholeItalic }), 'pw-fmt-italic'), make('U', 'Underline (Ctrl+U)', () => ({ underline: !underlinedHere() }), 'pw-fmt-underline'));
      for (const c of FORMAT_COLORS) {
        const b = make('', `Colour: ${c.name}`, () => ({ color: c.value }), 'pw-fmt-swatch');
        b.style.background = `rgb(${Math.round(c.value.r * 255)}, ${Math.round(c.value.g * 255)}, ${Math.round(c.value.b * 255)})`;
        bar.append(b);
      }
      // Size (the whole paragraph) and typeface.
      const size = doc.createElement('input');
      size.type = 'number';
      size.min = '1';
      size.max = '400';
      size.step = '0.5';
      size.value = String(Math.round(block.fontSize * 10) / 10);
      size.className = 'pw-fmt-size';
      size.title = 'Font size in points (the whole paragraph)';
      size.setAttribute('aria-label', 'Font size');
      size.addEventListener('keydown', (event) => {
        event.stopPropagation();
        if (event.key === 'Enter') {
          event.preventDefault();
          const v = Number(size.value);
          if (Number.isFinite(v) && v >= 1 && v <= 400) apply({ size: v });
        } else if (event.key === 'Escape') (event.preventDefault(), finish(false));
      });
      size.addEventListener('change', () => {
        const v = Number(size.value);
        if (Number.isFinite(v) && v >= 1 && v <= 400 && Math.abs(v - block.fontSize) > 1e-6) apply({ size: v });
      });
      const family = doc.createElement('select');
      family.className = 'pw-fmt-family';
      family.title = 'Typeface of the selected text (or the whole paragraph)';
      family.setAttribute('aria-label', 'Typeface');
      for (const [value, label] of [['', 'Typeface'], ['helvetica', 'Helvetica'], ['times', 'Times'], ['courier', 'Courier']] as const) {
        const o = doc.createElement('option');
        o.value = value;
        o.textContent = label;
        family.append(o);
      }
      void this.options.fonts().then((names) => {
        if (names.length === 0) return;
        const group = doc.createElement('optgroup');
        group.label = 'On this computer';
        for (const name of names) {
          const o = doc.createElement('option');
          o.value = `installed:${name}`;
          o.textContent = name;
          group.append(o);
        }
        family.append(group);
      });
      family.addEventListener('change', () => {
        if (family.value.startsWith('installed:')) apply({ installed: family.value.slice('installed:'.length) });
        else if (family.value) apply({ family: family.value as NonNullable<TextFormat['family']> });
      });
      const lineUp = doc.createElement('select');
      lineUp.className = 'pw-fmt-align';
      lineUp.title = 'Alignment (the whole paragraph)';
      lineUp.setAttribute('aria-label', 'Alignment');
      for (const [value, label] of [['left', 'Left'], ['center', 'Centre'], ['right', 'Right'], ['justify', 'Justify']] as const) {
        const o = doc.createElement('option');
        o.value = value;
        o.textContent = label;
        lineUp.append(o);
      }
      lineUp.value = block.align;
      lineUp.addEventListener('change', () => {
        if (lineUp.value !== block.align) apply({ align: lineUp.value as NonNullable<TextFormat['align']> });
      });
      const lines = doc.createElement('select');
      lines.className = 'pw-fmt-lines';
      lines.title = 'Line spacing: a multiple of the present spacing (the whole paragraph)';
      lines.setAttribute('aria-label', 'Line spacing');
      for (const [value, label] of [['', 'Line spacing'], ['0.8', '× 0.8'], ['1.15', '× 1.15'], ['1.5', '× 1.5'], ['2', '× 2']] as const) {
        const o = doc.createElement('option');
        o.value = value;
        o.textContent = label;
        lines.append(o);
      }
      lines.addEventListener('change', () => {
        if (lines.value) apply({ lineSpacing: Number(lines.value) });
      });
      const track = doc.createElement('input');
      track.type = 'number';
      track.min = '-5';
      track.max = '50';
      track.step = '0.1';
      track.placeholder = 'Tracking';
      track.className = 'pw-fmt-size';
      track.title = 'Space added after every character, in points (the whole paragraph; 0 removes it)';
      track.setAttribute('aria-label', 'Character spacing');
      track.addEventListener('keydown', (event) => {
        event.stopPropagation();
        if (event.key === 'Escape') (event.preventDefault(), finish(false));
      });
      track.addEventListener('change', () => {
        const v = Number(track.value);
        if (track.value !== '' && Number.isFinite(v) && v >= -5 && v <= 50) apply({ charSpacing: v });
      });
      bar.append(size, family, lineUp, lines, track);
      bar.addEventListener('focusout', (event) => {
        const next = event.relatedTarget;
        if (next instanceof Node && (bar.contains(next) || next === area || this.placing?.contains(next))) return;
        finish(true);
      });
      // The bar stays upright on the page as shown, above the editor (below it when there is no room).
      let shown = { left: parseFloat(s.left), top: parseFloat(s.top), bottom: parseFloat(s.top) + parseFloat(s.height || '0') };
      if (rotation !== 0) {
        fit();
        const a = area.getBoundingClientRect();
        shown = { left: a.left - pageRect.left, top: a.top - pageRect.top, bottom: a.bottom - pageRect.top };
      }
      bar.style.left = `${shown.left}px`;
      const barTop = shown.top - 34;
      bar.style.top = `${barTop >= 0 ? barTop : shown.bottom + 6}px`;
      layer.append(bar);
      this.bar = bar;
      area.addEventListener('keydown', (event) => {
        if ((event.ctrlKey || event.metaKey) && !event.altKey && (event.key === 'b' || event.key === 'i' || event.key === 'u')) {
          event.preventDefault();
          apply(event.key === 'b' ? { bold: !wholeBold } : event.key === 'i' ? { italic: !wholeItalic } : { underline: !underlinedHere() });
        }
      });
    }
    this.addPlacing({ doc, layer, pageElement, page, listing, target, area, rotation, scale, text, isDone: () => done, end: () => ((done = true), this.closeEditor()), cancel: () => finish(false), apply: () => finish(true), width: block ? (width) => {
      done = true;
      this.closeEditor();
      this.options.format(page, block, 0, text.length, { width }, null);
    } : null });
    fit();
    // The paragraph must break into the lines it has on the page, at the same words. The text is laid out in a hidden copy of the
    // editor at slightly different letter spacings, a measured step at a time within the same limit, and the spacing whose
    // line breaks agree with the page's is kept (the one nearest the measured fit when several agree).
    if (block && measure && block.lines.length > 1 && text.length < 6000) {
      const mirror = doc.createElement('div');
      const ms = mirror.style;
      ms.cssText = area.style.cssText;
      Object.assign(ms, { position: 'absolute', visibility: 'hidden', pointerEvents: 'none', height: 'auto', whiteSpace: 'pre-wrap', overflowWrap: 'break-word', padding: '0', border: '0', margin: '0', boxSizing: 'content-box', boxShadow: 'none', fontKerning: 'none', left: area.style.left, top: area.style.top });
      const node = doc.createTextNode(area.value);
      mirror.append(node);
      container.append(mirror);
      const starts = block.lines.map((l) => l.text.trim().replace(/\s+/g, ' ').slice(0, 12));
      const words: Array<{ at: number; end: number }> = [];
      for (const m of area.value.matchAll(/\S+/g)) words.push({ at: m.index ?? 0, end: (m.index ?? 0) + m[0].length });
      const range = doc.createRange();
      const mismatches = (px: number): number => {
        ms.letterSpacing = `${px}px`;
        const tops: number[] = [];
        const heads: string[] = [];
        for (const w of words) {
          range.setStart(node, w.at);
          range.setEnd(node, w.end);
          const top = Math.round(range.getBoundingClientRect().top);
          if (tops.length === 0 || Math.abs(tops[tops.length - 1] as number - top) > 2) {
            tops.push(top);
            heads.push(area.value.slice(w.at, w.at + 12).replace(/\s+/g, ' '));
          }
        }
        let bad = Math.abs(heads.length - starts.length) * 2;
        starts.forEach((st, i) => {
          if (heads[i] === undefined || !(heads[i] as string).startsWith(st.slice(0, Math.min(8, (heads[i] as string).length)))) bad++;
        });
        return bad;
      };
      const step = 0.004 * fontSize;
      let best = spacing;
      let bestBad = mismatches(spacing);
      for (let k = 1; bestBad > 0 && k <= 125; k++) {
        for (const candidate of [spacing - k * step, spacing + k * step]) {
          if (Math.abs(candidate) > limit) continue;
          const bad = mismatches(candidate);
          if (bad < bestBad) {
            best = candidate;
            bestBad = bad;
          }
        }
      }
      mirror.remove();
      spacing = best;
      s.letterSpacing = `${spacing}px`;
      fit();
    }
    const diagnose = (): void => {
      const report = this.geometry(pageElement, layer, listing, target, area, { scale, fontSize, spacing, measuredLines, caret });
      (doc.defaultView as unknown as { __pwTextGeometry?: unknown }).__pwTextGeometry = report;
      const json = JSON.stringify(report, null, 2);
      void doc.defaultView?.navigator.clipboard?.writeText(json).then(
        () => this.options.note('Text editor geometry was copied to the clipboard.'),
        () => this.options.note('Text editor geometry was recorded but could not be copied to the clipboard.'),
      );
    };
    area.addEventListener('keydown', (event) => {
      if (event.ctrlKey && event.altKey && event.key.toLowerCase() === 'd') {
        event.preventDefault();
        diagnose();
      }
    });
    area.focus({ preventScroll: true });
    area.setSelectionRange(caret, caret);
    void box;
  }

  /**
   * The handles beside the open editor: drag "Move" (or use the arrow keys on it) to put the text somewhere else, drag the bar on
   * its right edge to wrap it to another width, and Delete to take it off the page. They act on the text as it is on the page.
   */
  private addPlacing(o: {
    doc: Document; layer: HTMLElement; pageElement: HTMLElement; page: number; listing: TextRunListing; target: TextTarget; area: HTMLTextAreaElement; rotation: number; scale: number; text: string;
    isDone(): boolean; end(): void; cancel(): void; apply(): void; width: ((points: number) => void) | null;
  }): void {
    const { doc, layer, page, target, area, scale } = o;
    const win = doc.defaultView as Window;
    const holder = doc.createElement('div');
    holder.className = 'pw-placing';
    const unchanged = (): boolean => {
      if (area.value === o.text) return true;
      this.options.note('Press Enter to apply your text change first; then move or delete the text.');
      area.focus({ preventScroll: true });
      return false;
    };
    const rect = target.kind === 'block' ? target.block.rect : target.line.rect;
    const at = { left: rect.x * scale, top: rect.y * scale, right: (rect.x + rect.width) * scale, bottom: (rect.y + rect.height) * scale };
    const ghost = doc.createElement('div');
    ghost.className = 'pw-placeghost';
    const showGhost = (left: number, top: number, width: number): void => {
      Object.assign(ghost.style, { left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${at.bottom - at.top}px` });
      if (!ghost.isConnected) holder.append(ghost);
    };
    /** Follows the pointer from a press until it is released; `done` gets the distance, or null when it was called off. */
    const follow = (event: PointerEvent, moved: (dx: number, dy: number) => void, done: (d: { dx: number; dy: number } | null) => void): void => {
      const from = { x: event.clientX, y: event.clientY };
      const step = (e: PointerEvent): void => moved(e.clientX - from.x, e.clientY - from.y);
      const stop = (e: Event): void => {
        win.removeEventListener('pointermove', step);
        win.removeEventListener('pointerup', stop);
        win.removeEventListener('pointercancel', stop);
        win.removeEventListener('keydown', escape, true);
        ghost.remove();
        done(e.type === 'pointerup' ? { dx: (e as PointerEvent).clientX - from.x, dy: (e as PointerEvent).clientY - from.y } : null);
      };
      const escape = (e: KeyboardEvent): void => {
        if (e.key !== 'Escape') return;
        e.preventDefault();
        e.stopPropagation();
        stop(e);
      };
      win.addEventListener('pointermove', step);
      win.addEventListener('pointerup', stop);
      win.addEventListener('pointercancel', stop);
      win.addEventListener('keydown', escape, true);
    };
    const move = (dx: number, dy: number): void => {
      if (o.isDone() || (dx === 0 && dy === 0)) return;
      o.end();
      this.options.move(page, target, dx, dy);
    };
    const button = (label: string, title: string, className: string): HTMLButtonElement => {
      const b = doc.createElement('button');
      b.type = 'button';
      b.className = className;
      b.textContent = label;
      b.title = title;
      b.setAttribute('aria-label', title);
      return b;
    };
    const grip = button('✥ Move', 'Move this text: drag, or press the arrow keys (Shift for bigger steps)', 'pw-movegrip');
    grip.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || !unchanged()) return;
      event.preventDefault();
      event.stopPropagation();
      follow(event, (dx, dy) => showGhost(at.left + dx, at.top + dy, at.right - at.left), (d) => d && Math.hypot(d.dx, d.dy) >= 3 && move(d.dx / scale, d.dy / scale));
    });
    // Arrow keys show where the text will go; Enter (or leaving the button) puts it there, Escape calls it off.
    let nudge = { x: 0, y: 0 };
    grip.addEventListener('keydown', (event) => {
      const step = event.shiftKey ? 10 : 1;
      const by = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[event.key];
      if (by) {
        event.preventDefault();
        event.stopPropagation();
        if (!unchanged()) return;
        nudge = { x: nudge.x + (by[0] as number), y: nudge.y + (by[1] as number) };
        showGhost(at.left + nudge.x * scale, at.top + nudge.y * scale, at.right - at.left);
      } else if (event.key === 'Enter' && (nudge.x !== 0 || nudge.y !== 0)) {
        event.preventDefault();
        event.stopPropagation();
        move(nudge.x, nudge.y);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        o.cancel();
      }
    });
    const remove = button('Delete', 'Delete this text from the page', 'pw-deletetext');
    remove.addEventListener('mousedown', (event) => event.preventDefault());
    remove.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (o.isDone()) return;
      o.end();
      this.options.remove(page, target);
    });
    const tools = doc.createElement('div');
    tools.className = 'pw-placetools';
    tools.append(grip, remove);
    tools.style.left = `${at.left}px`;
    // Below the text; the format bar is above it, or below it too when there is no room above.
    const barBelow = this.bar !== null && parseFloat(this.bar.style.top) > at.top;
    tools.style.top = `${at.bottom + (barBelow ? 44 : 6)}px`;
    holder.append(tools);
    if (o.width && o.rotation === 0) {
      const setWidth = o.width;
      const edge = doc.createElement('div');
      edge.className = 'pw-widthgrip';
      edge.title = 'Drag to change the width the paragraph is wrapped to';
      Object.assign(edge.style, { left: `${at.right + 2}px`, top: `${at.top}px`, height: `${at.bottom - at.top}px` });
      edge.addEventListener('pointerdown', (event) => {
        if (event.button !== 0 || !unchanged()) return;
        event.preventDefault();
        event.stopPropagation();
        const wide = (dx: number): number => Math.max(20, at.right - at.left + dx);
        follow(event, (dx) => showGhost(at.left, at.top, wide(dx)), (d) => d && Math.abs(d.dx) >= 3 && !o.isDone() && setWidth(wide(d.dx) / scale));
      });
      holder.append(edge);
    }
    holder.addEventListener('focusout', (event) => {
      const next = event.relatedTarget;
      if (next instanceof Node && (holder.contains(next) || next === area || this.bar?.contains(next))) return;
      if (nudge.x !== 0 || nudge.y !== 0) move(nudge.x, nudge.y);
      else o.apply();
    });
    layer.append(holder);
    this.placing = holder;
  }

  /** Everything needed to compare what the page says with what is drawn: PDF-space geometry, CSS pixels, scaling and computed styles. */
  private geometry(
    pageElement: HTMLElement,
    layer: HTMLElement,
    listing: TextRunListing,
    target: TextTarget,
    area: HTMLTextAreaElement,
    fitted: { scale: number; fontSize: number; spacing: number; measuredLines: unknown; caret: number },
  ): unknown {
    const win = layer.ownerDocument.defaultView as Window;
    const rel = (r: DOMRect): { x: number; y: number; width: number; height: number } => {
      const p = pageElement.getBoundingClientRect();
      return { x: +(r.left - p.left).toFixed(2), y: +(r.top - p.top).toFixed(2), width: +r.width.toFixed(2), height: +r.height.toFixed(2) };
    };
    const cs = win.getComputedStyle(area);
    const block = target.block;
    const lines = target.kind === 'block' ? block.lines : [target.line];
    const box = { x: block.rect.x * fitted.scale, y: block.rect.y * fitted.scale, width: block.rect.width * fitted.scale, height: block.rect.height * fitted.scale };
    const spans = Array.from(pageElement.querySelectorAll<HTMLElement>('.textLayer span'))
      .map((el) => ({ text: (el.textContent ?? '').slice(0, 24), ...rel(el.getBoundingClientRect()) }))
      .filter((r) => r.x < box.x + box.width && r.x + r.width > box.x && r.y < box.y + box.height && r.y + r.height > box.y);
    const pageRect = pageElement.getBoundingClientRect();
    return {
      note: 'Text is cut to 24 characters per line. Nothing else from the document is included.',
      environment: {
        devicePixelRatio: win.devicePixelRatio,
        innerSize: [win.innerWidth, win.innerHeight],
        outerSize: [win.outerWidth, win.outerHeight],
        screen: [win.screen.width, win.screen.height],
        visualViewportScale: win.visualViewport?.scale ?? null,
        userAgent: win.navigator.userAgent,
      },
      page: { widthPt: listing.pageWidth, heightPt: listing.pageHeight, cssWidth: pageRect.width, cssHeight: pageRect.height, clientWidth: pageElement.clientWidth, cssPixelsPerPoint: fitted.scale, deviceCssTransform: win.getComputedStyle(pageElement).transform },
      block: {
        kind: target.kind,
        align: block.align,
        reflowable: block.reflowable,
        reason: block.reason,
        fontFamilyUsed: block.fontFamily,
        fontSizePt: block.fontSize,
        leadingPt: block.leading,
        baselinePt: block.baseline,
        firstLeftPt: block.firstLeft,
        bodyLeftPt: block.bodyLeft,
        rectPt: block.rect,
        textRotation: listing.textRotation ?? 0,
        frameRectPt: block.frameRect,
        rectCss: box,
        lines: lines.map((l) => ({ text: l.text.slice(0, 24), runs: l.runs.length, rectPt: l.rect, frameRectPt: l.frameRect })),
        runs: listing.runs.filter((r) => lines.some((l) => l.runs.includes(r.id))).map((r) => ({ text: r.text.slice(0, 24), rectPt: r.rect })),
      },
      editor: {
        rectCss: rel(area.getBoundingClientRect()),
        valueLength: area.value.length,
        renderedLines: Math.round(area.scrollHeight / (parseFloat(cs.lineHeight) || 1)),
        scrollHeight: area.scrollHeight,
        computed: { fontFamily: cs.fontFamily, fontSize: cs.fontSize, fontWeight: cs.fontWeight, lineHeight: cs.lineHeight, letterSpacing: cs.letterSpacing, wordSpacing: cs.wordSpacing, textAlign: cs.textAlign, textIndent: cs.textIndent, transform: cs.transform, zoom: (cs as unknown as { zoom?: string }).zoom ?? null, width: cs.width, height: cs.height },
        caret: fitted.caret,
      },
      fit: { letterSpacingPx: fitted.spacing, fontSizePx: fitted.fontSize, perLine: fitted.measuredLines },
      pdfjsTextLayerSpansCss: spans.slice(0, 60),
    };
  }

  /** A one-line editor on the empty page, 12 pt Helvetica; the text becomes real page content when it is applied. */
  private openNew(layer: HTMLElement, pageElement: HTMLElement, page: number, listing: TextRunListing, click: MouseEvent): void {
    this.closeEditor();
    const doc = layer.ownerDocument;
    const rect = pageElement.getBoundingClientRect();
    const scale = rect.width / listing.pageWidth;
    const input = doc.createElement('input');
    input.type = 'text';
    input.className = 'pw-newtext';
    input.setAttribute('aria-label', 'New text');
    input.maxLength = 500;
    const size = 12 * scale;
    const x = (click.clientX - rect.left) / scale;
    const y = (click.clientY - rect.top) / scale;
    Object.assign(input.style, { position: 'absolute', left: `${(x / listing.pageWidth) * 100}%`, top: `calc(${(y / listing.pageHeight) * 100}% - ${size * 0.75}px)`, width: `${Math.max(120, 200 * scale)}px`, font: `${size}px Helvetica, Arial, sans-serif`, lineHeight: '1.2', padding: '0', border: '1px solid #3b82f6', background: '#fff', color: '#000', outline: 'none', zIndex: '6', pointerEvents: 'auto' });
    let done = false;
    const finish = (apply: boolean): void => {
      if (done) return;
      done = true;
      const value = input.value.replace(/\s+/g, ' ').trim();
      this.closeEditor();
      if (apply && value !== '') this.options.add(page, x, y, value);
    };
    input.addEventListener('keydown', (event) => {
      event.stopPropagation();
      if (event.key === 'Enter' && !event.isComposing) (event.preventDefault(), finish(true));
      else if (event.key === 'Escape') (event.preventDefault(), finish(false));
    });
    input.addEventListener('blur', () => finish(true));
    layer.append(input);
    this.editor = input as unknown as HTMLTextAreaElement;
    input.focus();
  }

  private closeEditor(): void {
    const input = this.editor;
    this.editor = null;
    input?.remove();
    this.bar?.remove();
    this.bar = null;
    this.placing?.remove();
    this.placing = null;
    this.frame?.remove();
    this.frame = null;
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
