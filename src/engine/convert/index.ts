import { PaperwrightError } from '../../shared/errors';
import { docxFromModel } from './docx';
import { readModel, type DocumentModel } from './model';
import type { PictureSet } from './office-common';
import { pptxFromModel } from './pptx';
import { textFromModel } from './text';
import { xlsxFromModel } from './xlsx';

export type ExportFormat = 'docx' | 'xlsx' | 'pptx' | 'txt';
export interface ExportResult {
  bytes: Uint8Array;
  extension: string;
  mime: string;
  warnings: string[];
  /** Pages that have no text (scans): the output holds no text for them, and OCR is the way to get some. */
  pagesWithoutText: number[];
  summary: string;
}

export const MIME: Record<ExportFormat, string> = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain;charset=utf-8',
};

/** Which pictures of which pages a converter can use (the interface cuts them out of the rendered pages). */
export async function pictureNeeds(bytes: Uint8Array, pages?: number[]): Promise<DocumentModel> {
  return readModel(bytes, pages);
}

export async function exportPdf(bytes: Uint8Array, format: ExportFormat, options: { pages?: number[]; pictures?: PictureSet; model?: DocumentModel } = {}): Promise<ExportResult> {
  const model = options.model ?? (await readModel(bytes, options.pages));
  if (model.pages.length === 0) throw new PaperwrightError('edit-invalid-selection', 'There are no pages to convert.');
  const pagesWithoutText = model.pages.filter((p) => p.textChars === 0).map((p) => p.index);
  let out: { bytes: Uint8Array; warnings: string[] };
  let extra = '';
  if (format === 'docx') out = await docxFromModel(model, options.pictures);
  else if (format === 'pptx') out = await pptxFromModel(model, options.pictures);
  else if (format === 'xlsx') {
    const x = await xlsxFromModel(model);
    out = x;
    extra = `, ${x.tables} table${x.tables === 1 ? '' : 's'} found`;
  } else {
    const t = textFromModel(model);
    out = { bytes: new TextEncoder().encode(t.text), warnings: t.warnings };
  }
  const warnings = [...out.warnings];
  if (pagesWithoutText.length > 0) warnings.push(`Pages ${pagesWithoutText.map((p) => p + 1).join(', ')} have no text (scanned pictures). Recognize them first (OCR) to get text in the result.`);
  const chars = model.pages.reduce((n, p) => n + p.convertedChars, 0);
  return { bytes: out.bytes, extension: format, mime: MIME[format], warnings, pagesWithoutText, summary: `${model.pages.length} page${model.pages.length === 1 ? '' : 's'}, ${chars} characters of text${extra}` };
}
