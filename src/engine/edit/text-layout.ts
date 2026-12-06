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

const lineLeft = (line: readonly TextRun[]): number => (line[0] as TextRun).matrix[4];
const lineBaseline = (line: readonly TextRun[]): number => (line[0] as TextRun).matrix[5];
export const lineRight = (line: readonly TextRun[]): number => Math.max(...line.map((r) => r.matrix[4] + r.advance));

/**
 * Groups consecutive lines into paragraphs: same style, regular spacing below one another, the same left edge (the first
 * line may be indented). A line that mixes styles is a paragraph of its own.
 */
export function planBlocks(lines: readonly TextRun[][]): TextRun[][][] {
  const blocks: TextRun[][][] = [];
  let current: TextRun[][] = [];
  const flush = (): void => {
    if (current.length > 0) blocks.push(current);
    current = [];
  };
  for (const line of lines) {
    const style = lineStyle(line);
    const previous = current[current.length - 1];
    if (!previous || style === null || lineStyle(previous) !== style) {
      flush();
      current.push(line);
      continue;
    }
    const unit = em(line[0] as TextRun);
    const step = lineBaseline(previous) - lineBaseline(line);
    let ok = step >= 0.9 * unit && step <= 2.5 * unit;
    if (ok && current.length >= 2) {
      const first = current[0] as TextRun[];
      const second = current[1] as TextRun[];
      ok = Math.abs(step - (lineBaseline(first) - lineBaseline(second))) <= 0.12 * unit;
    }
    if (ok) {
      const left = lineLeft(line);
      if (current.length === 1) ok = Math.abs(left - lineLeft(previous)) <= 0.4 * unit || (left < lineLeft(previous) && lineLeft(previous) - left <= 4 * unit);
      else ok = Math.abs(left - lineLeft(current[1] as TextRun[])) <= 0.4 * unit;
    }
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
  if (!(ea > 0) || Math.abs(ea - eb) > 0.1 * ea) return false;
  if (Math.abs(a.matrix[5] - b.matrix[5]) > 0.15 * ea) return false;
  const gap = (b.matrix[4] - (a.matrix[4] + a.advance)) / ea;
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
        const gap = (run.matrix[4] - (previous.matrix[4] + previous.advance)) / em(previous);
        space = gap > TOUCH_GAP && !/\s$/.test(previous.text) && !/^\s/.test(run.text);
      }
      previous = run;
    }
    out.push(space);
  }
  return out;
}

/** The text of a line, with a space wherever one is implied. */
export function lineText(line: readonly TextRun[]): string {
  const spaces = virtualSpaces(line);
  return line.map((r, i) => (spaces[i] ? ' ' : '') + r.text).join('');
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
  if (block.some((line) => lineStyle(line) === null) || new Set(runs.map((r) => r.style)).size > 1) {
    return 'it mixes fonts, sizes or colours (such as a bold word), so it can only be edited one line at a time';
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
