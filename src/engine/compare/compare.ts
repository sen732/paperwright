/**
 * Compares two documents: pairs their pages, then for each pair reports what changed in the words (added, removed, modified),
 * in how the unchanged words are set (typeface, size, style, position), and in the pictures and drawn shapes.
 */

import { diffSequences } from './diff';
import { extractDocument } from './extract';
import { pairByNumber, pairPages } from './match';
import { compareExtras } from './extras';
import type { Box, Change, ChangeKind, CompareOptions, CompareResult, CompareSummary, DocumentExtract, PageExtract, PagePair, PictureInfo, Word, ExtraChange } from './types';

const KINDS: ChangeKind[] = ['text-added', 'text-removed', 'text-modified', 'text-moved', 'font-changed', 'size-changed', 'style-changed', 'position-changed', 'picture-added', 'picture-removed', 'picture-replaced', 'picture-moved', 'shape-added', 'shape-removed', 'shape-moved', 'page-size-changed'];

export const DEFAULTS: CompareResult['options'] = {
  ignoreCase: false,
  ignorePunctuation: false,
  formatting: true,
  extras: true,
  graphics: true,
  pairing: 'auto',
  positionTolerance: 1.5,
  sizeTolerance: 0.3,
  pairThreshold: 0.5,
};

export function normalizeWord(text: string, o: Pick<CompareResult['options'], 'ignoreCase' | 'ignorePunctuation'>): string {
  let t = text.normalize('NFKC').replace(/­/g, '');
  if (o.ignoreCase) t = t.toLowerCase();
  if (o.ignorePunctuation) {
    const stripped = t.replace(/[^\p{L}\p{N}]+/gu, '');
    if (stripped.length > 0) t = stripped;
  }
  return t;
}

const union = (rects: Box[]): Box => {
  const x0 = Math.min(...rects.map((r) => r.x));
  const y0 = Math.min(...rects.map((r) => r.y));
  const x1 = Math.max(...rects.map((r) => r.x + r.width));
  const y1 = Math.max(...rects.map((r) => r.y + r.height));
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
};

/** One box per line of words. */
function lineBoxes(words: Word[]): Box[] {
  const out: Box[][] = [];
  for (const w of words) {
    const last = out[out.length - 1];
    const prev = last?.[last.length - 1];
    if (last && prev && Math.abs(prev.y + prev.height / 2 - (w.rect.y + w.rect.height / 2)) < 0.6 * Math.min(prev.height, w.rect.height) && w.rect.x >= prev.x - 2) last.push(w.rect);
    else out.push([w.rect]);
  }
  return out.map(union);
}

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length === 0 ? 0 : (s[Math.floor(s.length / 2)] as number);
};
const family = (font: string): string => font.toLowerCase().replace(/[-,_ ]?(bold|italic|oblique|regular|roman|semibold|black|heavy|demi|light|medium|mt|ps)\b/g, '').replace(/[-,_ ]+$/g, '');
const clip = (s: string, n = 160): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

const iou = (a: Box, b: Box): number => {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  if (w <= 0 || h <= 0) return 0;
  const inter = w * h;
  return inter / (a.width * a.height + b.width * b.height - inter || 1);
};

interface Ctx {
  o: CompareResult['options'];
  changes: Change[];
  warnings: string[];
}

function add(ctx: Ctx, c: Omit<Change, 'id'>): number {
  const id = ctx.changes.length;
  ctx.changes.push({ ...c, id });
  return id;
}

function comparePages(ctx: Ctx, A: PageExtract | null, B: PageExtract | null, pair: PagePair): void {
  const ids: number[] = [];
  const pa = A ? A.index + 1 : null;
  const pb = B ? B.index + 1 : null;
  if (!A || !B) {
    pair.identical = false;
    return;
  }
  if (Math.abs(A.width - B.width) > 1 || Math.abs(A.height - B.height) > 1) {
    ids.push(add(ctx, { kind: 'page-size-changed', pageA: pa, pageB: pb, rectsA: [], rectsB: [], before: `${A.width.toFixed(0)} × ${A.height.toFixed(0)} pt`, after: `${B.width.toFixed(0)} × ${B.height.toFixed(0)} pt`, detail: `Page size changed from ${A.width.toFixed(0)} × ${A.height.toFixed(0)} to ${B.width.toFixed(0)} × ${B.height.toFixed(0)} points.`, fromOcr: false }));
  }
  if (A.textKind === 'none' && B.textKind !== 'none') ctx.warnings.push(`Page ${pa} of the first document has no text, and page ${pb} of the second has: the words cannot be compared. Recognize the text of the scanned one first.`);
  if (B.textKind === 'none' && A.textKind !== 'none') ctx.warnings.push(`Page ${pb} of the second document has no text, and page ${pa} of the first has: the words cannot be compared. Recognize the text of the scanned one first.`);
  if (A.textKind === 'ocr' || B.textKind === 'ocr') ctx.warnings.push(`Page ${A.textKind === 'ocr' ? pa : pb}${A.textKind === 'ocr' && B.textKind === 'ocr' ? ' (both)' : ''}: the words come from recognized text, and recognition mistakes show up as differences. Typeface, size and position of recognized text are not compared.`);

  const key = (w: Word): string => normalizeWord(w.text, ctx.o);
  const ka = A.words.map(key);
  const kb = B.words.map(key);
  const ops = diffSequences(ka, kb);
  const eq: Array<[Word, Word]> = [];
  const hunks: Array<{ del: Word[]; ins: Word[] }> = [];
  if (ops === null) {
    hunks.push({ del: A.words, ins: B.words });
    ctx.warnings.push(`Pages ${pa} and ${pb} differ so much in their words that they could not be lined up word by word; the whole text is shown as replaced.`);
  } else {
    let cur: { del: Word[]; ins: Word[] } | null = null;
    for (const op of ops) {
      if (op.type === 'eq') {
        eq.push([A.words[op.a] as Word, B.words[op.b] as Word]);
        cur = null;
      } else {
        if (!cur) {
          cur = { del: [], ins: [] };
          hunks.push(cur);
        }
        if (op.type === 'del') cur.del.push(A.words[op.a] as Word);
        else cur.ins.push(B.words[op.b] as Word);
      }
    }
  }
  const joined = (ws: Word[]): string => ws.map((w) => w.text).join(' ');
  for (const h of hunks) {
    const ocr = [...h.del, ...h.ins].some((w) => w.source === 'ocr');
    const kind: ChangeKind = h.del.length && h.ins.length ? 'text-modified' : h.del.length ? 'text-removed' : 'text-added';
    const detail =
      kind === 'text-modified' ? `Changed “${clip(joined(h.del), 80)}” to “${clip(joined(h.ins), 80)}”.` : kind === 'text-removed' ? `Removed “${clip(joined(h.del), 100)}”.` : `Added “${clip(joined(h.ins), 100)}”.`;
    ids.push(add(ctx, { kind, pageA: pa, pageB: pb, rectsA: lineBoxes(h.del), rectsB: lineBoxes(h.ins), before: joined(h.del), after: joined(h.ins), detail, fromOcr: ocr }));
  }

  if (ctx.o.formatting) {
    const real = eq.filter(([x, y]) => x.source === 'text' && y.source === 'text');
    const starts = real.filter(([x, y]) => x.runOffset < 1 && y.runOffset < 1);
    const base = starts.length >= 5 ? starts : real;
    const dx = median(base.map(([x, y]) => y.rect.x - x.rect.x));
    const dy = median(base.map(([x, y]) => y.rect.y - x.rect.y));
    const tol = ctx.o.positionTolerance;
    if (base.length >= 5 && (Math.abs(dx) > tol || Math.abs(dy) > tol)) {
      const share = base.filter(([x, y]) => Math.abs(y.rect.x - x.rect.x - dx) <= tol && Math.abs(y.rect.y - x.rect.y - dy) <= tol).length / base.length;
      if (share > 0.8) {
        ids.push(add(ctx, { kind: 'position-changed', pageA: pa, pageB: pb, rectsA: lineBoxes(A.words), rectsB: lineBoxes(B.words), before: '', after: '', detail: `The text of the whole page moved by ${dx.toFixed(1)} pt across and ${dy.toFixed(1)} pt down (positive is right and down).`, fromOcr: false }));
      }
    }
    const shifted = base.length >= 5 && (Math.abs(dx) > tol || Math.abs(dy) > tol) ? { dx, dy } : { dx: 0, dy: 0 };
    type Mark = { kind: ChangeKind; note: string; ex: number; ey: number };
    let run: { mark: Mark; a: Word[]; b: Word[] } | null = null;
    const flush = (): void => {
      if (!run) return;
      ids.push(add(ctx, { kind: run.mark.kind, pageA: pa, pageB: pb, rectsA: lineBoxes(run.a), rectsB: lineBoxes(run.b), before: joined(run.a), after: joined(run.b), detail: `${run.mark.note}: “${clip(joined(run.b), 80)}”.`, fromOcr: false }));
      run = null;
    };
    // Text that follows an edit is pushed along by it: on the same line sideways, and below it up or down. That is the edit's
    // doing, not a separate change, so it is not reported as one.
    const hunkLines = hunks.map((h) => lineBoxes(h.del));
    // words that read the same under the chosen options but are spelled differently count as edits here too
    const respelled = eq.filter(([x, y]) => x.text !== y.text).map(([x]) => x);
    if (respelled.length) hunkLines.push(lineBoxes(respelled));
    const pushedByEdit = (x: Word, ex: number, ey: number, allow: number): boolean => {
      if (hunkLines.length === 0) return false;
      const sideways = Math.abs(ey) <= tol;
      const down = Math.abs(ex) <= allow;
      for (const lines of hunkLines) {
        for (const l of lines) {
          const sameLine = Math.abs(l.y + l.height / 2 - (x.rect.y + x.rect.height / 2)) < 0.6 * l.height;
          if (sameLine && sideways && l.x <= x.rect.x + 1) return true;
          if (down && x.rect.y > l.y + l.height / 2) return true;
        }
      }
      return false;
    };
    for (const [x, y] of eq) {
      let mark: Mark | null = null;
      if (x.source === 'text' && y.source === 'text') {
        if (x.font.toLowerCase() !== y.font.toLowerCase()) {
          if (family(x.font) === family(y.font) && (x.bold !== y.bold || x.italic !== y.italic)) mark = { kind: 'style-changed', note: `Style changed from ${style(x)} to ${style(y)}`, ex: 0, ey: 0 };
          else mark = { kind: 'font-changed', note: `Typeface changed from ${x.font || 'unnamed'} to ${y.font || 'unnamed'}`, ex: 0, ey: 0 };
        } else if (Math.abs(x.size - y.size) > ctx.o.sizeTolerance) {
          mark = { kind: 'size-changed', note: `Text height changed from ${x.size.toFixed(1)} to ${y.size.toFixed(1)} pt`, ex: 0, ey: 0 };
        } else {
          const allow = tol + 0.04 * Math.max(x.runOffset, y.runOffset);
          const ex = y.rect.x - x.rect.x - shifted.dx;
          const ey = y.rect.y - x.rect.y - shifted.dy;
          if ((Math.abs(ex) > allow || Math.abs(ey) > tol) && !pushedByEdit(x, y.rect.x - x.rect.x, y.rect.y - x.rect.y, allow)) {
            const ax = y.rect.x - x.rect.x;
            const ay = y.rect.y - x.rect.y;
            const stayed = Math.abs(ax) <= tol && Math.abs(ay) <= tol;
            mark = { kind: 'position-changed', note: stayed ? `Stayed in place while the rest of the page moved` : `Moved ${ax.toFixed(1)} pt across and ${ay.toFixed(1)} pt down`, ex, ey };
          }
        }
      }
      const joinable = (m: Mark, n: Mark): boolean => (m.kind === 'position-changed' ? n.kind === 'position-changed' && Math.abs(m.ex - n.ex) <= 1 && Math.abs(m.ey - n.ey) <= 1 : m.kind === n.kind && m.note === n.note);
      if (mark && run && joinable(run.mark, mark)) {
        run.a.push(x);
        run.b.push(y);
      } else {
        flush();
        if (mark) run = { mark, a: [x], b: [y] };
      }
    }
    flush();
  }

  if (ctx.o.graphics) {
    compareGraphics(ctx, A, B, ids);
  }
  pair.changes.push(...ids);
  pair.identical = ids.length === 0;
}

const style = (w: Word): string => (w.bold && w.italic ? 'bold italic' : w.bold ? 'bold' : w.italic ? 'italic' : 'regular');

function compareGraphics(ctx: Ctx, A: PageExtract, B: PageExtract, ids: number[]): void {
  const pa = A.index + 1;
  const pb = B.index + 1;
  const tol = Math.max(ctx.o.positionTolerance, 1);
  const unmatchedA = new Set(A.pictures.keys());
  const unmatchedB = new Set(B.pictures.keys());
  const near = (a: PictureInfo, b: PictureInfo): boolean => Math.abs(a.rect.x - b.rect.x) <= tol && Math.abs(a.rect.y - b.rect.y) <= tol && Math.abs(a.rect.width - b.rect.width) <= tol && Math.abs(a.rect.height - b.rect.height) <= tol;
  // the same picture in the same place
  for (const i of [...unmatchedA]) {
    const a = A.pictures[i] as PictureInfo;
    for (const j of unmatchedB) {
      const b = B.pictures[j] as PictureInfo;
      if (a.kind === b.kind && near(a, b) && (a.hash && b.hash ? a.hash === b.hash : (a.pixels?.width ?? 0) === (b.pixels?.width ?? 0) && (a.pixels?.height ?? 0) === (b.pixels?.height ?? 0))) {
        unmatchedA.delete(i);
        unmatchedB.delete(j);
        break;
      }
    }
  }
  // the same picture elsewhere
  for (const i of [...unmatchedA]) {
    const a = A.pictures[i] as PictureInfo;
    if (!a.hash) continue;
    let best = -1;
    let bestDistance = Infinity;
    for (const j of unmatchedB) {
      const b = B.pictures[j] as PictureInfo;
      if (b.hash !== a.hash) continue;
      const d = Math.hypot(a.rect.x - b.rect.x, a.rect.y - b.rect.y);
      if (d < bestDistance) ((best = j), (bestDistance = d));
    }
    if (best >= 0) {
      const b = B.pictures[best] as PictureInfo;
      const resized = Math.abs(a.rect.width - b.rect.width) > tol || Math.abs(a.rect.height - b.rect.height) > tol;
      ids.push(add(ctx, { kind: 'picture-moved', pageA: pa, pageB: pb, rectsA: [a.rect], rectsB: [b.rect], before: '', after: '', detail: resized ? 'A picture was moved and resized.' : `A picture moved by ${(b.rect.x - a.rect.x).toFixed(1)} pt across and ${(b.rect.y - a.rect.y).toFixed(1)} pt down.`, fromOcr: false }));
      unmatchedA.delete(i);
      unmatchedB.delete(best);
    }
  }
  // a different picture in about the same place
  for (const i of [...unmatchedA]) {
    const a = A.pictures[i] as PictureInfo;
    let best = -1;
    let bestOverlap = 0.5;
    for (const j of unmatchedB) {
      const o = iou(a.rect, (B.pictures[j] as PictureInfo).rect);
      if (o > bestOverlap) ((best = j), (bestOverlap = o));
    }
    if (best >= 0) {
      const b = B.pictures[best] as PictureInfo;
      ids.push(add(ctx, { kind: 'picture-replaced', pageA: pa, pageB: pb, rectsA: [a.rect], rectsB: [b.rect], before: '', after: '', detail: a.pixels && b.pixels ? `A picture was replaced (${a.pixels.width} × ${a.pixels.height} pixels became ${b.pixels.width} × ${b.pixels.height}). Its stored data differs; the page views show whether it looks different.` : 'A picture was replaced.', fromOcr: false }));
      unmatchedA.delete(i);
      unmatchedB.delete(best);
    }
  }
  for (const i of unmatchedA) {
    const a = A.pictures[i] as PictureInfo;
    ids.push(add(ctx, { kind: 'picture-removed', pageA: pa, pageB: pb, rectsA: [a.rect], rectsB: [], before: '', after: '', detail: 'A picture was removed.', fromOcr: false }));
  }
  for (const j of unmatchedB) {
    const b = B.pictures[j] as PictureInfo;
    ids.push(add(ctx, { kind: 'picture-added', pageA: pa, pageB: pb, rectsA: [], rectsB: [b.rect], before: '', after: '', detail: 'A picture was added.', fromOcr: false }));
  }

  // drawn shapes: identical boxes first, then nearest, the rest added or removed
  const shapeTol = tol;
  const keyOf = (r: Box): string => `${Math.round(r.x / shapeTol)}:${Math.round(r.y / shapeTol)}:${Math.round(r.width / shapeTol)}:${Math.round(r.height / shapeTol)}`;
  const poolB = new Map<string, number[]>();
  B.shapes.forEach((s, j) => {
    const k = keyOf(s.rect);
    poolB.set(k, [...(poolB.get(k) ?? []), j]);
  });
  const leftA: number[] = [];
  const usedB = new Set<number>();
  A.shapes.forEach((s, i) => {
    const list = poolB.get(keyOf(s.rect));
    const j = list?.shift();
    if (j === undefined) leftA.push(i);
    else usedB.add(j);
  });
  const leftB = B.shapes.map((_, j) => j).filter((j) => !usedB.has(j));
  const pairsMoved: Array<[number, number]> = [];
  if (leftA.length <= 400 && leftB.length <= 400) {
    const freeB = new Set(leftB);
    for (const i of [...leftA]) {
      const a = (A.shapes[i] as { rect: Box }).rect;
      let best = -1;
      let bestScore = 0.3;
      for (const j of freeB) {
        const o = iou(a, (B.shapes[j] as { rect: Box }).rect);
        if (o > bestScore) ((best = j), (bestScore = o));
      }
      if (best < 0) {
        // the same shape somewhere else on the page
        let nearest = Infinity;
        for (const j of freeB) {
          const b = (B.shapes[j] as { rect: Box }).rect;
          if (Math.abs(a.width - b.width) <= shapeTol && Math.abs(a.height - b.height) <= shapeTol) {
            const d = Math.hypot(a.x - b.x, a.y - b.y);
            if (d < nearest && d <= 200) ((best = j), (nearest = d));
          }
        }
      }
      if (best >= 0) {
        pairsMoved.push([i, best]);
        freeB.delete(best);
        leftA.splice(leftA.indexOf(i), 1);
      }
    }
    leftB.length = 0;
    leftB.push(...freeB);
  }
  const group = (list: Array<{ rect: Box }>, kind: ChangeKind, text: string, onA: boolean): void => {
    if (list.length === 0) return;
    const rects = list.map((s) => s.rect);
    const first = rects.slice(0, 200);
    ids.push(add(ctx, { kind, pageA: pa, pageB: pb, rectsA: onA ? first : [], rectsB: onA ? [] : first, before: '', after: '', detail: `${list.length} drawn shape${list.length === 1 ? '' : 's'} (lines, boxes, filled areas) ${text}.`, fromOcr: false }));
  };
  group(leftA.map((i) => A.shapes[i] as { rect: Box }), 'shape-removed', 'removed', true);
  group(leftB.map((j) => B.shapes[j] as { rect: Box }), 'shape-added', 'added', false);
  if (pairsMoved.length) {
    ids.push(add(ctx, { kind: 'shape-moved', pageA: pa, pageB: pb, rectsA: pairsMoved.slice(0, 200).map(([i]) => (A.shapes[i] as { rect: Box }).rect), rectsB: pairsMoved.slice(0, 200).map(([, j]) => (B.shapes[j] as { rect: Box }).rect), before: '', after: '', detail: `${pairsMoved.length} drawn shape${pairsMoved.length === 1 ? '' : 's'} moved or changed size.`, fromOcr: false }));
  }
}

/** Passages removed in one place and added in another (a paragraph moved, text that flowed to the next page) are one move. */
function findMoves(ctx: Ctx, pairs: PagePair[]): void {
  const removed = new Map<string, Change[]>();
  for (const c of ctx.changes) {
    if (c.kind !== 'text-removed') continue;
    if (c.before.split(' ').length < 6) continue;
    const k = normalizeWord(c.before, { ignoreCase: true, ignorePunctuation: true });
    removed.set(k, [...(removed.get(k) ?? []), c]);
  }
  const dropped = new Set<number>();
  for (const c of ctx.changes) {
    if (c.kind !== 'text-added' || c.after.split(' ').length < 6) continue;
    const k = normalizeWord(c.after, { ignoreCase: true, ignorePunctuation: true });
    const match = removed.get(k)?.shift();
    if (!match) continue;
    dropped.add(c.id);
    match.kind = 'text-moved';
    match.after = c.after;
    match.pageB = c.pageB;
    match.rectsB = c.rectsB;
    match.detail = `Moved “${clip(match.before, 100)}” from page ${match.pageA} to page ${c.pageB}.`;
    match.detail = match.pageA === c.pageB ? `Moved “${clip(match.before, 100)}” elsewhere on page ${match.pageA}.` : match.detail;
  }
  if (dropped.size === 0) return;
  for (const p of pairs) p.changes = p.changes.filter((id) => !dropped.has(id));
  // moved text belongs to the pair it is now in as well
  for (const c of ctx.changes) {
    if (c.kind !== 'text-moved') continue;
    const target = pairs.find((p) => p.b !== null && p.b + 1 === c.pageB);
    const source = pairs.find((p) => p.a !== null && p.a + 1 === c.pageA);
    if (target && source !== target && !target.changes.includes(c.id)) target.changes.push(c.id);
  }
  for (const p of pairs) p.identical = p.kind !== 'added' && p.kind !== 'removed' && p.changes.length === 0;
  // remove dropped changes and renumber
  const keep = ctx.changes.filter((c) => !dropped.has(c.id));
  const remap = new Map<number, number>();
  keep.forEach((c, i) => remap.set(c.id, i));
  keep.forEach((c, i) => (c.id = i));
  ctx.changes.length = 0;
  ctx.changes.push(...keep);
  for (const p of pairs) p.changes = p.changes.map((id) => remap.get(id) as number);
}

export function summarize(pairs: PagePair[], changes: Change[], pagesA: number, pagesB: number): CompareSummary {
  const counts = Object.fromEntries(KINDS.map((k) => [k, 0])) as Record<ChangeKind, number>;
  let wordsAdded = 0;
  let wordsRemoved = 0;
  for (const c of changes) {
    counts[c.kind]++;
    if (c.kind === 'text-added' || c.kind === 'text-modified') wordsAdded += c.after ? c.after.split(' ').length : 0;
    if (c.kind === 'text-removed' || c.kind === 'text-modified') wordsRemoved += c.before ? c.before.split(' ').length : 0;
  }
  return {
    pagesA,
    pagesB,
    pairedPages: pairs.filter((p) => p.a !== null && p.b !== null).length,
    identicalPages: pairs.filter((p) => p.identical).length,
    pagesAdded: pairs.filter((p) => p.kind === 'added').length,
    pagesRemoved: pairs.filter((p) => p.kind === 'removed').length,
    pagesMoved: pairs.filter((p) => p.kind === 'moved').length,
    counts,
    wordsAdded,
    wordsRemoved,
    total: changes.length,
  };
}

export function compareExtracts(A: DocumentExtract, B: DocumentExtract, options: CompareOptions = {}): CompareResult {
  const o: CompareResult['options'] = { ...DEFAULTS };
  for (const k of Object.keys(DEFAULTS) as Array<keyof CompareResult['options']>) {
    const v = options[k];
    if (v !== undefined) (o as Record<string, unknown>)[k] = v;
  }
  const ctx: Ctx = { o, changes: [], warnings: [] };
  const pairs = o.pairing === 'number' ? pairByNumber(A.pages, B.pages) : pairPages({ a: A.pages, b: B.pages, threshold: o.pairThreshold, signaturesA: options.signaturesA, signaturesB: options.signaturesB });
  for (const pair of pairs) {
    const pa = pair.a !== null ? (A.pages[pair.a] as PageExtract) : null;
    const pb = pair.b !== null ? (B.pages[pair.b] as PageExtract) : null;
    if (pair.kind === 'added' || pair.kind === 'removed') {
      const text = (pair.kind === 'added' ? pb : pa) as PageExtract;
      const id = add(ctx, { kind: pair.kind === 'added' ? 'text-added' : 'text-removed', pageA: pair.a === null ? null : pair.a + 1, pageB: pair.b === null ? null : pair.b + 1, rectsA: [], rectsB: [], before: pair.kind === 'removed' ? text.words.map((w) => w.text).join(' ') : '', after: pair.kind === 'added' ? text.words.map((w) => w.text).join(' ') : '', detail: pair.kind === 'added' ? `Page ${(pair.b as number) + 1} of the second document has no counterpart in the first.` : `Page ${(pair.a as number) + 1} of the first document has no counterpart in the second.`, fromOcr: text.textKind === 'ocr' });
      pair.changes.push(id);
      pair.note = pair.kind === 'added' ? 'Page added' : 'Page removed';
      continue;
    }
    if (pair.kind === 'moved') pair.note = `Page ${(pair.a as number) + 1} of the first document is page ${(pair.b as number) + 1} of the second`;
    comparePages(ctx, pa, pb, pair);
  }
  findMoves(ctx, pairs);
  for (const x of [...A.pages, ...B.pages]) for (const n of x.notes) ctx.warnings.push(`Page ${x.index + 1}: ${n}.`);
  let extras: ExtraChange[] = [];
  if (o.extras && A.extras && B.extras) {
    const pageInB = new Map(pairs.filter((p) => p.a !== null).map((p) => [p.a as number, p.b] as const));
    extras = compareExtras(A.extras, B.extras, pageInB);
    for (const [which, x] of [['first', A.extras], ['second', B.extras]] as const) for (const n of x.problems) ctx.warnings.push(`In the ${which} document, ${n}.`);
  }
  const warnings = [...new Set(ctx.warnings)];
  return { pairs, changes: ctx.changes, extras, summary: summarize(pairs, ctx.changes, A.pages.length, B.pages.length), warnings, options: o };
}

export async function compareDocuments(a: Uint8Array, b: Uint8Array, options: CompareOptions = {}): Promise<CompareResult> {
  const [A, B] = [await extractDocument(a), await extractDocument(b)];
  return compareExtracts(A, B, options);
}
