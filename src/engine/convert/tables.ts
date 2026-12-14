/**
 * Finds tables in a page's text by where the text lies: rows are text at the same height, cells are runs that touch, and a table is
 * two or more neighbouring rows of two or more cells whose horizontal extents overlap in columns. This is a layout heuristic: ruled
 * tables whose cells are not text-aligned, spanning headers and tables drawn as pictures are not recovered perfectly, which the
 * report says. Every piece of text lands in the output, in a table cell or as a single-cell text row.
 */

import type { PageModel, Rect, RunModel } from './model';

export interface Cell {
  text: string;
  x0: number;
  x1: number;
  bold: boolean;
  italic: boolean;
  fontSize: number;
}
export interface Row {
  y: number;
  height: number;
  cells: Cell[];
}
export interface TextRow {
  kind: 'text';
  row: Row;
}
export interface TableBlock {
  kind: 'table';
  /** Column extents (points from the page's left edge) and the table's box. */
  spans: Array<[number, number]>;
  box: Rect;
  rows: Array<{ row: Row; cols: Array<string | null> }>;
  columns: number;
}
export type Block = TextRow | TableBlock;

const cx = (r: Rect): number => r.y + r.height / 2;

export function rowsOf(runs: RunModel[]): Row[] {
  const sorted = [...runs].filter((r) => r.text.trim().length > 0).sort((a, b) => cx(a.rect) - cx(b.rect) || a.rect.x - b.rect.x);
  const groups: RunModel[][] = [];
  for (const r of sorted) {
    const g = groups[groups.length - 1];
    const ref = g?.[0];
    if (g && ref && Math.abs(cx(r.rect) - cx(ref.rect)) <= 0.45 * Math.min(r.rect.height, ref.rect.height, Math.max(r.fontSize, 1) * 1.4)) g.push(r);
    else groups.push([r]);
  }
  return groups.map((g) => {
    const byX = [...g].sort((a, b) => a.rect.x - b.rect.x);
    const cells: Cell[] = [];
    for (const r of byX) {
      const last = cells[cells.length - 1];
      const gap = last ? r.rect.x - last.x1 : Infinity;
      if (last && gap < 0.7 * Math.max(r.fontSize, 1)) {
        last.text += (gap > 0.12 * Math.max(r.fontSize, 1) && !/\s$/.test(last.text) && !/^\s/.test(r.text) ? ' ' : '') + r.text;
        last.x1 = Math.max(last.x1, r.rect.x + r.rect.width);
      } else cells.push({ text: r.text, x0: r.rect.x, x1: r.rect.x + r.rect.width, bold: r.bold, italic: r.italic, fontSize: r.fontSize });
    }
    for (const c of cells) c.text = c.text.replace(/\s+/g, ' ').trim();
    const top = Math.min(...g.map((r) => r.rect.y));
    const bottom = Math.max(...g.map((r) => r.rect.y + r.rect.height));
    return { y: top, height: bottom - top, cells: cells.filter((c) => c.text.length > 0) };
  });
}

/** Column intervals: the union of the cells' horizontal extents (a gap no cell covers separates two columns). */
function columnsOf(rows: Row[]): Array<[number, number]> {
  const spans = rows.flatMap((r) => r.cells.map((c) => [c.x0, c.x1] as [number, number])).sort((a, b) => a[0] - b[0]);
  const out: Array<[number, number]> = [];
  for (const s of spans) {
    const last = out[out.length - 1];
    if (last && s[0] <= last[1] + 2) last[1] = Math.max(last[1], s[1]);
    else out.push([s[0], s[1]]);
  }
  return out;
}

export function blocksOf(page: PageModel): Block[] {
  const rows = rowsOf(page.runs);
  const blocks: Block[] = [];
  let i = 0;
  while (i < rows.length) {
    const row = rows[i] as Row;
    if (row.cells.length < 2) {
      blocks.push({ kind: 'text', row });
      i++;
      continue;
    }
    // a run of neighbouring multi-cell rows
    let j = i;
    while (j + 1 < rows.length) {
      const next = rows[j + 1] as Row;
      const cur = rows[j] as Row;
      const gap = next.y - (cur.y + cur.height);
      if (next.cells.length >= 2 && gap <= Math.max(cur.height, next.height) * 1.6) j++;
      else break;
    }
    const group = rows.slice(i, j + 1);
    // single-cell rows that sit right under the table and start on one of its columns belong to it (a cell that is the only filled one)
    const columns = columnsOf(group);
    const used = new Set<number>();
    for (const r of group) for (const c of r.cells) used.add(columns.findIndex((k) => c.x0 <= k[1] && c.x1 >= k[0]));
    if (group.length >= 2 && columns.length >= 2 && used.size >= 2) {
      blocks.push({
        kind: 'table',
        columns: columns.length,
        spans: columns,
        box: (() => {
          const x0 = Math.min(...columns.map((c) => c[0]));
          const x1 = Math.max(...columns.map((c) => c[1]));
          const y0 = Math.min(...group.map((r) => r.y));
          const y1 = Math.max(...group.map((r) => r.y + r.height));
          return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
        })(),
        rows: group.map((r) => {
          const cols: Array<string | null> = Array.from({ length: columns.length }, () => null);
          for (const c of r.cells) {
            const k = columns.findIndex((v) => c.x0 <= v[1] && c.x1 >= v[0]);
            cols[k] = cols[k] === null ? c.text : `${cols[k]} ${c.text}`;
          }
          return { row: r, cols };
        }),
      });
    } else for (const r of group) blocks.push({ kind: 'text', row: r });
    i = j + 1;
  }
  return blocks;
}
