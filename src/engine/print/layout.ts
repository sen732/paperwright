/**
 * Print layout: which page goes where on which sheet of paper. Pure geometry in points with the origin at the sheet's top left,
 * so the preview and the printed sheets are made from the same plan.
 */

export type PrintScale = 'fit' | 'shrink' | 'actual' | 'custom';
export type PrintOrientation = 'auto' | 'portrait' | 'landscape';
export type PrintSides = 'all' | 'odd' | 'even';
export type PagesPerSheet = 1 | 2 | 4 | 6 | 9 | 16;

export interface PrintSettings {
  /** Portrait, in points; `null` uses the size of the first printed page. */
  paper: { width: number; height: number } | null;
  orientation: PrintOrientation;
  scale: PrintScale;
  /** Used with `custom`: 100 is the real size. */
  percent: number;
  /** Blank edge kept free by `fit` and `shrink` (most printers cannot print to the very edge). */
  margin: number;
  pagesPerSheet: PagesPerSheet;
}

export interface PrintPage {
  /** 0-based. */
  index: number;
  /** As shown on screen (after the page's own rotation), in points. */
  width: number;
  height: number;
}

export interface PrintPlacement {
  page: number;
  /** Where the (possibly turned) page goes on the sheet. It may reach outside the sheet; that part is cut off. */
  x: number;
  y: number;
  width: number;
  height: number;
  scale: number;
  /** Extra clockwise turn so that the page's long side follows the paper's. */
  turn: 0 | 90;
  /** Part of the sheet this page may draw on. */
  clip: { x: number; y: number; width: number; height: number };
}

export interface PrintSheet {
  width: number;
  height: number;
  items: PrintPlacement[];
}

const GAP = 9;

const GRID: Record<PagesPerSheet, [number, number]> = { 1: [1, 1], 2: [1, 2], 4: [2, 2], 6: [2, 3], 9: [3, 3], 16: [4, 4] };

/** The pages to print, in order: the odd or even ones of `pages`, optionally last first. */
export function printOrder(pages: readonly number[], sides: PrintSides, reverse: boolean): number[] {
  const kept = pages.filter((p) => sides === 'all' || (p % 2 === 0) === (sides === 'odd'));
  return reverse ? kept.reverse() : kept;
}

const isWide = (s: { width: number; height: number }): boolean => s.width > s.height;

/** All sheets have one size: printers take one paper size for a job. */
export function layoutSheets(pages: readonly PrintPage[], settings: PrintSettings): PrintSheet[] {
  const first = pages[0];
  if (!first) return [];
  const paper = settings.paper ?? { width: first.width, height: first.height };
  const short = Math.min(paper.width, paper.height);
  const long = Math.max(paper.width, paper.height);
  const [cols0, rows0] = GRID[settings.pagesPerSheet];
  // with 2 or 6 pages on a sheet the natural paper direction is the opposite of the pages'
  const wide = settings.orientation === 'auto' ? isWide(first) !== (cols0 !== rows0) : settings.orientation === 'landscape';
  const width = wide ? long : short;
  const height = wide ? short : long;
  const [cols, rows] = wide ? [rows0, cols0] : [cols0, rows0];
  const many = settings.pagesPerSheet > 1;
  const margin = many || settings.scale === 'fit' || settings.scale === 'shrink' ? Math.min(settings.margin, short / 4) : 0;
  const gap = many ? GAP : 0;
  const cellW = (width - 2 * margin - (cols - 1) * gap) / cols;
  const cellH = (height - 2 * margin - (rows - 1) * gap) / rows;
  const sheets: PrintSheet[] = [];
  for (let start = 0; start < pages.length; start += settings.pagesPerSheet) {
    const items = pages.slice(start, start + settings.pagesPerSheet).map((page, i): PrintPlacement => {
      const cell = { x: margin + (i % cols) * (cellW + gap), y: margin + Math.floor(i / cols) * (cellH + gap), width: cellW, height: cellH };
      const turn = page.width !== page.height && isWide(page) !== cellW > cellH ? 90 : 0;
      const w = turn ? page.height : page.width;
      const h = turn ? page.width : page.height;
      const fit = Math.min(cellW / w, cellH / h);
      const scale = many || settings.scale === 'fit' ? fit : settings.scale === 'shrink' ? Math.min(1, fit) : settings.scale === 'actual' ? 1 : settings.percent / 100;
      return {
        page: page.index,
        x: cell.x + (cellW - w * scale) / 2,
        y: cell.y + (cellH - h * scale) / 2,
        width: w * scale,
        height: h * scale,
        scale,
        turn,
        clip: many ? cell : { x: 0, y: 0, width, height },
      };
    });
    sheets.push({ width, height, items });
  }
  return sheets;
}

/** True when a page reaches past the edge of its sheet, so that part of it is not printed. */
export function isCut(sheet: PrintSheet): boolean {
  const slack = 0.5;
  return sheet.items.some((i) => i.x < i.clip.x - slack || i.y < i.clip.y - slack || i.x + i.width > i.clip.x + i.clip.width + slack || i.y + i.height > i.clip.y + i.clip.height + slack);
}
