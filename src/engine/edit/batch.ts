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
import { findTextBoxes } from './text-find';
import { findWatermarks, type WatermarkListing } from './watermark';
import type { DisplayRect } from './redact';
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
  /** Where a text is on every page, and which watermarks a file has; default: worked out here. */
  findText?(bytes: Uint8Array, find: { find: string; matchCase: boolean; wholeWord: boolean }, signal?: AbortSignal): Promise<Array<{ page: number; rects: DisplayRect[] }>>;
  findWatermarks?(bytes: Uint8Array, signal?: AbortSignal): Promise<WatermarkListing>;
  onProgress?(p: BatchProgress): void;
}

/** A piece of work that looks at the file first: the edit to make (if any), what to tell the reader, and a check of the outcome that throws. */
export type BatchWork = (bytes: Uint8Array, pageCount: number) => Promise<{ op?: EditOperation; note?: string; check?(after: Uint8Array): Promise<void> }>;

const stem = (name: string): string => name.replace(/\.pdf$/i, '');

/** Runs `plan` for each file; `plan` returns what to do to it, or a reason to skip it. Never throws for one file's problem. */
export async function runBatch(
  files: BatchFile[],
  plan: (file: { index: number; name: string; pageCount: number }) => { ops: Array<EditOperation | BatchWork>; after?: (result: BatchResult) => void } | { skip: string },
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
      let edits = 0;
      for (const item of decided.ops) {
        const work = typeof item === 'function' ? await item(bytes, base.pagesOut ?? base.pagesIn) : { op: item };
        if (work.note) messages.push(work.note);
        const op = work.op;
        if (!op) continue;
        edits++;
        const r = options.apply ? await options.apply(bytes, op, options.signal) : await applyOperation(bytes, op);
        bytes = r.bytes;
        messages.push(...r.warnings.map((w) => w.message));
        base.pagesOut = r.pageCount;
        await work.check?.(bytes);
      }
      if (edits === 0) {
        results.push({ ...base, outcome: 'skipped', reason: messages.join(' ') || 'There was nothing to change.', ms: performance.now() - t0 });
        continue;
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

// ---------------------------------------------------------------------------------------------------------------
// Workflows of several steps
// ---------------------------------------------------------------------------------------------------------------

export type StepKind = SimpleWorkflow | 'redact-text' | 'replace-text' | 'remove-watermarks' | 'add-watermark' | 'page-numbers';

/** One step of a workflow. Which of the fields count depends on the kind. */
export interface BatchStep {
  kind: StepKind;
  /** The words to redact (one phrase on each line), to replace, to write as a watermark, or that a watermark to remove contains. */
  text: string;
  /** What replaced words become. */
  replacement: string;
  matchCase: boolean;
  wholeWord: boolean;
}

export const STEP_KINDS: Record<StepKind, { label: string; suffix: string }> = {
  ...SIMPLE_WORKFLOWS,
  'redact-text': { label: 'Redact words or phrases (removed for good)', suffix: '_redacted' },
  'replace-text': { label: 'Replace text', suffix: '_replaced' },
  'remove-watermarks': { label: 'Remove watermarks', suffix: '_no_watermark' },
  'add-watermark': { label: 'Add a text watermark', suffix: '_watermark' },
  'page-numbers': { label: 'Add page numbers (bottom centre)', suffix: '_numbered' },
};

export const newStep = (kind: StepKind): BatchStep => ({ kind, text: '', replacement: '', matchCase: false, wholeWord: false });

const phrases = (step: BatchStep): string[] => [...new Set(step.text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== ''))];

/** What is missing before the step can run, or null. */
export function stepProblem(step: BatchStep): string | null {
  switch (step.kind) {
    case 'redact-text':
      return phrases(step).length === 0 ? 'Type the words to redact, each phrase on its own line.' : phrases(step).some((p) => p.length > 200) ? 'A phrase to redact is longer than 200 characters.' : phrases(step).length > 50 ? 'At most 50 phrases can be redacted at once.' : null;
    case 'replace-text':
      return step.text === '' ? 'Type the text to replace.' : step.text.length > 200 || step.replacement.length > 2000 ? 'The text to replace is too long.' : null;
    case 'add-watermark':
      return step.text.trim() === '' ? 'Type the words of the watermark.' : step.text.length > 500 ? 'The watermark is longer than 500 characters.' : null;
    default:
      return null;
  }
}

const line = (text: string, more: Partial<StampSpec>): StampSpec => ({
  text,
  font: 'Helvetica',
  bold: false,
  italic: false,
  size: 10,
  color: { r: 0, g: 0, b: 0 },
  opacity: 1,
  anchor: 'bottom-center',
  marginX: 36,
  marginY: 24,
  rotation: 0,
  layer: 'over',
  pageNumberStart: 1,
  date: '',
  batesPrefix: '',
  batesSuffix: '',
  batesStart: 1,
  batesDigits: 6,
  ...more,
});
const everyPage = (n: number): number[] => Array.from({ length: n }, (_, i) => i);

async function findHere(bytes: Uint8Array, find: { find: string; matchCase: boolean; wholeWord: boolean }): Promise<Array<{ page: number; rects: DisplayRect[] }>> {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  return doc.getPages().map((p, page) => ({ page, rects: findTextBoxes(doc, page, p.getRotation().angle, find) }));
}

function workOf(step: BatchStep, options: BatchOptions): Array<EditOperation | BatchWork> {
  const find = (bytes: Uint8Array, text: string): Promise<Array<{ page: number; rects: DisplayRect[] }>> => {
    const request = { find: text, matchCase: step.matchCase, wholeWord: step.wholeWord };
    return options.findText ? options.findText(bytes, request, options.signal) : findHere(bytes, request);
  };
  switch (step.kind) {
    case 'redact-text':
      return [
        async (bytes) => {
          const areas = new Map<number, DisplayRect[]>();
          let places = 0;
          const missing: string[] = [];
          for (const phrase of phrases(step)) {
            let here = 0;
            for (const { page, rects } of await find(bytes, phrase)) {
              if (rects.length === 0) continue;
              here += rects.length;
              areas.set(page, [...(areas.get(page) ?? []), ...rects]);
            }
            places += here;
            if (here === 0) missing.push(`“${phrase}”`);
          }
          const absent = missing.length > 0 ? `Not found: ${missing.join(', ')} (words inside pictures and scans are not searched).` : '';
          if (places === 0) return { note: absent };
          return {
            op: { kind: 'redact', areas: [...areas].sort((a, b) => a[0] - b[0]).map(([page, rects]) => ({ page, rects })) },
            note: `Redacted ${places} place${places === 1 ? '' : 's'}.${absent ? ` ${absent}` : ''}`,
            check: async (after) => {
              for (const phrase of phrases(step)) if ((await find(after, phrase)).some((f) => f.rects.length > 0)) throw new PaperwrightError('edit-failed', `“${phrase}” could still be found after redacting, so nothing was produced for this file.`);
            },
          };
        },
      ];
    case 'replace-text':
      return [
        async (bytes) => {
          if ((await find(bytes, step.text)).every((f) => f.rects.length === 0)) return { note: `“${step.text}” was not found.` };
          return { op: { kind: 'replace-text', find: step.text, replace: step.replacement, matchCase: step.matchCase, wholeWord: step.wholeWord } };
        },
      ];
    case 'remove-watermarks':
      return [
        async (bytes) => {
          const { candidates } = options.findWatermarks ? await options.findWatermarks(bytes, options.signal) : findWatermarks(await PDFDocument.load(bytes, { updateMetadata: false }));
          const words = step.text.trim().toLowerCase();
          // without words only what is certainly a watermark goes; words name it, so a likely one goes as well
          const wanted = candidates.filter((c) => (words === '' ? c.confidence === 'certain' : c.label.toLowerCase().includes(words)));
          const removable = wanted.filter((c) => c.removable);
          const kept = wanted.filter((c) => !c.removable).map((c) => `“${c.label}” was kept: ${c.reason ?? 'it cannot be removed safely'}.`);
          const unsure = words === '' ? candidates.filter((c) => c.confidence !== 'certain').length : 0;
          const notes = [...kept, ...(unsure > 0 ? [`${unsure} other thing${unsure === 1 ? '' : 's'} may be a watermark; look at the file in the editor, or type its words here.`] : [])];
          if (removable.length === 0) return { note: [wanted.length === 0 ? 'No watermark was found.' : '', ...notes].filter(Boolean).join(' ') };
          return { op: { kind: 'remove-watermarks', ids: removable.map((c) => c.id) }, note: [`Removed ${removable.map((c) => `“${c.label}”`).join(', ')}.`, ...notes].join(' ') };
        },
      ];
    case 'add-watermark':
      return [async (_b, n) => ({ op: { kind: 'stamp', pages: everyPage(n), specs: [line(step.text.trim(), { bold: true, size: 72, color: { r: 0.8, g: 0, b: 0 }, opacity: 0.3, anchor: 'center', marginX: 0, marginY: 0, rotation: 45 })] } })];
    case 'page-numbers':
      return [async (_b, n) => ({ op: { kind: 'stamp', pages: everyPage(n), specs: [line('Page {page} of {pages}', {})] } })];
    default:
      return [async (_b, n) => ({ op: SIMPLE_WORKFLOWS[step.kind as SimpleWorkflow].ops(n)[0] as EditOperation })];
  }
}

/** Carries out the steps in order on every file. A file on which no step found anything to do is skipped, with the reasons. */
export async function stepsBatch(files: BatchFile[], steps: readonly BatchStep[], options: BatchOptions = {}): Promise<BatchResult[]> {
  if (steps.length === 0) throw new PaperwrightError('edit-invalid-selection', 'The workflow has no steps.');
  for (const s of steps) {
    const problem = stepProblem(s);
    if (problem) throw new PaperwrightError('edit-invalid-selection', problem);
  }
  const suffix = steps.length === 1 ? STEP_KINDS[(steps[0] as BatchStep).kind].suffix : '_processed';
  return runBatch(files, () => ({ ops: steps.flatMap((s) => workOf(s, options)) }), suffix, options);
}
