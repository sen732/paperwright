/**
 * WorkerEditRunner: runs editing jobs in a Web Worker so that a large document never freezes the interface.
 *
 *  - Jobs run one at a time, in the order they were submitted (the worker holds no document state).
 *  - Cancelling the running job (AbortSignal) terminates the worker, because the engine cannot be interrupted from inside;
 *    queued jobs are not lost, and a fresh worker starts for the next job.
 *  - A worker that crashes, fails to load, or sends something unreadable fails only the job it was running, with a
 *    'worker-crashed' error. If the worker cannot even start, jobs fall back to running on this thread (slower for large
 *    files, but the application keeps working) and `startFailure` says why.
 *  - dispose() terminates the worker and rejects everything pending.
 *
 * The worker is created through an injected factory, so the same code is tested with a controllable fake and, in a real
 * browser, with the real worker bundle.
 */

import { createInlineRunner, type EditRunner, type EditTask, type RunOptions } from '../../engine/edit/edit-runner';
import type { MergeInput, SplitPart } from '../../engine/edit/operations';
import type { DocumentAnalysis } from '../../engine/edit/analyze';
import type { BookmarkTree } from '../../engine/edit/bookmarks';
import type { LinkInfo } from '../../engine/edit/links';
import type { DestinationInfo } from '../../engine/edit/destinations';
import type { PortfolioInfo } from '../../engine/edit/portfolio';
import type { Salvaged } from '../../engine/edit/salvage';
import type { PageLabelRange } from '../../engine/edit/types';
import type { TextRunListing } from '../../engine/edit/text-edit';
import type { ObjectListing } from '../../engine/edit/object-edit';
import type { AnnotationInfo } from '../../engine/edit/annotations';
import type { MeasurementInfo } from '../../engine/edit/measure';
import type { DisplayRect } from '../../engine/edit/redact';
import type { FormFieldInfo } from '../../engine/edit/forms';
import type { XfdfExport } from '../../engine/edit/annotations-xfdf';
import type { FormDataFormat } from '../../engine/edit/forms-data';
import type { HiddenItem } from '../../engine/edit/sanitize';
import type { AttachmentInfo } from '../../engine/edit/attachments';
import type { PreflightOptions, PreflightReport } from '../../engine/edit/preflight';
import type { PdfaProfile, PdfaReport } from '../../engine/edit/pdfa';
import type { ColourConvertReport } from '../../engine/edit/colour-convert';
import type { FlattenJob, TransparencyReport } from '../../engine/edit/transparency';
import type { AccessibilityReport } from '../../engine/edit/accessibility';
import type { WatermarkListing } from '../../engine/edit/watermark';
import type { MarkListing, MarkMatches } from '../../engine/edit/watermark-pick';
import type { EditOperation, EditOptions, EditResult } from '../../engine/edit/types';
import type { WorkerRequest, WorkerResponse } from '../../engine/edit/worker-protocol';
import { PaperwrightError, USER_MESSAGES, makeError, type PaperwrightErrorCode } from '../../shared/errors';

/** The part of the Web Worker interface that is used. */
export interface WorkerLike {
  postMessage(message: WorkerRequest, transfer?: Transferable[]): void;
  terminate(): void;
  onmessage: ((event: { data: WorkerResponse }) => void) | null;
  onerror: ((event: { message?: string }) => void) | null;
  onmessageerror: ((event: unknown) => void) | null;
}

interface Job {
  id: number;
  task: EditTask;
  options: RunOptions;
  resolve(value: unknown): void;
  reject(error: unknown): void;
  abortListener: (() => void) | null;
  settled: boolean;
}

export interface WorkerEditRunnerStats {
  /** Workers started so far (a restart after cancel or crash counts). */
  started: number;
  running: boolean;
  queued: number;
}

export class WorkerEditRunner implements EditRunner {
  private worker: WorkerLike | null = null;
  private current: Job | null = null;
  private readonly queue: Job[] = [];
  private nextId = 1;
  private disposed = false;
  private started = 0;
  private everRan = false;
  private fallback: EditRunner | null = null;
  /** Why the worker could not be started, once it is known. */
  startFailure: string | null = null;

  constructor(private readonly createWorker: () => WorkerLike) {}

  get stats(): WorkerEditRunnerStats {
    return { started: this.started, running: this.current !== null, queued: this.queue.length };
  }

  analyze(bytes: Uint8Array, options: RunOptions = {}): Promise<DocumentAnalysis> {
    return this.submit({ type: 'analyze', bytes }, options) as Promise<DocumentAnalysis>;
  }

  listObjects(bytes: Uint8Array, pages: number[], key: string, options: RunOptions = {}): Promise<Array<{ page: number; listing: ObjectListing }>> {
    return this.submit({ type: 'object-list', bytes, pages, key }, options) as Promise<Array<{ page: number; listing: ObjectListing }>>;
  }

  listText(bytes: Uint8Array, pages: number[], key: string, options: RunOptions = {}): Promise<Array<{ page: number; listing: TextRunListing }>> {
    return this.submit({ type: 'text-runs', bytes, pages, key }, options) as Promise<Array<{ page: number; listing: TextRunListing }>>;
  }

  findText(bytes: Uint8Array, find: { find: string; matchCase: boolean; wholeWord: boolean }, pages?: number[], options: RunOptions = {}): Promise<Array<{ page: number; rects: DisplayRect[] }>> {
    return this.submit({ type: 'text-find', bytes, ...find, ...(pages ? { pages } : {}) }, options) as Promise<Array<{ page: number; rects: DisplayRect[] }>>;
  }

  exportComments(bytes: Uint8Array, source?: string, options: RunOptions = {}): Promise<XfdfExport> {
    return this.submit({ type: 'comments-export', bytes, ...(source ? { source } : {}) }, options) as Promise<XfdfExport>;
  }
  exportFormData(bytes: Uint8Array, format: FormDataFormat, options: RunOptions = {}): Promise<string> {
    return this.submit({ type: 'form-export', bytes, format }, options) as Promise<string>;
  }

  listFormFields(bytes: Uint8Array, options: RunOptions = {}): Promise<FormFieldInfo[]> {
    return this.submit({ type: 'form-list', bytes }, options) as Promise<FormFieldInfo[]>;
  }

  listAttachments(bytes: Uint8Array, options: RunOptions = {}): Promise<AttachmentInfo[]> {
    return this.submit({ type: 'attachments-list', bytes }, options) as Promise<AttachmentInfo[]>;
  }

  extractAttachments(bytes: Uint8Array, ids: string[], options: RunOptions = {}): Promise<{ files: Array<{ name: string; bytes: Uint8Array; checksumMatches: boolean | null }>; problems: string[] }> {
    return this.submit({ type: 'attachment-extract', bytes, ids }, options) as Promise<{ files: Array<{ name: string; bytes: Uint8Array; checksumMatches: boolean | null }>; problems: string[] }>;
  }

  inspectHidden(bytes: Uint8Array, options: RunOptions = {}): Promise<HiddenItem[]> {
    return this.submit({ type: 'hidden-inspect', bytes }, options) as Promise<HiddenItem[]>;
  }

  inspectPdfa(bytes: Uint8Array, profile: PdfaProfile, runOptions: RunOptions = {}): Promise<PdfaReport> {
    return this.submit({ type: 'pdfa-inspect', bytes, profile }, runOptions) as Promise<PdfaReport>;
  }

  inspectTransparency(bytes: Uint8Array, options: { pages: number[] | null; dpi: number; jobs?: boolean }, runOptions: RunOptions = {}): Promise<{ report: TransparencyReport; jobs: FlattenJob[] }> {
    return this.submit({ type: 'flatten-inspect', bytes, pages: options.pages, dpi: options.dpi, jobs: options.jobs === true }, runOptions) as Promise<{ report: TransparencyReport; jobs: FlattenJob[] }>;
  }

  inspectColour(bytes: Uint8Array, options: { profile: Uint8Array; intent: 'perceptual' | 'relative'; blackPointCompensation: boolean; preserveBlackAndWhite: boolean }, runOptions: RunOptions = {}): Promise<ColourConvertReport> {
    return this.submit({ type: 'colour-inspect', bytes, ...options }, runOptions) as Promise<ColourConvertReport>;
  }

  preflight(bytes: Uint8Array, options: PreflightOptions, runOptions: RunOptions = {}): Promise<PreflightReport> {
    return this.submit({ type: 'preflight', bytes, options }, runOptions) as Promise<PreflightReport>;
  }

  inspectAccessibility(bytes: Uint8Array, options: RunOptions = {}): Promise<AccessibilityReport> {
    return this.submit({ type: 'accessibility-inspect', bytes }, options) as Promise<AccessibilityReport>;
  }

  findWatermarks(bytes: Uint8Array, options: RunOptions = {}): Promise<WatermarkListing> {
    return this.submit({ type: 'watermark-find', bytes }, options) as Promise<WatermarkListing>;
  }

  listMarks(bytes: Uint8Array, pages: number[], key: string, options: RunOptions = {}): Promise<Array<{ page: number; listing: MarkListing }>> {
    return this.submit({ type: 'mark-list', bytes, pages, key }, options) as Promise<Array<{ page: number; listing: MarkListing }>>;
  }

  countMarkMatches(bytes: Uint8Array, key: string, page: number, ids: string[], options: RunOptions = {}): Promise<MarkMatches> {
    return this.submit({ type: 'mark-matches', bytes, key, page, ids }, options) as Promise<MarkMatches>;
  }

  listMeasurements(bytes: Uint8Array, options: RunOptions = {}): Promise<MeasurementInfo[]> {
    return this.submit({ type: 'measurement-list', bytes }, options) as Promise<MeasurementInfo[]>;
  }

  listAnnotations(bytes: Uint8Array, options: RunOptions = {}): Promise<AnnotationInfo[]> {
    return this.submit({ type: 'annotation-list', bytes }, options) as Promise<AnnotationInfo[]>;
  }

  salvage(bytes: Uint8Array, options: RunOptions = {}): Promise<Salvaged | null> {
    return this.submit({ type: 'salvage', bytes }, options) as Promise<Salvaged | null>;
  }

  readPortfolio(bytes: Uint8Array, options: RunOptions = {}): Promise<PortfolioInfo> {
    return this.submit({ type: 'portfolio', bytes }, options) as Promise<PortfolioInfo>;
  }

  listPageLabels(bytes: Uint8Array, options: RunOptions = {}): Promise<PageLabelRange[]> {
    return this.submit({ type: 'page-label-list', bytes }, options) as Promise<PageLabelRange[]>;
  }

  listDestinations(bytes: Uint8Array, options: RunOptions = {}): Promise<DestinationInfo[]> {
    return this.submit({ type: 'destination-list', bytes }, options) as Promise<DestinationInfo[]>;
  }

  listLinks(bytes: Uint8Array, page: number, options: RunOptions = {}): Promise<LinkInfo[]> {
    return this.submit({ type: 'link-list', bytes, page }, options) as Promise<LinkInfo[]>;
  }

  readBookmarks(bytes: Uint8Array, options: RunOptions = {}): Promise<BookmarkTree> {
    return this.submit({ type: 'bookmarks', bytes }, options) as Promise<BookmarkTree>;
  }

  apply(bytes: Uint8Array, operation: EditOperation, options: RunOptions & Pick<EditOptions, 'now'> = {}): Promise<EditResult> {
    return this.submit({ type: 'apply', bytes, operation, ...(options.now ? { now: options.now } : {}) }, options) as Promise<EditResult>;
  }

  merge(inputs: MergeInput[], options: RunOptions & Pick<EditOptions, 'now'> = {}): Promise<EditResult> {
    return this.submit({ type: 'merge', inputs, ...(options.now ? { now: options.now } : {}) }, options) as Promise<EditResult>;
  }

  split(bytes: Uint8Array, groups: number[][], options: RunOptions & Pick<EditOptions, 'now'> = {}): Promise<SplitPart[]> {
    return this.submit({ type: 'split', bytes, groups, ...(options.now ? { now: options.now } : {}) }, options) as Promise<SplitPart[]>;
  }

  dispose(): void {
    this.disposed = true;
    for (const job of [...this.queue]) this.settle(job, 'reject', makeError('cancelled'));
    this.queue.length = 0;
    if (this.current) this.settle(this.current, 'reject', makeError('cancelled'));
    this.current = null;
    this.stopWorker();
  }

  // -- internals --------------------------------------------------------------

  private submit(task: EditTask, options: RunOptions): Promise<unknown> {
    if (this.disposed || options.signal?.aborted) return Promise.reject(makeError('cancelled'));
    if (this.fallback) return this.runInline(task, options);
    return new Promise((resolve, reject) => {
      const job: Job = { id: this.nextId++, task, options, resolve, reject, abortListener: null, settled: false };
      if (options.signal) {
        job.abortListener = () => this.abort(job);
        options.signal.addEventListener('abort', job.abortListener, { once: true });
      }
      this.queue.push(job);
      this.pump();
    });
  }

  private runInline(task: EditTask, options: RunOptions): Promise<unknown> {
    const inline = this.fallback ?? createInlineRunner();
    switch (task.type) {
      case 'analyze':
        return inline.analyze(task.bytes, options);
      case 'text-find':
        return inline.findText(task.bytes, { find: task.find, matchCase: task.matchCase, wholeWord: task.wholeWord }, task.pages, options);
      case 'comments-export':
        return inline.exportComments(task.bytes, task.source, options);
      case 'form-export':
        return inline.exportFormData(task.bytes, task.format, options);
      case 'form-list':
        return inline.listFormFields(task.bytes, options);
      case 'attachments-list':
        return inline.listAttachments(task.bytes, options);
      case 'attachment-extract':
        return inline.extractAttachments(task.bytes, task.ids, options);
      case 'hidden-inspect':
        return inline.inspectHidden(task.bytes, options);
      case 'preflight':
        return inline.preflight(task.bytes, task.options, options);
      case 'flatten-inspect':
        return inline.inspectTransparency(task.bytes, { pages: task.pages, dpi: task.dpi, jobs: task.jobs }, options);
      case 'colour-inspect':
        return inline.inspectColour(task.bytes, task, options);
      case 'pdfa-inspect':
        return inline.inspectPdfa(task.bytes, task.profile, options);
      case 'accessibility-inspect':
        return inline.inspectAccessibility(task.bytes, options);
      case 'watermark-find':
        return inline.findWatermarks(task.bytes, options);
      case 'mark-list':
        return inline.listMarks(task.bytes, task.pages, task.key, options);
      case 'mark-matches':
        return inline.countMarkMatches(task.bytes, task.key, task.page, task.ids, options);
      case 'annotation-list':
        return inline.listAnnotations(task.bytes, options);
      case 'measurement-list':
        return inline.listMeasurements(task.bytes, options);
      case 'salvage':
        return inline.salvage(task.bytes, options);
      case 'portfolio':
        return inline.readPortfolio(task.bytes, options);
      case 'page-label-list':
        return inline.listPageLabels(task.bytes, options);
      case 'destination-list':
        return inline.listDestinations(task.bytes, options);
      case 'link-list':
        return inline.listLinks(task.bytes, task.page, options);
      case 'bookmarks':
        return inline.readBookmarks(task.bytes, options);
      case 'text-runs':
        return inline.listText(task.bytes, task.pages, task.key, options);
      case 'object-list':
        return inline.listObjects(task.bytes, task.pages, task.key, options);
      case 'apply':
        return inline.apply(task.bytes, task.operation, { ...options, ...(task.now ? { now: task.now } : {}) });
      case 'merge':
        return inline.merge(task.inputs, { ...options, ...(task.now ? { now: task.now } : {}) });
      case 'split':
        return inline.split(task.bytes, task.groups, { ...options, ...(task.now ? { now: task.now } : {}) });
    }
  }

  private pump(): void {
    if (this.current || this.disposed) return;
    const job = this.queue.shift();
    if (!job) return;
    if (job.settled) {
      this.pump();
      return;
    }
    let worker: WorkerLike;
    try {
      worker = this.ensureWorker();
    } catch (error) {
      this.failToStart(error, job);
      return;
    }
    this.current = job;
    const request: WorkerRequest = { id: job.id, task: job.task };
    try {
      worker.postMessage(request);
    } catch (error) {
      // The job could not even be sent (for example it holds something that cannot be copied).
      this.current = null;
      this.settle(job, 'reject', makeError('worker-crashed', error));
      this.stopWorker();
      this.pump();
    }
  }

  private ensureWorker(): WorkerLike {
    if (this.worker) return this.worker;
    const worker = this.createWorker();
    this.started++;
    worker.onmessage = (event) => this.onMessage(worker, event.data);
    worker.onerror = (event) => this.onWorkerFailure(worker, event.message ?? 'the worker reported an error');
    worker.onmessageerror = () => this.onWorkerFailure(worker, 'the worker sent a message that could not be read');
    this.worker = worker;
    return worker;
  }

  private onMessage(worker: WorkerLike, response: WorkerResponse): void {
    if (worker !== this.worker) return; // a worker that was already replaced
    const job = this.current;
    if (!job || response.id !== job.id) return;
    this.everRan = true;
    if (response.kind === 'progress') {
      try {
        job.options.onProgress?.(response.progress);
      } catch {
        /* a broken listener must not disturb the job */
      }
      return;
    }
    this.current = null;
    if (response.kind === 'result') {
      this.settle(job, 'resolve', response.value);
    } else {
      const code = isErrorCode(response.code) ? response.code : 'unknown';
      this.settle(job, 'reject', new PaperwrightError(code, response.userMessage || USER_MESSAGES[code], { cause: response.message }));
    }
    this.pump();
  }

  private onWorkerFailure(worker: WorkerLike, why: string): void {
    if (worker !== this.worker) return;
    const job = this.current;
    this.current = null;
    this.stopWorker();
    if (job && !job.settled) {
      if (!this.everRan && this.started === 1) {
        // Never answered anything: the worker most likely could not be loaded at all.
        this.failToStart(new Error(why), job);
        return;
      }
      this.settle(job, 'reject', makeError('worker-crashed', new Error(why)));
    }
    this.pump();
  }

  /** The worker cannot run on this machine: say so once, and run jobs on this thread from now on. */
  private failToStart(error: unknown, job: Job): void {
    this.startFailure = error instanceof Error ? error.message : String(error);
    this.fallback = createInlineRunner();
    this.stopWorker();
    this.current = null;
    // Re-run the job that was waiting, and everything queued, on this thread.
    const waiting = [job, ...this.queue.splice(0, this.queue.length)];
    for (const w of waiting) {
      if (w.settled) continue;
      this.runInline(w.task, w.options).then(
        (value) => this.settle(w, 'resolve', value),
        (reason: unknown) => this.settle(w, 'reject', reason),
      );
    }
  }

  private abort(job: Job): void {
    if (job.settled) return;
    this.settle(job, 'reject', makeError('cancelled'));
    const queued = this.queue.indexOf(job);
    if (queued !== -1) {
      this.queue.splice(queued, 1);
      return;
    }
    if (this.current === job) {
      // The engine cannot be interrupted from inside: stop the worker. The next job starts a fresh one.
      this.current = null;
      this.stopWorker();
      this.pump();
    }
  }

  private stopWorker(): void {
    const worker = this.worker;
    this.worker = null;
    if (!worker) return;
    worker.onmessage = null;
    worker.onerror = null;
    worker.onmessageerror = null;
    try {
      worker.terminate();
    } catch {
      /* already gone */
    }
  }

  private settle(job: Job, how: 'resolve' | 'reject', value: unknown): void {
    if (job.settled) return;
    job.settled = true;
    if (job.abortListener && job.options.signal) job.options.signal.removeEventListener('abort', job.abortListener);
    if (how === 'resolve') job.resolve(value);
    else job.reject(value);
  }
}

const CODES = new Set<string>(Object.keys(USER_MESSAGES));
function isErrorCode(code: string): code is PaperwrightErrorCode {
  return CODES.has(code);
}

/** The runner for the desktop application: the bundled worker next to the page. */
export function createBrowserEditRunner(baseUrl: string = document.baseURI): EditRunner {
  if (typeof Worker === 'undefined') return createInlineRunner();
  return new WorkerEditRunner(() => new Worker(new URL('edit.worker.js', baseUrl), { type: 'module' }) as unknown as WorkerLike);
}

let shared: EditRunner | null = null;
/** One runner for the whole application. */
export function getBrowserEditRunner(): EditRunner {
  shared ??= createBrowserEditRunner();
  return shared;
}
