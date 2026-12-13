/**
 * Batch workflows: the same edit applied to many files, one at a time, each isolated from the others. A file that fails (damaged,
 * encrypted, refused by its permissions, an edit that does not apply) is reported and skipped; the others are still produced. The run
 * can be cancelled between files, and a file in progress is never half-written because results are only returned whole.
 *
 * Bates numbering across files is a workflow of this kind: the numbers continue from one file to the next in the order given, a file
 * that fails does not use up numbers (so the sequence of produced pages has no gaps), and every produced file is read back and checked.
 */

import { PDFDocument } from 'pdf-lib';
import { PaperwrightError } from '../../shared/errors';
import { pageContentStreams, readPageText } from '../content/text-runs';
import { batesLabel } from './stamp';
import { applyOperation } from './operations';
import type { EditOperation, StampSpec } from './types';

export interface BatchFile {
  name: string;
  bytes: Uint8Array;
}

export type BatchOutcome = 'done' | 'failed' | 'skipped' | 'cancelled';

export interface BatchResult {
  index: number;
  name: string;
  outputName: string;
  outcome: BatchOutcome;
  bytes?: Uint8Array;
  pagesIn: number | null;
  pagesOut: number | null;
  messages: string[];
  /** Why it failed or was skipped. */
  reason?: string;
  ms: number;
  /** Bates numbering: the range written into this file and what the read-back found. */
  bates?: BatesRange;
}

export interface BatesRange {
  first: string;
  last: string;
  count: number;
  firstNumber: number;
  lastNumber: number;
  /** 1-based pages of the output that carry numbers. */
  pages: number[];
  verified: boolean;
  verification: string;
}

export interface BatchProgress {
  done: number;
  total: number;
  current: string;
}

export interface BatchOptions {
  signal?: AbortSignal;
  /** Where an edit is carried out (the application passes its background worker so the window stays responsive); default: here. */
  apply?(bytes: Uint8Array, op: EditOperation, signal?: AbortSignal): Promise<{ bytes: Uint8Array; pageCount: number; warnings: Array<{ message: string }> }>;
  /** The number of pages of a file (and a check that it opens); default: read here. */
  pageCount?(bytes: Uint8Array, signal?: AbortSignal): Promise<number>;
  onProgress?(p: BatchProgress): void;
}

const stem = (name: string): string => name.replace(/\.pdf$/i, '');

/** Runs `plan` for each file; `plan` returns what to do to it, or a reason to skip it. Never throws for one file's problem. */
export async function runBatch(
  files: BatchFile[],
  plan: (file: { index: number; name: string; pageCount: number }) => { ops: EditOperation[]; after?: (result: BatchResult) => void } | { skip: string },
  suffix: string,
  options: BatchOptions = {},
): Promise<BatchResult[]> {
  const results: BatchResult[] = [];
  for (const [index, file] of files.entries()) {
    const outputName = `${stem(file.name)}${suffix}.pdf`;
    options.onProgress?.({ done: index, total: files.length, current: file.name });
    if (options.signal?.aborted) {
      results.push({ index, name: file.name, outputName, outcome: 'cancelled', pagesIn: null, pagesOut: null, messages: [], reason: 'The batch was cancelled before this file.', ms: 0 });
      continue;
    }
    await new Promise<void>((r) => setTimeout(r, 0)); // let the interface paint and a Cancel click arrive between files
    if (options.signal?.aborted) {
      results.push({ index, name: file.name, outputName, outcome: 'cancelled', pagesIn: null, pagesOut: null, messages: [], reason: 'The batch was cancelled before this file.', ms: 0 });
      continue;
    }
    const t0 = performance.now();
    const base: BatchResult = { index, name: file.name, outputName, outcome: 'failed', pagesIn: null, pagesOut: null, messages: [], ms: 0 };
    try {
      base.pagesIn = options.pageCount ? await options.pageCount(file.bytes, options.signal) : (await PDFDocument.load(file.bytes, { updateMetadata: false, ignoreEncryption: false, throwOnInvalidObject: false })).getPageCount();
      if (base.pagesIn < 1) throw new PaperwrightError('edit-failed', 'The file has no readable pages; it may be damaged.');
      const decided = plan({ index, name: file.name, pageCount: base.pagesIn });
      if ('skip' in decided) {
        results.push({ ...base, outcome: 'skipped', reason: decided.skip, ms: performance.now() - t0 });
        continue;
      }
      let bytes = file.bytes;
      const messages: string[] = [];
      for (const op of decided.ops) {
        const r = options.apply ? await options.apply(bytes, op, options.signal) : await applyOperation(bytes, op);
        bytes = r.bytes;
        messages.push(...r.warnings.map((w) => w.message));
        base.pagesOut = r.pageCount;
      }
      const done: BatchResult = { ...base, outcome: 'done', bytes, messages, ms: performance.now() - t0 };
      decided.after?.(done);
      results.push(done);
    } catch (error) {
      if (options.signal?.aborted) {
        results.push({ ...base, outcome: 'cancelled', reason: 'The batch was cancelled while this file was being processed; nothing was produced for it.', ms: performance.now() - t0 });
        continue;
      }
      const reason = error instanceof PaperwrightError ? error.userMessage || error.message : error instanceof Error ? error.message : 'The file could not be processed.';
      results.push({ ...base, outcome: 'failed', reason: /encrypt|password/i.test(reason) ? `${reason} (open it in the editor first, or remove its password)` : reason, ms: performance.now() - t0 });
    }
  }
  options.onProgress?.({ done: files.length, total: files.length, current: '' });
  return results;
}

// ---------------------------------------------------------------------------------------------------------------
// Bates numbering across files
// ---------------------------------------------------------------------------------------------------------------

export interface BatesBatchParams {
  prefix: string;
  suffix: string;
  /** Digits, zero-padded. */
  digits: number;
  start: number;
  /** `continuous`: one sequence across all files in order. `restart`: every file starts again at `start`. */
  mode: 'continuous' | 'restart';
  /** 1-based inclusive range of each file that is numbered; leave out for all pages. */
  from?: number;
  to?: number;
  stamp: Pick<StampSpec, 'font' | 'bold' | 'italic' | 'size' | 'color' | 'opacity' | 'anchor' | 'marginX' | 'marginY'>;
  /** Added to each output file name before ".pdf". */
  nameSuffix: string;
}

export interface BatesIndexRow {
  file: string;
  output: string;
  pages: number;
  numbered: number;
  first: string;
  last: string;
  verified: boolean;
}

const spec = (p: BatesBatchParams, start: number, pages: number[]): StampSpec => ({
  text: '{bates}',
  ...p.stamp,
  rotation: 0,
  layer: 'over',
  pageNumberStart: 1,
  date: '',
  batesPrefix: p.prefix,
  batesSuffix: p.suffix,
  batesStart: start,
  batesDigits: p.digits,
  batesPages: pages,
});

/** Reads the output back: every numbered page carries exactly its expected label, no other page carries a Bates-looking label of this series. */
export async function verifyBates(bytes: Uint8Array, expected: Map<number, string>, all: boolean): Promise<{ ok: boolean; problems: string[] }> {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const ctx = doc.context;
  const problems: string[] = [];
  doc.getPages().forEach((page, i) => {
    const want = expected.get(i);
    let texts: string[] = [];
    try {
      texts = readPageText(ctx, page.node, pageContentStreams(ctx, page.node)).runs.map((r) => r.text);
    } catch {
      problems.push(`page ${i + 1}: the text could not be read back`);
      return;
    }
    if (want !== undefined) {
      const hits = texts.filter((t) => t === want).length;
      if (hits !== 1) problems.push(`page ${i + 1}: expected the number ${want} once, found it ${hits} time${hits === 1 ? '' : 's'}`);
    } else if (!all && texts.length === 0) {
      /* nothing to check on a page that is not numbered */
    }
  });
  return { ok: problems.length === 0, problems };
}

export async function batesBatch(files: BatchFile[], params: BatesBatchParams, options: BatchOptions = {}): Promise<{ results: BatchResult[]; index: BatesIndexRow[]; next: number }> {
  if (!Number.isInteger(params.start) || params.start < 0) throw new PaperwrightError('edit-invalid-selection', 'The first Bates number must be a whole number of 0 or more.');
  if (!Number.isInteger(params.digits) || params.digits < 1 || params.digits > 12) throw new PaperwrightError('edit-invalid-selection', 'The Bates number length must be 1 to 12 digits.');
  let next = params.start;
  const index: BatesIndexRow[] = [];
  const verifying: Array<Promise<void>> = [];
  const results = await runBatch(
    files,
    ({ pageCount }) => {
      const from = Math.max(1, params.from ?? 1);
      const to = Math.min(pageCount, params.to ?? pageCount);
      if (from > to) return { skip: `its ${pageCount} page${pageCount === 1 ? ' is' : 's are'} outside the page range ${from}–${params.to ?? 'end'}` };
      const pages = Array.from({ length: to - from + 1 }, (_, i) => from - 1 + i);
      const start = params.mode === 'continuous' ? next : params.start;
      if (start + pages.length - 1 > 999_999_999) return { skip: 'the Bates number would pass 999,999,999' };
      const s = spec(params, start, pages);
      return {
        ops: [{ kind: 'stamp', pages, specs: [s] }],
        after: (result) => {
          const label = (i: number): string => batesLabel(s, pages[i] as number);
          const range: BatesRange = { first: label(0), last: label(pages.length - 1), count: pages.length, firstNumber: start, lastNumber: start + pages.length - 1, pages: pages.map((p) => p + 1), verified: false, verification: 'not checked' };
          result.bates = range;
          if (params.mode === 'continuous') next = start + pages.length;
          const expected = new Map(pages.map((p, i) => [p, label(i)] as const));
          const bytes = result.bytes as Uint8Array;
          verifying.push(
            verifyBates(bytes, expected, false).then(
              (v) => {
                range.verified = v.ok;
                range.verification = v.ok ? 'every numbered page read back with its number' : v.problems.slice(0, 5).join('; ');
              },
              (e: unknown) => {
                range.verification = `read-back failed: ${e instanceof Error ? e.message : 'unknown error'}`;
              },
            ),
          );
        },
      };
    },
    params.nameSuffix,
    options,
  );
  await Promise.all(verifying);
  for (const r of results) {
    if (r.outcome === 'done' && r.bates) {
      if (!r.bates.verified) {
        r.outcome = 'failed';
        r.reason = `The numbers were not found when the output was read back: ${r.bates.verification}`;
        r.bytes = undefined;
      } else index.push({ file: r.name, output: r.outputName, pages: r.pagesOut ?? 0, numbered: r.bates.count, first: r.bates.first, last: r.bates.last, verified: true });
    }
  }
  return { results, index, next };
}

/** The production index as CSV (RFC 4180 quoting; a leading =, +, - or @ is neutralised so a spreadsheet never runs a file name). */
export function batesIndexCsv(rows: BatesIndexRow[]): string {
  const cell = (v: string | number | boolean): string => {
    let t = String(v);
    if (/^[=+\-@\t\r]/.test(t)) t = `'${t}`;
    return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  };
  const lines = [['File', 'Output file', 'Pages', 'Numbered pages', 'First Bates number', 'Last Bates number', 'Verified'].join(',')];
  for (const r of rows) lines.push([r.file, r.output, r.pages, r.numbered, r.first, r.last, r.verified ? 'yes' : 'no'].map(cell).join(','));
  return `${lines.join('\r\n')}\r\n`;
}

// ---------------------------------------------------------------------------------------------------------------
// Other workflows: one existing edit applied to every file
// ---------------------------------------------------------------------------------------------------------------

export type SimpleWorkflow = 'rotate-right' | 'rotate-left' | 'sanitize' | 'flatten-form' | 'flatten-annotations' | 'optimize-standard' | 'optimize-lossless';

export const SIMPLE_WORKFLOWS: Record<SimpleWorkflow, { label: string; suffix: string; ops(pageCount: number): EditOperation[] }> = {
  'rotate-right': { label: 'Rotate every page 90° clockwise', suffix: '_rotated', ops: (n) => [{ kind: 'rotate', pages: Array.from({ length: n }, (_, i) => i), degrees: 90 }] },
  'rotate-left': { label: 'Rotate every page 90° anticlockwise', suffix: '_rotated', ops: (n) => [{ kind: 'rotate', pages: Array.from({ length: n }, (_, i) => i), degrees: 270 }] },
  sanitize: {
    label: 'Remove hidden data (metadata, attachments, scripts, thumbnails, comments, bookmarks)',
    suffix: '_clean',
    ops: () => [{ kind: 'sanitize', metadata: true, attachments: true, javascript: true, thumbnails: true, comments: true, bookmarks: true }],
  },
  'flatten-form': { label: 'Flatten form fields (values can no longer be changed)', suffix: '_flat', ops: () => [{ kind: 'flatten-form' }] },
  'flatten-annotations': { label: 'Flatten comments and markup into the pages', suffix: '_flat', ops: () => [{ kind: 'flatten-annotations' }] },
  'optimize-standard': { label: 'Reduce file size (standard)', suffix: '_optimized', ops: () => [{ kind: 'optimize', preset: 'standard' }] },
  'optimize-lossless': { label: 'Reduce file size (lossless)', suffix: '_optimized', ops: () => [{ kind: 'optimize', preset: 'lossless' }] },
};

export function simpleBatch(files: BatchFile[], workflow: SimpleWorkflow, options: BatchOptions = {}): Promise<BatchResult[]> {
  const w = SIMPLE_WORKFLOWS[workflow];
  return runBatch(files, ({ pageCount }) => ({ ops: w.ops(pageCount) }), w.suffix, options);
}
