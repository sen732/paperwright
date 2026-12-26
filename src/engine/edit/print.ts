/**
 * Print-production changes (MASTER-VISION section 13). Each one changes what it says and nothing else:
 *
 *  - set-boxes: MediaBox, CropBox, TrimBox, BleedBox, ArtBox, with the nesting rules checked.
 *  - set-bleed: defines the bleed. Either the BleedBox only (the page already has artwork out there), or the page is made larger
 *    around the trim so the bleed has room. Paperwright never invents artwork: an enlarged page has nothing in the new margin
 *    unless the file already drew something there, and the result says so.
 *  - add-marks: trim marks, registration marks and colour bars drawn in the margin around the bleed, as artifacts, on top of
 *    the page's own content, which is wrapped so it cannot affect them and is not changed.
 *  - set-output-intent: records the printing condition and ICC profile the file was prepared for (profile supplied by the user).
 *    It does not convert any colour. It is not PDF/X identification.
 *  - set-trapped: the Trapped entry.
 *
 * What it does not do: convert colours (RGB to CMYK), flatten transparency, embed missing fonts, or write PDF/X identification.
 * Preparing a file for PDF/X in one step is in pdfx.ts.
 */

import { PDFArray, PDFDict, PDFHexString, PDFName, PDFNumber, PDFRef, PDFString, type PDFContext, type PDFDocument, type PDFObject } from 'pdf-lib';
import { PaperwrightError } from '../../shared/errors';
import { parseIcc } from './preflight';
import { readBox, writeBox, type Rect } from './page-boxes';
import { N, arrayOf, currentPages, dictOf, items, nameOf, numberOf, resolve } from './pdf-objects';

export interface BoxRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export type PrintAction =
  | { type: 'set-boxes'; pages: number[] | 'all'; boxes: Partial<Record<'media' | 'crop' | 'trim' | 'bleed' | 'art', BoxRect | null>> }
  | { type: 'set-bleed'; pages: number[] | 'all'; amount: number; mode: 'boxes' | 'enlarge' }
  | { type: 'add-marks'; pages: number[] | 'all'; trimMarks: boolean; registration: boolean; colourBars: boolean; colour: 'registration' | 'black'; offset?: number; length?: number }
  | { type: 'set-output-intent'; standard: 'GTS_PDFX' | 'GTS_PDFA1' | 'ISO_PDFE1'; profile: Uint8Array; identifier: string; info?: string; registry?: string }
  | { type: 'remove-output-intents' }
  | { type: 'set-trapped'; value: 'True' | 'False' | 'Unknown' };

const refuse = (why: string): PaperwrightError => new PaperwrightError('edit-refused-unsupported', why);
const bad = (why: string): PaperwrightError => new PaperwrightError('edit-invalid-selection', why);
const MAX_SIZE = 14400;
const fmt = (n: number): string => String(Math.round(n * 1e4) / 1e4);

function selected(doc: PDFDocument, pages: number[] | 'all'): Array<{ index: number; ref: PDFRef; node: PDFDict }> {
  const all = currentPages(doc.context, doc.catalog).map((p, index) => ({ index, ...p }));
  if (pages === 'all') return all;
  if (!Array.isArray(pages) || pages.length === 0) throw bad('no pages were selected');
  return pages.map((i) => {
    const p = all[i];
    if (!p) throw bad(`page ${i + 1} does not exist`);
    return p;
  });
}

function inheritedBox(ctx: PDFContext, page: PDFDict, name: string): Rect | null {
  let d: PDFDict | undefined = page;
  for (let i = 0; d && i < 40; i++) {
    if (d.has(N(name))) return readBox(ctx, d, name);
    d = dictOf(ctx, d.get(N('Parent')));
  }
  return null;
}

const contains = (outer: Rect, inner: Rect, tol = 0.001): boolean => inner.x0 >= outer.x0 - tol && inner.y0 >= outer.y0 - tol && inner.x1 <= outer.x1 + tol && inner.y1 <= outer.y1 + tol;
const valid = (r: BoxRect): boolean => [r.x0, r.y0, r.x1, r.y1].every((v) => Number.isFinite(v) && Math.abs(v) <= MAX_SIZE * 2) && r.x1 - r.x0 >= 3 && r.y1 - r.y0 >= 3 && r.x1 - r.x0 <= MAX_SIZE && r.y1 - r.y0 <= MAX_SIZE;

export function applyPrintAction(doc: PDFDocument, action: PrintAction): string[] {
  switch (action.type) {
    case 'set-boxes': return setBoxes(doc, action);
    case 'set-bleed': return setBleed(doc, action);
    case 'add-marks': return addMarks(doc, action);
    case 'set-output-intent': return setOutputIntent(doc, action);
    case 'remove-output-intents': {
      const had = items(arrayOf(doc.context, doc.catalog.get(N('OutputIntents')))).length;
      if (had === 0) throw bad('the file has no output intents');
      doc.catalog.delete(N('OutputIntents'));
      return [`Removed ${had} output intent${had === 1 ? '' : 's'}. Colours were not changed.`];
    }
    case 'set-trapped': {
      if (!['True', 'False', 'Unknown'].includes(action.value)) throw bad('Trapped must be True, False or Unknown');
      let info = dictOf(doc.context, doc.context.trailerInfo.Info);
      if (!info) {
        info = doc.context.obj({}) as PDFDict;
        doc.context.trailerInfo.Info = doc.context.register(info);
      }
      info.set(N('Trapped'), N(action.value));
      return [`Trapped set to ${action.value}. No trapping was applied to the artwork.`];
    }
    default: throw bad('unknown print action');
  }
}

function setBoxes(doc: PDFDocument, a: Extract<PrintAction, { type: 'set-boxes' }>): string[] {
  const ctx = doc.context;
  const keys = Object.keys(a.boxes) as Array<keyof typeof a.boxes>;
  if (keys.length === 0) throw bad('no box was given');
  const names = { media: 'MediaBox', crop: 'CropBox', trim: 'TrimBox', bleed: 'BleedBox', art: 'ArtBox' } as const;
  for (const k of keys) {
    const v = a.boxes[k];
    if (v === undefined) continue;
    if (v === null) {
      if (k === 'media') throw bad('the MediaBox cannot be removed');
    } else if (!valid(v)) throw bad(`the ${names[k]} is not a usable rectangle (at least 3 points each way)`);
  }
  const out: string[] = [];
  for (const p of selected(doc, a.pages)) {
    const before = { media: inheritedBox(ctx, p.node, 'MediaBox'), crop: inheritedBox(ctx, p.node, 'CropBox'), trim: readBox(ctx, p.node, 'TrimBox'), bleed: readBox(ctx, p.node, 'BleedBox'), art: readBox(ctx, p.node, 'ArtBox') };
    const next: Record<string, Rect | null> = { ...before };
    for (const k of keys) {
      const v = a.boxes[k];
      if (v !== undefined) next[k] = v === null ? null : { x0: Math.min(v.x0, v.x1), y0: Math.min(v.y0, v.y1), x1: Math.max(v.x0, v.x1), y1: Math.max(v.y0, v.y1) };
    }
    const media = next.media as Rect | null;
    if (!media) throw bad(`page ${p.index + 1} has no MediaBox`);
    for (const k of ['crop', 'trim', 'bleed', 'art'] as const) {
      const r = next[k];
      if (r && !contains(media, r)) throw bad(`the ${names[k]} of page ${p.index + 1} would reach outside its MediaBox`);
    }
    if (next.trim && next.bleed && !contains(next.bleed as Rect, next.trim as Rect)) throw bad(`the TrimBox of page ${p.index + 1} would not be inside its BleedBox`);
    for (const k of keys) {
      const v = next[k];
      if (v === null) p.node.delete(N(names[k]));
      else if (v && !(before[k] && same(before[k] as Rect, v))) writeBox(ctx, p.node, names[k], v);
    }
    out.push(`Page ${p.index + 1}: ${keys.map((k) => names[k]).join(', ')} updated.`);
  }
  return out.length > 4 ? [`${out.length} pages updated: ${keys.map((k) => names[k]).join(', ')}.`] : out;
}

const same = (a: Rect, b: Rect): boolean => Math.abs(a.x0 - b.x0) < 1e-6 && Math.abs(a.y0 - b.y0) < 1e-6 && Math.abs(a.x1 - b.x1) < 1e-6 && Math.abs(a.y1 - b.y1) < 1e-6;

export function visibleBox(ctx: PDFContext, node: PDFDict): Rect {
  const media = inheritedBox(ctx, node, 'MediaBox') ?? { x0: 0, y0: 0, x1: 612, y1: 792 };
  const crop = inheritedBox(ctx, node, 'CropBox');
  if (!crop) return media;
  return { x0: Math.max(media.x0, crop.x0), y0: Math.max(media.y0, crop.y0), x1: Math.min(media.x1, crop.x1), y1: Math.min(media.y1, crop.y1) };
}

function setBleed(doc: PDFDocument, a: Extract<PrintAction, { type: 'set-bleed' }>): string[] {
  const ctx = doc.context;
  if (!(a.amount > 0 && a.amount <= 144)) throw bad('the bleed must be more than 0 and at most 144 points (2 inches)');
  const out: string[] = [];
  let enlarged = 0;
  for (const p of selected(doc, a.pages)) {
    const trim = readBox(ctx, p.node, 'TrimBox') ?? visibleBox(ctx, p.node);
    const media = inheritedBox(ctx, p.node, 'MediaBox') ?? visibleBox(ctx, p.node);
    const want: Rect = { x0: trim.x0 - a.amount, y0: trim.y0 - a.amount, x1: trim.x1 + a.amount, y1: trim.y1 + a.amount };
    if (a.mode === 'boxes') {
      if (!contains(media, want)) throw refuse(`Page ${p.index + 1} has no room for a ${fmt(a.amount)} pt bleed around its trim: the MediaBox would have to be larger. Choose "make the page larger" to add the room.`);
      writeBox(ctx, p.node, 'TrimBox', trim);
      writeBox(ctx, p.node, 'BleedBox', want);
      out.push(`Page ${p.index + 1}: TrimBox and BleedBox set (${fmt(a.amount)} pt bleed).`);
    } else {
      const grown: Rect = { x0: Math.min(media.x0, want.x0), y0: Math.min(media.y0, want.y0), x1: Math.max(media.x1, want.x1), y1: Math.max(media.y1, want.y1) };
      writeBox(ctx, p.node, 'TrimBox', trim);
      writeBox(ctx, p.node, 'BleedBox', want);
      if (!same(grown, media)) {
        writeBox(ctx, p.node, 'MediaBox', grown);
        enlarged++;
      }
      // a CropBox that was the old page would hide the bleed
      if (p.node.has(N('CropBox'))) writeBox(ctx, p.node, 'CropBox', grown);
      out.push(`Page ${p.index + 1}: bleed ${fmt(a.amount)} pt defined around the trim.`);
    }
    for (const k of ['ArtBox']) {
      const r = readBox(ctx, p.node, k);
      if (r && !contains(inheritedBox(ctx, p.node, 'MediaBox') as Rect, r)) writeBox(ctx, p.node, k, trim);
    }
  }
  const summary = out.length > 4 ? [`Bleed defined on ${out.length} pages.`] : out;
  if (a.mode === 'enlarge' && enlarged > 0) summary.push(`${enlarged} page${enlarged === 1 ? ' was' : 's were'} made larger. The new margin is empty unless the file already drew something there: extend backgrounds and pictures to the bleed in the source application.`);
  if (a.mode === 'boxes') summary.push('Only the boxes were set; the artwork was not changed. Make sure backgrounds and pictures really extend to the bleed.');
  return summary;
}

function addMarks(doc: PDFDocument, a: Extract<PrintAction, { type: 'add-marks' }>): string[] {
  const ctx = doc.context;
  if (!a.trimMarks && !a.registration && !a.colourBars) throw bad('choose at least one kind of mark');
  const offset = a.offset ?? 9;
  const length = a.length ?? 18;
  if (!(offset >= 0 && offset <= 72 && length >= 6 && length <= 72)) throw bad('the mark offset must be 0–72 points and its length 6–72 points');
  const pageList = selected(doc, a.pages);
  const out: string[] = [];
  const colourOps = (): { fill: string; stroke: string; setup: (page: PDFDict) => string } => {
    if (a.colour === 'black') return { fill: '0 0 0 1 k', stroke: '0 0 0 1 K', setup: () => '' };
    return { fill: '/PWReg cs 1 scn', stroke: '/PWReg CS 1 SCN', setup: (page) => (ensureRegistration(ctx, page), '') };
  };
  const c = colourOps();
  for (const p of pageList) {
    const trim = readBox(ctx, p.node, 'TrimBox') ?? visibleBox(ctx, p.node);
    const bleed = readBox(ctx, p.node, 'BleedBox') ?? trim;
    const media = inheritedBox(ctx, p.node, 'MediaBox') ?? visibleBox(ctx, p.node);
    const bleedOut = { left: trim.x0 - bleed.x0, bottom: trim.y0 - bleed.y0, right: bleed.x1 - trim.x1, top: bleed.y1 - trim.y1 };
    const start = (b: number): number => Math.max(offset, b + 3);
    const bar = a.colourBars ? 12 : 0;
    const needed = {
      left: start(bleedOut.left) + length,
      bottom: start(bleedOut.bottom) + Math.max(length, a.colourBars ? bar + 4 : 0),
      right: start(bleedOut.right) + length,
      top: start(bleedOut.top) + length,
    };
    const grown: Rect = {
      x0: Math.min(media.x0, trim.x0 - needed.left),
      y0: Math.min(media.y0, trim.y0 - needed.bottom),
      x1: Math.max(media.x1, trim.x1 + needed.right),
      y1: Math.max(media.y1, trim.y1 + needed.top),
    };
    if (grown.x1 - grown.x0 > MAX_SIZE || grown.y1 - grown.y0 > MAX_SIZE) throw refuse(`Page ${p.index + 1} would become larger than the 200-inch PDF limit.`);
    c.setup(p.node);
    const ops: string[] = ['q', '0.25 w', '[] 0 d', '0 J', c.stroke, c.fill];
    const line = (x1: number, y1: number, x2: number, y2: number): void => void ops.push(`${fmt(x1)} ${fmt(y1)} m ${fmt(x2)} ${fmt(y2)} l S`);
    if (a.trimMarks) {
      const corners: Array<[number, number, number, number]> = [
        [trim.x0, trim.y0, -1, -1],
        [trim.x1, trim.y0, 1, -1],
        [trim.x0, trim.y1, -1, 1],
        [trim.x1, trim.y1, 1, 1],
      ];
      for (const [cx, cy, sx, sy] of corners) {
        const hs = start(sx < 0 ? bleedOut.left : bleedOut.right);
        const vs = start(sy < 0 ? bleedOut.bottom : bleedOut.top);
        line(cx + sx * hs, cy, cx + sx * (hs + length), cy);
        line(cx, cy + sy * vs, cx, cy + sy * (vs + length));
      }
    }
    if (a.registration) {
      const r = 4;
      const mid = { x: (trim.x0 + trim.x1) / 2, y: (trim.y0 + trim.y1) / 2 };
      const targets: Array<[number, number]> = [
        [mid.x, trim.y0 - start(bleedOut.bottom) - length / 2],
        [mid.x, trim.y1 + start(bleedOut.top) + length / 2],
        [trim.x0 - start(bleedOut.left) - length / 2, mid.y],
        [trim.x1 + start(bleedOut.right) + length / 2, mid.y],
      ];
      for (const [tx, ty] of targets) {
        const k = 0.5523 * r;
        ops.push(`${fmt(tx + r)} ${fmt(ty)} m ${fmt(tx + r)} ${fmt(ty + k)} ${fmt(tx + k)} ${fmt(ty + r)} ${fmt(tx)} ${fmt(ty + r)} c ${fmt(tx - k)} ${fmt(ty + r)} ${fmt(tx - r)} ${fmt(ty + k)} ${fmt(tx - r)} ${fmt(ty)} c ${fmt(tx - r)} ${fmt(ty - k)} ${fmt(tx - k)} ${fmt(ty - r)} ${fmt(tx)} ${fmt(ty - r)} c ${fmt(tx + k)} ${fmt(ty - r)} ${fmt(tx + r)} ${fmt(ty - k)} ${fmt(tx + r)} ${fmt(ty)} c S`);
        line(tx - r * 1.8, ty, tx + r * 1.8, ty);
        line(tx, ty - r * 1.8, tx, ty + r * 1.8);
      }
    }
    if (a.colourBars) {
      // cyan, magenta, yellow, black, and 50 % tints of each, in the bottom margin left of the middle registration mark
      const patches: Array<[number, number, number, number]> = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1], [0.5, 0, 0, 0], [0, 0.5, 0, 0], [0, 0, 0.5, 0], [0, 0, 0, 0.5]];
      const size = 10;
      const y = trim.y0 - start(bleedOut.bottom) - size - 1;
      const x0 = Math.max(trim.x0 + 24, (trim.x0 + trim.x1) / 2 - 12 - patches.length * size);
      patches.forEach((v, i) => ops.push(`${v.join(' ')} k ${fmt(x0 + i * size)} ${fmt(y)} ${size} ${size} re f`));
    }
    ops.push('Q');
    const stream = `/Artifact BMC\n${ops.join('\n')}\nEMC\n`;
    wrapAndAppend(ctx, doc, p.node, stream);
    const enlargedPage = !same(grown, media);
    if (enlargedPage) {
      if (!readBox(ctx, p.node, 'TrimBox')) writeBox(ctx, p.node, 'TrimBox', trim);
      writeBox(ctx, p.node, 'MediaBox', grown);
      if (p.node.has(N('CropBox'))) writeBox(ctx, p.node, 'CropBox', grown);
    } else if (!readBox(ctx, p.node, 'TrimBox')) writeBox(ctx, p.node, 'TrimBox', trim);
    out.push(`Page ${p.index + 1}: marks added${enlargedPage ? ' and the page enlarged to hold them' : ''}.`);
  }
  const summary = out.length > 4 ? [`Marks added on ${out.length} pages.`] : out;
  summary.push('The marks are drawn in the margin outside the bleed; the page content was not changed. Registration colour prints on every plate.');
  return summary;
}

function ensureRegistration(ctx: PDFContext, page: PDFDict): void {
  let res = dictOf(ctx, page.get(N('Resources')));
  if (!res) {
    // inherited or absent: give the page its own copy so the others are unaffected
    let d: PDFDict | undefined = dictOf(ctx, page.get(N('Parent')));
    let inheritedRes: PDFDict | undefined;
    for (let i = 0; d && i < 40 && !inheritedRes; i++) {
      inheritedRes = dictOf(ctx, d.get(N('Resources')));
      d = dictOf(ctx, d.get(N('Parent')));
    }
    res = inheritedRes ? (inheritedRes.clone(ctx) as PDFDict) : (ctx.obj({}) as PDFDict);
    page.set(N('Resources'), res);
  }
  let spaces = dictOf(ctx, res.get(N('ColorSpace')));
  if (!spaces) {
    spaces = ctx.obj({}) as PDFDict;
    res.set(N('ColorSpace'), spaces);
  } else if (res.get(N('ColorSpace')) instanceof PDFRef) {
    spaces = spaces.clone(ctx) as PDFDict;
    res.set(N('ColorSpace'), spaces);
  }
  if (spaces.has(N('PWReg'))) return;
  const fn = ctx.stream('{dup dup dup}', { FunctionType: 4, Domain: [0, 1], Range: [0, 1, 0, 1, 0, 1, 0, 1] });
  spaces.set(N('PWReg'), ctx.obj([N('Separation'), N('All'), N('DeviceCMYK'), ctx.register(fn)]));
}

/** Puts `q` before and `Q` after the page's own content, so its graphics state cannot reach the marks, then adds the marks. */
function wrapAndAppend(ctx: PDFContext, doc: PDFDocument, page: PDFDict, extra: string): void {
  const make = (text: string): PDFRef => ctx.register(ctx.stream(new TextEncoder().encode(text)));
  const head = make('q\n');
  const tail = make(`\nQ\n${extra}`);
  const contents = page.get(N('Contents'));
  const existing: PDFObject[] = [];
  const resolved = contents === undefined ? undefined : ctx.lookup(contents);
  if (resolved instanceof PDFArray) existing.push(...items(resolved));
  else if (contents !== undefined) existing.push(contents);
  page.set(N('Contents'), ctx.obj([head, ...existing, tail]));
  void doc;
}

function setOutputIntent(doc: PDFDocument, a: Extract<PrintAction, { type: 'set-output-intent' }>): string[] {
  const ctx = doc.context;
  const id = a.identifier.trim();
  if (id === '' || id.length > 200) throw bad('give the output condition identifier (for example FOGRA39 or CGATS TR 001)');
  const p = parseIcc(a.profile, 'output-intent');
  if (!p.valid) throw bad(`That file is not a usable ICC profile: ${p.problem}.`);
  if (![1, 3, 4].includes(p.components) || !['GRAY', 'RGB', 'CMYK'].includes(p.space)) throw bad(`A ${p.space} profile cannot be an output intent; use a gray, RGB or CMYK profile.`);
  if (p.profileClass !== 'output' && p.profileClass !== 'display') throw bad(`A ${p.profileClass} profile cannot be an output intent; use a printer (output) or monitor profile.`);
  if (a.standard === 'GTS_PDFX' && p.space === 'RGB' && p.profileClass === 'output') throw bad('An RGB output profile is unusual for print; use the CMYK profile of the printing condition.');
  const stream = ctx.flateStream(a.profile, { N: p.components });
  const intent = ctx.obj({
    Type: 'OutputIntent',
    S: N(a.standard),
    OutputConditionIdentifier: PDFString.of(id),
    OutputCondition: PDFString.of((a.info ?? id).slice(0, 200)),
    Info: PDFString.of((a.info ?? p.description ?? id).slice(0, 200)),
    ...(a.registry ? { RegistryName: PDFString.of(a.registry.slice(0, 200)) } : {}),
    DestOutputProfile: ctx.register(stream),
  });
  const existing = items(arrayOf(ctx, doc.catalog.get(N('OutputIntents'))));
  const kept = existing.filter((o) => nameOf(ctx, dictOf(ctx, o)?.get(N('S')))?.decodeText() !== a.standard);
  doc.catalog.set(N('OutputIntents'), ctx.obj([...kept, intent]));
  void PDFHexString;
  void PDFNumber;
  void PDFName;
  void resolve;
  void numberOf;
  return [`Output intent "${id}" (${p.description || p.space} profile) recorded as ${a.standard}. No colours were converted, and the file was not marked as PDF/X.`];
}
