/**
 * Page labels: the names a reader shows for pages ("i", "ii", "A-1", "12"), which can differ from the page's position.
 *
 * A label scheme is a list of ranges. Each range starts at a page and runs until the next range; it has a numbering style
 * (decimal, roman or letters, or none for a prefix-only label), an optional prefix and the number its first page shows.
 * Reading folds the per-page labels the file defines back into ranges; writing replaces the whole scheme with a flat number
 * tree. Page operations (delete, move, insert...) already carry labels along with the pages.
 */

import { PDFArray, PDFDict, PDFHexString, PDFNumber, type PDFDocument } from 'pdf-lib';
import { PaperwrightError } from '../../shared/errors';
import { N } from './pdf-objects';
import { capturePageLabels } from './structure';
import type { PageLabelRange } from './types';

export const LABEL_STYLES = ['D', 'R', 'r', 'A', 'a'] as const;
const MAX_START = 1_000_000_000;
const MAX_PREFIX = 100;

const refuse = (detail: string): PaperwrightError => new PaperwrightError('edit-invalid-selection', `The page labels cannot be changed: ${detail}.`);

function roman(n: number): string {
  const table: Array<[number, string]> = [[1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']];
  let out = '';
  for (const [value, text] of table) while (n >= value) (out += text), (n -= value);
  return out;
}

/** The label a page shows: `offset` pages after the first page of the range. */
export function formatPageLabel(range: PageLabelRange, offset: number): string {
  const n = range.start + offset;
  let body = '';
  switch (range.style) {
    case 'D':
      body = String(n);
      break;
    case 'R':
      body = roman(n);
      break;
    case 'r':
      body = roman(n).toLowerCase();
      break;
    case 'A':
    case 'a': {
      // A..Z, then AA..ZZ, then AAA..ZZZ (the letter is repeated, as the PDF specification describes).
      const letter = String.fromCharCode((range.style === 'A' ? 65 : 97) + ((n - 1) % 26));
      body = letter.repeat(Math.floor((n - 1) / 26) + 1);
      break;
    }
    default:
      body = '';
  }
  return `${range.prefix}${body}`;
}

/** The ranges the file defines (empty when it defines none). */
export function readPageLabelRanges(doc: PDFDocument): PageLabelRange[] {
  const labels = capturePageLabels(doc);
  if (!labels) return [];
  const ranges: PageLabelRange[] = [];
  labels.forEach((label, i) => {
    const style = (label.style && (LABEL_STYLES as readonly string[]).includes(label.style) ? label.style : null) as PageLabelRange['style'];
    const last = ranges[ranges.length - 1];
    const lastCount = last ? i - last.from : 0;
    if (last && last.style === style && last.prefix === label.prefix && (style === null || label.value === last.start + lastCount)) return;
    ranges.push({ from: i, style, prefix: label.prefix, start: style === null ? 1 : label.value });
  });
  return ranges;
}

/** Replaces the page labels with `ranges`. An empty list removes them. */
export function writePageLabelRanges(doc: PDFDocument, ranges: readonly PageLabelRange[]): void {
  const ctx = doc.context;
  if (!Array.isArray(ranges) || ranges.length > 10_000) throw refuse('there are too many ranges');
  if (ranges.length === 0) {
    doc.catalog.delete(N('PageLabels'));
    return;
  }
  const count = doc.getPageCount();
  let previous = -1;
  ranges.forEach((r, i) => {
    const label = `range ${i + 1}`;
    if (!Number.isInteger(r.from) || r.from < 0 || r.from >= count) throw refuse(`${label} starts on a page that does not exist`);
    if (r.from <= previous) throw refuse(`${label} must start after the one before it`);
    previous = r.from;
    if (r.style !== null && !(LABEL_STYLES as readonly string[]).includes(r.style)) throw refuse(`${label} has an unknown numbering style`);
    if (typeof r.prefix !== 'string' || r.prefix.length > MAX_PREFIX) throw refuse(`the prefix of ${label} is longer than ${MAX_PREFIX} characters`);
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(r.prefix)) throw refuse(`the prefix of ${label} contains control characters`);
    if (!Number.isInteger(r.start) || r.start < 1 || r.start > MAX_START) throw refuse(`${label} must start counting from a whole number between 1 and ${MAX_START}`);
    if (r.style === null && r.prefix === '') throw refuse(`${label} has neither a numbering style nor a prefix, so its pages would have no label`);
  });
  if (ranges[0]!.from !== 0) throw refuse('the first range must start on the first page');
  const nums = PDFArray.withContext(ctx);
  for (const r of ranges) {
    const dict = PDFDict.withContext(ctx);
    if (r.style) dict.set(N('S'), N(r.style));
    if (r.prefix) dict.set(N('P'), PDFHexString.fromText(r.prefix));
    if (r.style && r.start !== 1) dict.set(N('St'), PDFNumber.of(r.start));
    nums.push(PDFNumber.of(r.from));
    nums.push(dict);
  }
  const root = PDFDict.withContext(ctx);
  root.set(N('Nums'), nums);
  doc.catalog.set(N('PageLabels'), root);
}
