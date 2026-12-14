/**
 * Excel (.xlsx) from the page model: one sheet per page. Tables found by the layout of the text become rows and columns of cells
 * (numbers become numbers, everything else stays text exactly as written); every other line of text is a single cell in column A,
 * so nothing is left out. Formulas are never created.
 */

import type { DocumentModel } from './model';
import { blocksOf } from './tables';
import { contentTypesFor } from './office-common';
import { esc, zip } from './zip';

const colName = (i: number): string => {
  let n = i + 1;
  let s = '';
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
};
const NUMBER = /^[-+]?(\d{1,3}(,\d{3})+|\d+)(\.\d+)?$/;
export function numberOf(text: string): number | null {
  const t = text.trim();
  if (!NUMBER.test(t) || /^[-+]?0\d/.test(t.replace(/,/g, ''))) return null;
  const v = Number(t.replace(/,/g, ''));
  return Number.isFinite(v) && Math.abs(v) < 1e15 && t.replace(/[^\d]/g, '').length <= 15 ? v : null;
}

export interface SheetData {
  name: string;
  rows: Array<Array<string | number | null>>;
  tables: number;
}

export function sheetsFromModel(model: DocumentModel): SheetData[] {
  return model.pages.map((page) => {
    const rows: Array<Array<string | number | null>> = [];
    let tables = 0;
    for (const b of blocksOf(page)) {
      if (b.kind === 'text') rows.push([b.row.cells.map((c) => c.text).join(' ')]);
      else {
        tables++;
        for (const r of b.rows) rows.push(r.cols.map((c) => (c === null ? null : (numberOf(c) ?? c))));
      }
    }
    return { name: `Page ${page.index + 1}`, rows, tables };
  });
}

export async function xlsxFromModel(model: DocumentModel): Promise<{ bytes: Uint8Array; warnings: string[]; tables: number }> {
  const sheets = sheetsFromModel(model);
  const warnings = [...model.warnings];
  for (const p of model.pages) for (const n of p.notes) warnings.push(`Page ${p.index + 1}: ${n}.`);
  const enc = new TextEncoder();
  const sheetXml = sheets.map((s) => {
    const widths: number[] = [];
    const rowsXml = s.rows
      .map((r, ri) => {
        const cells = r
          .map((v, ci) => {
            if (v === null) return '';
            const len = typeof v === 'number' ? String(v).length : Math.min(v.length, 60);
            widths[ci] = Math.max(widths[ci] ?? 8, Math.min(60, len + 2));
            return typeof v === 'number' ? `<c r="${colName(ci)}${ri + 1}"><v>${v}</v></c>` : `<c r="${colName(ci)}${ri + 1}" t="inlineStr"><is><t xml:space="preserve">${esc(v)}</t></is></c>`;
          })
          .join('');
        return `<row r="${ri + 1}">${cells}</row>`;
      })
      .join('');
    const cols = widths.length > 1 ? `<cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${(w ?? 8).toFixed(1)}" customWidth="1"/>`).join('')}</cols>` : '';
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${cols}<sheetData>${rowsXml}</sheetData></worksheet>`;
  });
  const parts = [
    { name: 'xl/workbook.xml', type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml' },
    { name: 'xl/styles.xml', type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml' },
    ...sheets.map((_, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml' })),
  ];
  const bytes = await zip([
    { name: '[Content_Types].xml', data: enc.encode(contentTypesFor(parts, [['rels', 'application/vnd.openxmlformats-package.relationships+xml'], ['xml', 'application/xml']])) },
    { name: '_rels/.rels', data: enc.encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>') },
    { name: 'xl/workbook.xml', data: enc.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheets.map((s, i) => `<sheet name="${esc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`) },
    { name: 'xl/_rels/workbook.xml.rels', data: enc.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`) },
    { name: 'xl/styles.xml', data: enc.encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs></styleSheet>') },
    ...sheetXml.map((x, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: enc.encode(x) })),
  ]);
  return { bytes, warnings, tables: sheets.reduce((n, s) => n + s.tables, 0) };
}
