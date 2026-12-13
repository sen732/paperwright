/**
 * Working out paragraphs from lines of text: which lines belong together, whether a paragraph can be re-wrapped safely,
 * and how a new text breaks into lines. Everything here is measured in the page's own units with the font's real widths.
 */

import type { TextRun } from '../content/text-runs';

const em = (r: TextRun): number => r.fontSize * Math.abs(r.matrix[0]);

/** The one style shared by every run of a line, or null when the line mixes styles. */
export function lineStyle(line: readonly TextRun[]): string | null {
  const first = line[0];
  if (!first) return null;
  return line.every((r) => r.style === first.style) ? first.style : null;
}

/** A run's style without its size (the second field): runs of one typeface and colour at different sizes share it. */
export const styleKey = (r: TextRun): string => {
  const parts = r.style.split('|');
  parts.splice(1, 1);
  return parts.join('|');
};

/** The one style, size aside, shared by every run of the lines, or null. */
function sharedKey(runs: readonly TextRun[]): string | null {
  const first = runs[0];
  if (!first) return null;
  const key = styleKey(first);
  return runs.every((r) => styleKey(r) === key) ? key : null;
}

/**
 * Runs that can be one paragraph although they differ in typeface or colour (a bold word, a red word): one size, the same
 * spacing, mode, rise and orientation, a device fill colour, and a typeface the document names. Anything else (a larger word,
 * a pattern fill, a skewed word) is not mixed text we can write back safely.
 */
export function mixable(runs: readonly TextRun[]): boolean {
  const first = runs[0];
  if (!first) return false;
  const fixed = (r: TextRun): string => {
    const p = r.style.split('|');
    return [p[3], p[4], p[5], p[6], p[7]].join('|');
  };
  const orientation = (r: TextRun): string => [r.matrix[0], r.matrix[1], r.matrix[2], r.matrix[3]].map((v) => v.toFixed(3)).join(',');
  return runs.every((r) => {
    const fill = r.style.split('|')[2] ?? '';
    return fixed(r) === fixed(first) && orientation(r) === orientation(first) && Math.abs(r.fontSize - first.fontSize) <= 0.001 && r.font.ref !== null && /^(g|rg|k) [-\d. ]+$/.test(fill) && !r.decorative;
  });
}

/** The style (typeface and colour) that most characters of the runs have. */
export function dominantKey(runs: readonly TextRun[]): string | null {
  const weight = new Map<string, number>();
  for (const r of runs) weight.set(styleKey(r), (weight.get(styleKey(r)) ?? 0) + r.text.replace(/\s/g, '').length);
  let best: string | null = null;
  let most = -1;
  for (const [key, n] of weight) if (n > most) ((best = key), (most = n));
  return best;
}

/** Small capitals as word processors write them: capitals at full size and the rest as capitals about 70-85% as large. */
export interface SmallCaps {
  /** Size (font size times scale) of the full capitals. */
  big: number;
  small: number;
}
const MIN_RATIO = 0.6;
const MAX_RATIO = 0.95;

/** Whether two sizes could be the two sizes of small capitals. */
const pairable = (small: number, big: number): boolean => small < big && small / big >= MIN_RATIO && small / big <= MAX_RATIO;

/**
 * Small capitals, when the runs show them: one typeface at exactly two sizes, no lower-case letters anywhere (the small letters
 * are capitals), at least one full-size capital and a few small ones. Otherwise null.
 */
export function smallCapsOf(runs: readonly TextRun[]): SmallCaps | null {
  if (runs.length < 2 || sharedKey(runs) === null) return null;
  const sizes = [...new Set(runs.map((r) => Math.round(em(r) * 20) / 20))].sort((a, b) => a - b);
  if (sizes.length !== 2) return null;
  const [small, big] = sizes as [number, number];
  if (!pairable(small, big)) return null;
  if (runs.some((r) => /\p{Ll}/u.test(r.text))) return null;
  const isSmall = (r: TextRun): boolean => Math.abs(em(r) - small) < 0.026;
  const smallLetters = runs.filter(isSmall).reduce((n, r) => n + (r.text.match(/\p{Lu}/gu)?.length ?? 0), 0);
  const bigCapital = runs.some((r) => !isSmall(r) && /\p{Lu}/u.test(r.text));
  return smallLetters >= 3 && bigCapital ? { big, small } : null;
}

/** True for a run drawn at the small size of small capitals. */
export const isSmallCap = (r: TextRun, sc: SmallCaps): boolean => Math.abs(em(r) - sc.small) < 0.026;

const lineLeft = (line: readonly TextRun[]): number => (line[0] as TextRun).matrix[4];
const lineBaseline = (line: readonly TextRun[]): number => (line[0] as TextRun).matrix[5];
export const lineRight = (line: readonly TextRun[]): number => Math.max(...line.map((r) => r.matrix[4] + r.advance));

export type Align = 'left' | 'center' | 'right' | 'justify';

const lineCenter = (line: readonly TextRun[]): number => (lineLeft(line) + lineRight(line)) / 2;
const words = (line: readonly TextRun[]): number => lineText(line).trim().split(/\s+/).length;

/**
 * The ways a set of lines can line up: all on one left edge (the first line may be indented), all against one right edge, or
 * all around one centre. Lines of equal width fit several ways. Centred and right-aligned lines are only taken after a line of
 * several words: a column of numbers or labels is not a paragraph.
 */
export function fitting(lines: readonly (readonly TextRun[])[], unit: number): Set<'left' | 'right' | 'center'> {
  const out = new Set<'left' | 'right' | 'center'>();
  const first = lines[0] as readonly TextRun[];
  if (lines.length === 1) return new Set(['left']);
  const second = lines[1] as readonly TextRun[];
  const body = lines.slice(1);
  const firstOk = Math.abs(lineLeft(first) - lineLeft(second)) <= 0.4 * unit || (lineLeft(second) < lineLeft(first) && lineLeft(first) - lineLeft(second) <= 4 * unit);
  if (firstOk && body.every((l) => Math.abs(lineLeft(l) - lineLeft(second)) <= 0.4 * unit)) out.add('left');
  if (words(first) >= 2) {
    if (lines.every((l) => Math.abs(lineRight(l) - lineRight(first)) <= 0.4 * unit)) out.add('right');
    if (lines.every((l) => Math.abs(lineCenter(l) - lineCenter(first)) <= 0.5 * unit)) out.add('center');
  }
  return out;
}

/** The alignment of a whole paragraph, from its lines. */
export function blockAlignment(block: readonly TextRun[][], crop?: { x0: number; x1: number }): Align {
  const unit = em((block[0] as TextRun[])[0] as TextRun);
  if (block.length < 2) {
    // A single line cannot show how it lines up with others: it counts as centred when it sits in the middle of the page with room on both sides.
    const only = block[0] as TextRun[] | undefined;
    if (!only || !crop || words(only) < 2) return 'left';
    const width = crop.x1 - crop.x0;
    const centred = Math.abs(lineCenter(only) - (crop.x0 + crop.x1) / 2) <= 0.5 * unit;
    return centred && lineLeft(only) - crop.x0 > 0.15 * width ? 'center' : 'left';
  }
  const ways = fitting(block, unit);
  if (ways.has('left')) {
    const body = block.slice(0, -1);
    if (block.length >= 3 && words(block[0] as TextRun[]) >= 3 && body.every((l) => Math.abs(lineRight(l) - lineRight(body[0] as TextRun[])) <= 0.5 * unit)) return 'justify';
    return 'left';
  }
  return ways.has('right') ? 'right' : ways.has('center') ? 'center' : 'left';
}

/**
 * Groups consecutive lines into paragraphs: same style, regular spacing below one another, and lines that line up with one
 * another (all on one left edge, one right edge or one centre). A line that mixes styles is a paragraph of its own.
 */
export function planBlocks(lines: readonly TextRun[][]): TextRun[][][] {
  const blocks: TextRun[][][] = [];
  let current: TextRun[][] = [];
  const flush = (): void => {
    if (current.length > 0) blocks.push(current);
    current = [];
  };
  // The key of a line is its one style or, for a line that mixes typefaces or colours in one size, the style most of it has.
  // A line joins the paragraph above only when that is the paragraph's own main style, so a bold heading above a regular
  // paragraph stays a paragraph of its own while a paragraph with a bold word in it stays one.
  const keyOf = (line: readonly TextRun[]): string | null => sharedKey(line) ?? (mixable(line) ? dominantKey(line) : null);
  for (const line of lines) {
    const key = keyOf(line);
    const previous = current[current.length - 1];
    if (!previous || key === null || keyOf(current.flat()) !== key || !mixable([...current.flat(), ...line]) && sharedKey([...current.flat(), ...line]) === null) {
      flush();
      current.push(line);
      continue;
    }
    // The same typeface and colour at one size, or at the two sizes of small capitals.
    const joined = [...current.flat(), ...line];
    const sizes = new Set(joined.map((r) => Math.round(em(r) * 20) / 20));
    const oneSize = sizes.size === 1;
    if (!oneSize && smallCapsOf(joined) === null) {
      flush();
      current.push(line);
      continue;
    }
    const unit = Math.min(...joined.map(em));
    const step = lineBaseline(previous) - lineBaseline(line);
    let ok = step >= 0.9 * unit && step <= 2.5 * unit * (oneSize ? 1 : 1.4);
    if (ok && current.length >= 2) {
      const first = current[0] as TextRun[];
      const second = current[1] as TextRun[];
      const regular = Math.abs(step - (lineBaseline(first) - lineBaseline(second))) <= 0.12 * unit;
      // Small capitals set as HTML (e-book converters): a line with a full-size capital is taller than one of small letters only,
      // so the spacing varies from line to line between about 1.2 times the small size and 1.2 times the full size. Steps that all
      // stay in that range continue the paragraph; a larger one is the gap before the next paragraph.
      const big = Math.max(...joined.map(em));
      const htmlLine = (s: number): boolean => s >= 1.05 * unit && s <= 1.3 * big;
      const steps = [...current, line].slice(1).map((l, i) => lineBaseline([...current, line][i] as TextRun[]) - lineBaseline(l));
      ok = regular || (!oneSize && steps.every(htmlLine));
    }
    if (ok) ok = fitting([...current, line], unit).size > 0;
    if (ok) current.push(line);
    else {
      flush();
      current.push(line);
    }
  }
  flush();
  return blocks;
}

/** Two runs touch when the second starts where the first ends; up to WORD_GAP further apart it is a space between words. */
export const TOUCH_GAP = 0.12;
export const WORD_GAP = 0.8;

/** True when `b` continues the line that `a` is on: same baseline, similar size, and not far from where `a` ends. */
export function continues(a: TextRun, b: TextRun): boolean {
  const ea = em(a);
  const eb = em(b);
  if (!(ea > 0) || !(eb > 0)) return false;
  // Small capitals put full-size and smaller capitals of one typeface on one baseline.
  const sameSize = Math.abs(ea - eb) <= 0.1 * ea;
  const mixed = !sameSize && a.font.ref !== null && a.font.ref === b.font.ref && styleKey(a) === styleKey(b) && pairable(Math.min(ea, eb), Math.max(ea, eb));
  if (!sameSize && !mixed) return false;
  const small = Math.min(ea, eb);
  if (Math.abs(a.matrix[5] - b.matrix[5]) > 0.15 * small) return false;
  const gap = (b.matrix[4] - (a.matrix[4] + a.advance)) / small;
  return gap >= -0.35 && gap <= WORD_GAP;
}

/**
 * Word processors often leave the spaces out of the file and just move the next word along. For each run of a line: true when
 * a space is implied before it, because the words are apart but neither side has a space character of its own.
 */
export function virtualSpaces(line: readonly TextRun[]): boolean[] {
  const out: boolean[] = [];
  let previous: TextRun | null = null;
  for (const run of line) {
    let space = false;
    if (run.text.length > 0) {
      if (previous) {
        const gap = (run.matrix[4] - (previous.matrix[4] + previous.advance)) / Math.min(em(previous), em(run));
        space = gap > TOUCH_GAP && !/\s$/.test(previous.text) && !/^\s/.test(run.text);
      }
      previous = run;
    }
    out.push(space);
  }
  return out;
}

/** The text of a line, with a space wherever one is implied. */
export function lineText(line: readonly TextRun[], sc: SmallCaps | null = null): string {
  const spaces = virtualSpaces(line);
  return line.map((r, i) => (spaces[i] ? ' ' : '') + (sc && isSmallCap(r, sc) ? r.text.toLowerCase() : r.text)).join('');
}

/** The paragraph's text: lines joined by a space, or directly after a hyphen that ends a line before a lower-case letter. */
export function paragraphText(lines: readonly string[]): string {
  let out = '';
  lines.forEach((raw, i) => {
    const t = raw.replace(/\s+$/, '');
    if (i === 0) out = t;
    else out += (/[a-z]-$/.test(out) && /^[a-z]/.test(t) ? '' : ' ') + t.replace(/^\s+/, '');
  });
  return out;
}

/** Why a paragraph cannot be re-wrapped, or null when it can. `all` is every run of the page, in order. */
export function blockIssue(block: readonly TextRun[][], all: readonly TextRun[]): string | null {
  const runs = block.flat();
  if (runs.length === 0) return 'it has no text';
  if (new Set(runs.map((r) => r.style)).size > 1 && !(sharedKey(runs) !== null && smallCapsOf(runs) !== null) && !mixable(runs)) {
    return 'it mixes fonts, sizes or colours in a way that cannot be written back safely (a word of another size, a pattern colour or a skewed word), so it can only be edited one line at a time';
  }
  const last = runs[runs.length - 1] as TextRun;
  const next = all[all.indexOf(last) + 1];
  if (next && !next.positioned) return 'the text after it continues from where it ends, so changing its length would move that text';
  return null;
}

export interface Measure {
  /** Width in page units of one character, or throws when the font cannot show it. */
  char(ch: string): number;
}

/** Breaks `text` into lines no wider than `first` (the first line) and `rest` (the others), at spaces where possible. */
export function wrapParagraph(text: string, first: number, rest: number, measure: Measure): string[] {
  const lines: string[] = [];
  let line = '';
  let width = 0;
  const limit = (): number => (lines.length === 0 ? first : rest);
  const widthOf = (s: string): number => Array.from(s).reduce((sum, ch) => sum + measure.char(ch), 0);
  const words = text.split(' ');
  words.forEach((word, i) => {
    const space = i === 0 ? 0 : measure.char(' ');
    const w = widthOf(word);
    if (line !== '' && width + space + w > limit() + 1e-6) {
      lines.push(line);
      line = '';
      width = 0;
    }
    if (line === '' && w > limit() + 1e-6) {
      // A word wider than the line is broken between characters.
      for (const ch of Array.from(word)) {
        const cw = measure.char(ch);
        if (line !== '' && width + cw > limit() + 1e-6) {
          lines.push(line);
          line = '';
          width = 0;
        }
        line += ch;
        width += cw;
      }
      return;
    }
    if (line === '') {
      line = word;
      width = w;
    } else {
      line += ` ${word}`;
      width += space + w;
    }
  });
  lines.push(line);
  return lines;
}
