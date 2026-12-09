/**
 * Finding text on pages and where it is: the boxes of the characters that match, one box per line, as points on the displayed
 * page from its top-left. Used to mark search results for redaction. All text is searched, including text that is invisible
 * (such as an OCR layer). Words are read in the order the page draws them; text is joined across text operations on the
 * same line (a gap wider than a fifth of the font size counts as a space).
 */

import { type PDFDocument } from 'pdf-lib';
import { PaperwrightError } from '../../shared/errors';
import { visibleBox } from './page-boxes';
import { type DisplayRect, glyphsOfRun } from './redact';
import { TextEditSession } from './text-edit';
import { matcher, validateFind, type FindOptions } from './text-replace';

type Box = { x0: number; y0: number; x1: number; y1: number };
interface Cell {
  ch: string;
  box: Box | null;
  line: number;
}

export function toDisplay(crop: Box, rotation: number, b: Box): DisplayRect {
  const pts = [
    [b.x0, b.y0],
    [b.x1, b.y0],
    [b.x1, b.y1],
    [b.x0, b.y1],
  ].map(([x, y]) => {
    switch (rotation) {
      case 90:
        return [(y as number) - crop.y0, (x as number) - crop.x0];
      case 180:
        return [crop.x1 - (x as number), (y as number) - crop.y0];
      case 270:
        return [crop.y1 - (y as number), crop.x1 - (x as number)];
      default:
        return [(x as number) - crop.x0, crop.y1 - (y as number)];
    }
  });
  const xs = pts.map((p) => p[0] as number);
  const ys = pts.map((p) => p[1] as number);
  return { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
}

/** The boxes (displayed page) of every match of the request on one page. */
export function findTextBoxes(doc: PDFDocument, pageIndex: number, rotation: number, request: FindOptions): DisplayRect[] {
  validateFind(request);
  const leaf = doc.getPages()[pageIndex]?.node;
  if (!leaf) throw new PaperwrightError('edit-invalid-selection', 'That page does not exist.');
  const { crop } = visibleBox(doc.context, leaf);
  const session = new TextEditSession(doc, leaf);
  const cells: Cell[] = [];
  let line = 0;
  let previous: { box: Box; size: number; baseline: number } | null = null;
  for (const run of session.page.runs) {
    const op = session.ops(run.streamIndex)[run.opIndex];
    const g = op ? glyphsOfRun(run, op) : null;
    if (!g) continue;
    const size = run.fontSize * Math.hypot(run.matrix[0], run.matrix[1]);
    const baseline = run.matrix[5];
    const first = g.glyphs[0];
    if (previous && first) {
      const sameLine = Math.abs(baseline - previous.baseline) <= 0.5 * size && Math.abs(run.matrix[1]) < 1e-6;
      if (!sameLine) {
        line++;
        cells.push({ ch: ' ', box: null, line });
      } else if (first.box.x0 - previous.box.x1 > 0.2 * size) cells.push({ ch: ' ', box: null, line });
    }
    for (const gl of g.glyphs) {
      const ch = run.font.decode(gl.code) ?? '';
      for (const c of Array.from(ch)) cells.push({ ch: c, box: gl.box, line });
    }
    const last = g.glyphs[g.glyphs.length - 1];
    if (last) previous = { box: last.box, size, baseline };
  }
  const text = cells.map((c) => c.ch).join('');
  const out: DisplayRect[] = [];
  const re = matcher(request);
  for (const m of text.matchAll(re)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    const perLine = new Map<number, Box>();
    for (let i = start; i < end; i++) {
      const cell = cells[i] as Cell;
      if (!cell.box || /\s/.test(cell.ch)) continue;
      const b = perLine.get(cell.line);
      perLine.set(cell.line, b ? { x0: Math.min(b.x0, cell.box.x0), y0: Math.min(b.y0, cell.box.y0), x1: Math.max(b.x1, cell.box.x1), y1: Math.max(b.y1, cell.box.y1) } : { ...cell.box });
    }
    for (const b of perLine.values()) out.push(toDisplay(crop, rotation, b));
  }
  return out;
}
