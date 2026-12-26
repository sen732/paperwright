import type { DocumentModel } from './model';
import { blocksOf } from './tables';
import { numberOf } from './xlsx';

/**
 * Comma-separated values: the rows of the tables found on the pages, every other line of text as a row with one cell, and an empty row
 * between pages. The file starts with the mark that makes spreadsheet programs read it as UTF-8. Thousands separators are left out of
 * numbers so that they are numbers everywhere. Text that a spreadsheet would run as a formula gets an apostrophe in front.
 */
export function csvFromModel(model: DocumentModel): { text: string; warnings: string[]; tables: number } {
  const warnings = [...model.warnings];
  let tables = 0;
  let guarded = 0;
  const cell = (raw: string | null): string => {
    if (raw === null) return '';
    let v = raw;
    if (numberOf(v) !== null) return v.trim().replace(/,/g, '');
    if (/^\s*[=+\-@]/.test(v) && !/^\s*[-+]?[\d.,\s]+%?$/.test(v) && /[=+\-@]\s*[\w("']/.test(v)) {
      v = `'${v}`;
      guarded++;
    }
    return /[",\r\n]|^\s|\s$/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
  };
  const pages = model.pages.map((page) => {
    for (const n of page.notes) warnings.push(`Page ${page.index + 1}: ${n}.`);
    const rows: string[] = [];
    for (const b of blocksOf(page)) {
      if (b.kind === 'text') rows.push(cell(b.row.cells.map((c) => c.text).join(' ')));
      else {
        tables++;
        for (const r of b.rows) rows.push(r.cols.map(cell).join(','));
      }
    }
    return rows.join('\r\n');
  });
  if (guarded > 0) warnings.push(`${guarded} cell${guarded === 1 ? ' starts' : 's start'} like a formula and got an apostrophe in front, so that no program runs ${guarded === 1 ? 'it' : 'them'}.`);
  return { text: `\ufeff${pages.join('\r\n\r\n')}\r\n`, warnings, tables };
}
