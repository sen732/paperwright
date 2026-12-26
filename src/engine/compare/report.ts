/**
 * The comparison report: a PDF for filing and printing (Latin text; other scripts are replaced by "?" and the report says how
 * many), a self-contained HTML page (every script of the world, no scripts in it), and JSON for other programs. The structural
 * findings and the visual findings are in separate sections, and the report says what each can and cannot tell.
 */

import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import type { Change, ChangeKind, CompareResult, ExtraChange, ExtraGroup } from './types';
import type { VisualRegion } from './visual';

export interface ReportVisual {
  /** Pictures of the two pages and of the differences, as PNG (any may be missing). */
  a?: Uint8Array;
  b?: Uint8Array;
  overlay?: Uint8Array;
  /** Size of the pictures, in pixels, and the resolution they were drawn at (pixels per point). */
  width?: number;
  height?: number;
  regions: VisualRegion[];
  changedPixels: number;
  ratio: number;
}

export interface ReportInput {
  result: CompareResult;
  nameA: string;
  nameB: string;
  /** Local time of the report, as text (given by the caller so that the same input gives the same report). */
  when: string;
  /** Visual results by index into `result.pairs`. */
  visuals?: Map<number, ReportVisual>;
  /** Set when the visual comparison could not be run or was limited, to say so in the report. */
  visualNote?: string;
}

export const KIND_LABEL: Record<ChangeKind, string> = {
  'text-added': 'Text added',
  'text-removed': 'Text removed',
  'text-modified': 'Text changed',
  'text-moved': 'Text moved',
  'font-changed': 'Typeface changed',
  'size-changed': 'Text size changed',
  'style-changed': 'Style changed',
  'position-changed': 'Position changed',
  'picture-added': 'Picture added',
  'picture-removed': 'Picture removed',
  'picture-replaced': 'Picture replaced',
  'picture-moved': 'Picture moved',
  'shape-added': 'Shapes added',
  'shape-removed': 'Shapes removed',
  'shape-moved': 'Shapes moved',
  'page-size-changed': 'Page size changed',
};

export const GROUP_LABEL: Record<ExtraGroup, string> = { comment: 'Comments', field: 'Form fields', bookmark: 'Bookmarks', file: 'Attached files', property: 'Document properties' };
export const EXTRA_WORD: Record<ExtraChange['change'], string> = { added: 'Added', removed: 'Removed', changed: 'Changed' };
const extraGroups = (result: CompareResult): Array<[string, ExtraChange[]]> => (Object.keys(GROUP_LABEL) as ExtraGroup[]).map((g): [string, ExtraChange[]] => [GROUP_LABEL[g], result.extras.filter((x) => x.group === g)]).filter(([, list]) => list.length > 0);
/** Where an extra difference is, or an empty text for one that is not on a page. */
export const extraPlace = (x: ExtraChange): string => (x.pageA === null && x.pageB === null ? '' : pageText(x.pageA, x.pageB));

const COLOUR: Record<string, [number, number, number]> = { added: [0.05, 0.5, 0.2], removed: [0.75, 0.1, 0.1], changed: [0.8, 0.5, 0], moved: [0.1, 0.3, 0.75] };
export const tone = (kind: ChangeKind): 'added' | 'removed' | 'changed' | 'moved' => (/added/.test(kind) ? 'added' : /removed/.test(kind) ? 'removed' : /moved/.test(kind) ? 'moved' : 'changed');

const pageText = (a: number | null, b: number | null): string => (a !== null && b !== null ? (a === b ? `page ${a}` : `page ${a} → ${b}`) : a !== null ? `page ${a} (first only)` : `page ${b} (second only)`);

export function describePair(result: CompareResult, i: number): string {
  const p = result.pairs[i] as CompareResult['pairs'][number];
  return pageText(p.a === null ? null : p.a + 1, p.b === null ? null : p.b + 1);
}

// ------------------------------------------------------------------ JSON

export function reportJson(input: ReportInput): string {
  const { result } = input;
  return JSON.stringify(
    {
      generator: 'Paperwright document comparison',
      when: input.when,
      documents: { first: input.nameA, second: input.nameB },
      options: result.options,
      summary: result.summary,
      warnings: result.warnings,
      note: 'Structural findings come from the content of the files. Visual findings come from comparing drawings of the pages and say only that something looks different.',
      pages: result.pairs.map((p, i) => ({
        first: p.a === null ? null : p.a + 1,
        second: p.b === null ? null : p.b + 1,
        relation: p.kind,
        similarity: Math.round(p.similarity * 1000) / 1000,
        identical: p.identical,
        visual: input.visuals?.get(i) ? { changedPixels: (input.visuals.get(i) as ReportVisual).changedPixels, ratio: (input.visuals.get(i) as ReportVisual).ratio, regions: (input.visuals.get(i) as ReportVisual).regions.filter((r) => r.kind === 'change').length } : null,
        changes: p.changes,
      })),
      changes: result.changes.map((c) => ({ id: c.id, kind: c.kind, firstPage: c.pageA, secondPage: c.pageB, before: c.before, after: c.after, detail: c.detail, recognizedText: c.fromOcr })),
      otherDifferences: result.extras.map((x) => ({ kind: x.group, change: x.change, firstPage: x.pageA, secondPage: x.pageB, before: x.before, after: x.after, detail: x.detail })),
    },
    null,
    2,
  );
}

// ------------------------------------------------------------------ HTML

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const b64 = (bytes: Uint8Array): string => {
  let out = '';
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(out);
};

export function reportHtml(input: ReportInput): string {
  const { result } = input;
  const s = result.summary;
  const rows = (Object.keys(s.counts) as ChangeKind[]).filter((k) => s.counts[k] > 0).map((k) => `<tr><td>${esc(KIND_LABEL[k])}</td><td class="n">${s.counts[k]}</td></tr>`);
  const out: string[] = [];
  out.push(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Comparison of ${esc(input.nameA)} and ${esc(input.nameB)}</title>`);
  out.push(`<style>body{font:14px/1.45 system-ui,Segoe UI,Arial,sans-serif;margin:2rem auto;max-width:62rem;padding:0 1rem;color:#1b1b1b}h1{font-size:1.6rem}h2{margin-top:2rem;border-bottom:1px solid #ccc;padding-bottom:.2rem}table{border-collapse:collapse}td,th{padding:.25rem .7rem;border-bottom:1px solid #e3e3e3;text-align:left;vertical-align:top}td.n{text-align:right}.added{color:#0d7f33}.removed{color:#b81a1a}.changed{color:#a86400}.moved{color:#1a4dbf}.tag{font-weight:600}.warn{background:#fff6dd;border:1px solid #e8cf80;padding:.5rem .8rem;margin:.4rem 0}.pair{margin-top:1.4rem}.pair h3{margin-bottom:.2rem}.imgs{display:flex;gap:.6rem;flex-wrap:wrap}.imgs figure{margin:0}.imgs img{max-width:19rem;border:1px solid #bbb}.imgs figcaption{font-size:.8rem;color:#555}del{background:#fbd5d5}ins{background:#d3f1dc;text-decoration:none}@media print{.pair{break-inside:avoid}}</style></head><body>`);
  out.push(`<h1>Document comparison</h1><table><tr><th>First document</th><td>${esc(input.nameA)} (${s.pagesA} page${s.pagesA === 1 ? '' : 's'})</td></tr><tr><th>Second document</th><td>${esc(input.nameB)} (${s.pagesB} page${s.pagesB === 1 ? '' : 's'})</td></tr><tr><th>Made</th><td>${esc(input.when)} by Paperwright, offline</td></tr></table>`);
  out.push(`<h2>Summary</h2><p>${s.total} difference${s.total === 1 ? '' : 's'} found. ${s.identicalPages} of ${s.pairedPages} paired page${s.pairedPages === 1 ? '' : 's'} have no structural difference. ${s.pagesAdded} page${s.pagesAdded === 1 ? '' : 's'} added, ${s.pagesRemoved} removed, ${s.pagesMoved} moved. About ${s.wordsAdded} word${s.wordsAdded === 1 ? '' : 's'} added and ${s.wordsRemoved} removed.</p>`);
  out.push(rows.length ? `<table>${rows.join('')}</table>` : '<p>No structural differences.</p>');
  out.push(`<h2>Reading this report</h2><p><b>Structural differences</b> are read from the content of the two files: words, typefaces, sizes, positions, pictures and drawn shapes. <b>Visual differences</b> are found by drawing both pages and comparing the pictures; they say that something looks different and where, not what changed, and shifts of an edge by about a pixel are ignored. Text that comes from a recognized-text layer may contain recognition mistakes. Colours of text and shapes are compared only visually.</p>`);
  if (result.warnings.length) out.push(`<h2>Warnings</h2>${result.warnings.map((w) => `<div class="warn">${esc(w)}</div>`).join('')}`);
  out.push(`<h2>Pages</h2><table><tr><th>First</th><th>Second</th><th>Relation</th><th>Structural</th><th>Visual</th></tr>`);
  result.pairs.forEach((p, i) => {
    const v = input.visuals?.get(i);
    const vis = v ? (v.regions.some((r) => r.kind === 'change') ? `${v.regions.filter((r) => r.kind === 'change').length} area${v.regions.filter((r) => r.kind === 'change').length === 1 ? '' : 's'}` : 'none') : '–';
    out.push(`<tr><td>${p.a === null ? '–' : p.a + 1}</td><td>${p.b === null ? '–' : p.b + 1}</td><td>${p.kind}${p.note ? ` – ${esc(p.note)}` : ''}</td><td>${p.changes.length ? `${p.changes.length} difference${p.changes.length === 1 ? '' : 's'}` : p.kind === 'added' || p.kind === 'removed' ? '' : 'none'}</td><td>${vis}</td></tr>`);
  });
  out.push('</table><h2>Structural differences</h2>');
  result.pairs.forEach((p, i) => {
    if (p.changes.length === 0 && !(input.visuals?.get(i)?.overlay)) return;
    out.push(`<div class="pair"><h3>${esc(describePair(result, i))}</h3>`);
    if (p.changes.length) out.push('<table>');
    for (const id of p.changes) {
      const c = result.changes[id] as Change;
      let body = esc(c.detail);
      if (c.kind === 'text-modified') body = `<del>${esc(c.before)}</del> → <ins>${esc(c.after)}</ins>`;
      else if (c.kind === 'text-removed' && c.before) body = `<del>${esc(c.before)}</del>`;
      else if (c.kind === 'text-added' && c.after) body = `<ins>${esc(c.after)}</ins>`;
      out.push(`<tr><td class="tag ${tone(c.kind)}">${esc(KIND_LABEL[c.kind])}</td><td>${body}${c.fromOcr ? ' <i>(recognized text)</i>' : ''}</td></tr>`);
    }
    if (p.changes.length) out.push('</table>');
    const v = input.visuals?.get(i);
    if (v && (v.a || v.b || v.overlay)) {
      out.push('<div class="imgs">');
      if (v.a) out.push(`<figure><img alt="First document, ${esc(describePair(result, i))}" src="data:image/png;base64,${b64(v.a)}"><figcaption>First</figcaption></figure>`);
      if (v.b) out.push(`<figure><img alt="Second document, ${esc(describePair(result, i))}" src="data:image/png;base64,${b64(v.b)}"><figcaption>Second</figcaption></figure>`);
      if (v.overlay) out.push(`<figure><img alt="Visual differences, ${esc(describePair(result, i))}" src="data:image/png;base64,${b64(v.overlay)}"><figcaption>Visual differences (red: only in the first, green: only in the second)</figcaption></figure>`);
      out.push('</div>');
    }
    out.push('</div>');
  });
  if (result.options.extras) {
    out.push('<h2>Comments, form fields, bookmarks, attached files and properties</h2>');
    const groups = extraGroups(result);
    if (groups.length === 0) out.push('<p>No differences.</p>');
    for (const [label, list] of groups) out.push(`<h3>${esc(label)}</h3><table>${list.map((x) => `<tr><td class="tag ${x.change}">${EXTRA_WORD[x.change]}</td><td>${esc(extraPlace(x))}</td><td>${esc(x.detail)}</td></tr>`).join('')}</table>`);
  }
  if (input.visualNote) out.push(`<p><i>${esc(input.visualNote)}</i></p>`);
  out.push('</body></html>');
  return out.join('\n');
}

// ------------------------------------------------------------------ PDF

class Writer {
  page!: PDFPage;
  y = 0;
  readonly margin = 50;
  replaced = 0;
  constructor(
    readonly doc: PDFDocument,
    readonly font: PDFFont,
    readonly bold: PDFFont,
    readonly size: [number, number] = [595.28, 841.89],
  ) {
    this.newPage();
  }
  newPage(): void {
    this.page = this.doc.addPage(this.size);
    this.y = this.size[1] - this.margin;
  }
  safe(text: string): string {
    let out = '';
    for (const ch of text.normalize('NFKC')) {
      const code = ch.codePointAt(0) as number;
      if (ch === '\n' || ch === '\t') out += ' ';
      else if (code >= 32 && code < 127) out += ch;
      else if (code >= 160 && code <= 255) out += ch;
      else if (/[‘’]/.test(ch)) out += "'";
      else if (/[“”]/.test(ch)) out += '"';
      else if (/[–—−]/.test(ch)) out += '-';
      else if (ch === '…') out += '...';
      else if (ch === '→') out += '->';
      else if (/\s/.test(ch)) out += ' ';
      else {
        out += '?';
        this.replaced++;
      }
    }
    return out;
  }
  need(h: number): void {
    if (this.y - h < this.margin) this.newPage();
  }
  line(text: string, opts: { size?: number; bold?: boolean; colour?: [number, number, number]; indent?: number; gap?: number } = {}): void {
    const size = opts.size ?? 10;
    const font = opts.bold ? this.bold : this.font;
    const indent = opts.indent ?? 0;
    const width = this.size[0] - this.margin * 2 - indent;
    const words = this.safe(text).split(' ');
    let cur = '';
    const lines: string[] = [];
    for (const w of words) {
      const t = cur ? `${cur} ${w}` : w;
      if (font.widthOfTextAtSize(t, size) > width && cur) {
        lines.push(cur);
        cur = w;
      } else cur = t;
    }
    if (cur) lines.push(cur);
    for (const l of lines) {
      this.need(size * 1.35);
      this.y -= size * 1.35;
      const c = opts.colour ?? [0.1, 0.1, 0.1];
      this.page.drawText(l, { x: this.margin + indent, y: this.y, size, font, color: rgb(c[0], c[1], c[2]) });
    }
    this.y -= opts.gap ?? 0;
  }
}

export async function reportPdf(input: ReportInput): Promise<{ bytes: Uint8Array; replacedCharacters: number }> {
  const { result } = input;
  const doc = await PDFDocument.create();
  doc.setTitle(`Comparison of ${input.nameA} and ${input.nameB}`.slice(0, 200));
  doc.setProducer('Paperwright');
  doc.setCreator('Paperwright');
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const w = new Writer(doc, font, bold);
  const s = result.summary;
  w.line('Document comparison', { size: 20, bold: true, gap: 8 });
  w.line(`First document: ${input.nameA} (${s.pagesA} page${s.pagesA === 1 ? '' : 's'})`);
  w.line(`Second document: ${input.nameB} (${s.pagesB} page${s.pagesB === 1 ? '' : 's'})`);
  w.line(`Made ${input.when} by Paperwright, offline.`, { gap: 10 });
  w.line('Summary', { size: 14, bold: true, gap: 3 });
  w.line(`${s.total} difference${s.total === 1 ? '' : 's'} found. ${s.identicalPages} of ${s.pairedPages} paired page${s.pairedPages === 1 ? '' : 's'} have no structural difference. ${s.pagesAdded} added, ${s.pagesRemoved} removed, ${s.pagesMoved} moved. About ${s.wordsAdded} words added and ${s.wordsRemoved} removed.`, { gap: 4 });
  for (const k of Object.keys(s.counts) as ChangeKind[]) if (s.counts[k] > 0) w.line(`${KIND_LABEL[k]}: ${s.counts[k]}`, { indent: 12 });
  w.y -= 8;
  w.line('Reading this report', { size: 14, bold: true, gap: 3 });
  w.line('Structural differences are read from the content of the two files: words, typefaces, sizes, positions, pictures and drawn shapes. Visual differences are found by drawing both pages and comparing the pictures; they say that something looks different and where, not what changed, and shifts of an edge by about a pixel are ignored. Text from a recognized-text layer may contain recognition mistakes. Colours of text and shapes are compared only visually.', { gap: 8 });
  if (result.warnings.length) {
    w.line('Warnings', { size: 14, bold: true, gap: 3 });
    for (const x of result.warnings.slice(0, 60)) w.line(`- ${x}`, { indent: 6, colour: [0.55, 0.35, 0] });
    if (result.warnings.length > 60) w.line(`... and ${result.warnings.length - 60} more.`, { indent: 6 });
    w.y -= 8;
  }
  w.line('Pages', { size: 14, bold: true, gap: 3 });
  result.pairs.forEach((p, i) => {
    const v = input.visuals?.get(i);
    const vis = v ? ` | visual: ${v.regions.filter((r) => r.kind === 'change').length} area(s)` : '';
    w.line(`${describePair(result, i)}: ${p.kind}${p.note ? ` (${p.note})` : ''} | structural: ${p.changes.length}${vis}`, { indent: 6, size: 9 });
  });
  w.y -= 8;
  w.line('Structural differences', { size: 14, bold: true, gap: 3 });
  if (result.changes.length === 0) w.line('None.', { indent: 6 });
  const LIMIT = 3000;
  let shown = 0;
  result.pairs.forEach((p, i) => {
    if (p.changes.length === 0) return;
    w.need(40);
    w.line(describePair(result, i), { bold: true, gap: 1 });
    for (const id of p.changes) {
      if (shown++ >= LIMIT) return;
      const c = result.changes[id] as Change;
      const col = COLOUR[tone(c.kind)] as [number, number, number];
      let text = c.detail;
      if (c.kind === 'text-modified') text = `"${c.before.slice(0, 300)}" -> "${c.after.slice(0, 300)}"`;
      else if (c.kind === 'text-removed' && c.before) text = `"${c.before.slice(0, 400)}"`;
      else if (c.kind === 'text-added' && c.after) text = `"${c.after.slice(0, 400)}"`;
      w.line(`${KIND_LABEL[c.kind]}${c.fromOcr ? ' (recognized text)' : ''}: ${text}`, { indent: 10, size: 9, colour: col });
    }
    w.y -= 4;
  });
  if (shown >= LIMIT) w.line(`The list stops after ${LIMIT} differences; the HTML and JSON reports hold all of them.`, { bold: true });

  if (result.options.extras) {
    w.y -= 8;
    w.line('Comments, form fields, bookmarks, attached files and properties', { size: 14, bold: true, gap: 3 });
    const groups = extraGroups(result);
    if (groups.length === 0) w.line('No differences.', { indent: 6 });
    for (const [label, list] of groups) {
      w.need(40);
      w.line(`${label} (${list.length})`, { bold: true, gap: 1 });
      for (const x of list.slice(0, 1000)) w.line(`${EXTRA_WORD[x.change]}${extraPlace(x) ? `, ${extraPlace(x)}` : ''}: ${x.detail}`, { indent: 10, size: 9, colour: COLOUR[x.change] as [number, number, number] });
      if (list.length > 1000) w.line(`... and ${list.length - 1000} more; the HTML and JSON reports hold all of them.`, { indent: 10, bold: true });
      w.y -= 4;
    }
  }

  // visual pages
  const withImages = [...(input.visuals?.entries() ?? [])].filter(([, v]) => v.a || v.b || v.overlay).sort((p, q) => p[0] - q[0]);
  if (withImages.length || input.visualNote) {
    w.newPage();
    w.line('Visual comparison', { size: 14, bold: true, gap: 3 });
    w.line('Red marks ink that is only in the first document, green ink only in the second. This comparison looks at pictures of the pages, so it cannot say what changed.', { gap: 6 });
    if (input.visualNote) w.line(input.visualNote, { gap: 6, colour: [0.55, 0.35, 0] });
  }
  for (const [i, v] of withImages) {
    const pics = [v.a, v.b, v.overlay].filter((x): x is Uint8Array => !!x);
    const embedded = [];
    for (const png of pics) embedded.push(await doc.embedPng(png));
    const labels = ['First', 'Second', 'Differences'].filter((_, k) => [v.a, v.b, v.overlay][k]);
    const room = w.size[0] - w.margin * 2;
    const each = (room - 10 * (embedded.length - 1)) / embedded.length;
    const first = embedded[0];
    if (!first) continue;
    const h = (each * first.height) / first.width;
    w.need(h + 36);
    w.line(describePair(result, i), { bold: true, gap: 2 });
    w.y -= h;
    embedded.forEach((img, k) => {
      const x = w.margin + k * (each + 10);
      w.page.drawImage(img, { x, y: w.y, width: each, height: (each * img.height) / img.width });
      w.page.drawRectangle({ x, y: w.y, width: each, height: (each * img.height) / img.width, borderColor: rgb(0.7, 0.7, 0.7), borderWidth: 0.5 });
      w.page.drawText(labels[k] as string, { x, y: w.y - 9, size: 7, font, color: rgb(0.35, 0.35, 0.35) });
    });
    w.y -= 18;
  }
  if (w.replaced > 0) {
    w.need(30);
    w.line(`${w.replaced} character${w.replaced === 1 ? '' : 's'} outside the Latin alphabets could not be written in this PDF and are shown as "?". The HTML report has the full text.`, { colour: [0.55, 0.35, 0] });
  }
  return { bytes: await doc.save(), replacedCharacters: w.replaced };
}
