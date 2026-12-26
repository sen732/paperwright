/**
 * Moving or deleting a paragraph (or a line) that is already on a page. Every text operation of it is kept exactly as written
 * (characters, kerning, fonts) and only gets a position of its own; the text matrix is put back afterwards, so nothing else on
 * the page moves. Underlines drawn by Paperwright go with their text. The page is read back before the change is kept.
 */

import type { PDFDict, PDFDocument } from 'pdf-lib';
import { PaperwrightError } from '../../shared/errors';
import { invert } from '../content/objects';
import { multiply, type Matrix, type TextRun } from '../content/text-runs';
import { visibleBox } from './page-boxes';
import { TextEditSession, type ByteEdit } from './text-edit';
import type { EditWarning } from './types';
import { marksUnder, readUnderlines, underlineContent, afterTextObject, type UnderlineBar } from './underline';

const refuse = (detail: string): PaperwrightError => new PaperwrightError('edit-invalid-selection', `This text cannot be moved: ${detail}.`);
const fmt = (n: number): string => (Math.round(n * 1e6) / 1e6).toString();

export interface PlaceRequest {
  /** The lines as listed: the ids of their runs and the text each run had. */
  lines: Array<{ runs: string[]; texts: string[] }>;
  /** How far to move, in points on the page as shown (y down). */
  dx: number;
  dy: number;
}

/** A movement on the page as shown (y down) in the page's own coordinates. */
function inPage(dx: number, dy: number, rotation: number): [number, number] {
  switch (rotation) {
    case 90:
      return [dy, dx];
    case 180:
      return [-dx, dy];
    case 270:
      return [-dy, -dx];
    default:
      return [dx, -dy];
  }
}

function blockRuns(session: TextEditSession, lines: PlaceRequest['lines']): TextRun[] {
  if (!Array.isArray(lines) || lines.length === 0) throw refuse('it is not described correctly');
  const runs = lines.flatMap((line) => {
    if (line.runs.length === 0 || line.runs.length !== line.texts.length) throw refuse('it is not described correctly');
    return line.runs.map((id, i) => session.run(id, line.texts[i]));
  });
  // Text that is set where the paragraph ends (no position of its own) would be carried along or left hanging.
  const own = new Set(runs.map((r) => r.id));
  let follows = false;
  for (const r of session.page.runs) {
    if (own.has(r.id)) follows = true;
    else if (r.positioned) follows = false;
    else if (follows && r.text.trim() !== '') throw refuse('the text after it continues from where it ends, so it cannot be moved on its own');
  }
  return runs;
}

export function placeBlock(doc: PDFDocument, leaf: PDFDict, rotation: number, request: PlaceRequest): { warnings: EditWarning[] } {
  if (![request.dx, request.dy].every((n) => Number.isFinite(n) && Math.abs(n) <= 14400)) throw refuse('the new position is not a number');
  const session = new TextEditSession(doc, leaf);
  const runs = blockRuns(session, request.lines);
  const [mx, my] = inPage(request.dx, request.dy, rotation);
  if (Math.abs(mx) < 1e-6 && Math.abs(my) < 1e-6) throw refuse('it is already there');
  const { crop } = visibleBox(doc.context, leaf);
  const visible = runs.filter((r) => r.text.trim() !== '');
  if (visible.some((r) => r.box.x0 + mx < crop.x0 - 0.5 || r.box.x1 + mx > crop.x1 + 0.5 || r.box.y0 + my < crop.y0 - 0.5 || r.box.y1 + my > crop.y1 + 0.5)) throw refuse('it would run off the page');

  const edits: ByteEdit[] = [];
  for (const run of runs) {
    const op = session.ops(run.streamIndex)[run.opIndex];
    const inverse = invert(run.ctm);
    if (!op || !inverse) throw refuse('its position on the page cannot be worked out');
    const m = run.matrix;
    const target: Matrix = multiply([m[0], m[1], m[2], m[3], m[4] + mx, m[5] + my], inverse);
    const operand = op.args[run.operator === '"' ? 2 : 0];
    if (!operand) throw refuse('it is not written in a form that can be moved');
    // ' and " also move to the next line and " sets the spacing: the spacing is kept, the move is replaced by the position.
    const spacing = run.operator === '"' ? `${fmt(run.spacing.tw)} Tw ${fmt(run.spacing.tc)} Tc ` : '';
    edits.push({ streamIndex: run.streamIndex, s: op.s, e: operand.s, text: `${spacing}${target.map(fmt).join(' ')} Tm ` });
    edits.push({ streamIndex: run.streamIndex, s: operand.e, e: op.e, text: ` ${run.operator === 'TJ' ? 'TJ' : 'Tj'} ${run.tlmAfter.map(fmt).join(' ')} Tm` });
  }

  const marks = readUnderlines(doc.context, session.streams);
  const mine = [...new Set(runs.flatMap((r) => marksUnder(r, marks)))];
  if (mine.length > 0) {
    const bars: UnderlineBar[] = [];
    let previous: TextRun | null = null;
    for (const r of runs) {
      if (marksUnder(r, marks).length === 0 || !(r.advance > 0)) continue;
      const last = bars[bars.length - 1];
      const [op, ...args] = (r.style.split('|')[2] ?? 'g 0').split(' ');
      const bar: UnderlineBar = { x: r.matrix[4] + mx, baseline: r.matrix[5] + my, width: r.advance, em: r.fontSize * Math.abs(r.matrix[0]), fill: `${args.join(' ')} ${op}` };
      if (last && previous && last.fill === bar.fill && Math.abs(last.baseline - bar.baseline) < 0.01 && Math.abs(last.x + last.width - bar.x) < 0.1) last.width = bar.x + bar.width - last.x;
      else bars.push(bar);
      previous = r;
    }
    const lastRun = runs[runs.length - 1] as TextRun;
    const at = afterTextObject(session.ops(lastRun.streamIndex), lastRun.opIndex);
    const drawn = at < 0 ? null : underlineContent(bars, lastRun.ctm);
    if (drawn === null) throw refuse('its underline cannot be moved with it');
    for (const m of mine) edits.push({ streamIndex: m.streamIndex, s: m.s, e: m.e, text: '' });
    edits.push({ streamIndex: lastRun.streamIndex, s: at, e: at, text: drawn });
  }

  // Read back: the same operations with the same text; those of the paragraph moved by exactly this much, all others not at all.
  const own = new Set(runs.map((r) => r.id));
  const before = session.page.runs;
  const after = session.commit([], edits, 0, (check) => {
    check.runs.forEach((r, i) => {
      const old = before[i] as TextRun;
      const by = own.has(old.id) ? [mx, my] : [0, 0];
      const ok = r.text === old.text && r.style === old.style && Math.abs(r.matrix[4] - old.matrix[4] - (by[0] as number)) < 0.01 && Math.abs(r.matrix[5] - old.matrix[5] - (by[1] as number)) < 0.01;
      if (!ok && (r.text.trim() !== '' || own.has(old.id))) throw refuse('the result did not read back as expected, so it was not applied');
    });
  });

  const warnings: EditWarning[] = [];
  const hit = (a: TextRun, b: TextRun): boolean => a.box.x0 < b.box.x1 && a.box.x1 > b.box.x0 && a.box.y0 < b.box.y1 && a.box.y1 > b.box.y0;
  const moved = after.runs.filter((_, i) => own.has((before[i] as TextRun).id) && (before[i] as TextRun).text.trim() !== '');
  const rest = after.runs.filter((r, i) => !own.has((before[i] as TextRun).id) && r.text.trim() !== '' && !r.decorative);
  if (moved.some((a) => rest.some((b) => hit(a, b)))) warnings.push({ code: 'text-overlap', message: 'The moved text now overlaps other text on the page.' });
  return { warnings };
}

/** Takes a paragraph off the page: its characters are removed from the content, not covered. */
export function deleteBlock(doc: PDFDocument, leaf: PDFDict, request: Pick<PlaceRequest, 'lines'>): { warnings: EditWarning[] } {
  const session = new TextEditSession(doc, leaf);
  const runs = blockRuns(session, request.lines).filter((r) => r.text !== '');
  const plans = runs.map((r) => session.plan(r, ''));
  const marks = readUnderlines(doc.context, session.streams);
  const mine = [...new Set(runs.flatMap((r) => marksUnder(r, marks)))];
  session.commit(plans.map((p) => p.planned), [...plans.map((p) => p.edit), ...mine.map((m) => ({ streamIndex: m.streamIndex, s: m.s, e: m.e, text: '' }))]);
  return { warnings: [] };
}
