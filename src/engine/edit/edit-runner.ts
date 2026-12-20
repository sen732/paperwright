/**
 * Where editing work runs. The engine functions are pure `bytes -> bytes`, so they can run on the interface thread (tests,
 * small tools) or in a worker (the desktop app, so a large document never freezes the interface). `EditRunner` is the
 * seam; `runEditTask` is the single place that maps a task description to the engine call, used by both.
 */

import { makeError } from '../../shared/errors';
import { analyzeDocument, type DocumentAnalysis } from './analyze';
import { readBookmarks, type BookmarkTree } from './bookmarks';
import { readLinks, type LinkInfo } from './links';
import { readDestinations, type DestinationInfo } from './destinations';
import { readPageLabelRanges } from './page-labels';
import { readPortfolio, type PortfolioInfo } from './portfolio';
import { salvageDocument, type Salvaged } from './salvage';
import { loadForEdit } from './analyze';
import { listPageText, type TextRunListing } from './text-edit';
import { listPageObjects, type ObjectListing } from './object-edit';
import { listAnnotations, type AnnotationInfo } from './annotations';
import { listMeasurements, type MeasurementInfo } from './measure';
import { listFormFields, type FormFieldInfo } from './forms';
import { exportCommentsXfdf, type XfdfExport } from './annotations-xfdf';
import { exportFormData, type FormDataFormat } from './forms-data';
import type { DisplayRect } from './redact';
import { inspectHidden, type HiddenItem } from './sanitize';
import { extractAttachment, listAttachments, type AttachmentInfo } from './attachments';
import { preflightDocument, type PreflightOptions, type PreflightReport } from './preflight';
import { decodeJpxPictures, convertColours, type ColourConvertReport } from './colour-convert';
import { inspectPdfa, type PdfaProfile, type PdfaReport } from './pdfa';
import { inspectAccessibility, type AccessibilityReport } from './accessibility';
import { findWatermarks, type WatermarkListing } from './watermark';
import { countMarkMatches, listPageMarks, type MarkListing, type MarkMatches } from './watermark-pick';
import { findTextBoxes } from './text-find';
import { flattenJobs, inspectTransparency, type FlattenJob, type TransparencyReport } from './transparency';
import { applyOperation, mergeDocuments, splitDocument, type MergeInput, type SplitPart } from './operations';
import type { PageLabelRange, EditOperation, EditOptions, EditProgress, EditResult } from './types';

/** A job the engine can run. Everything in it can be copied between threads (structured clone). */
export type EditTask =
  | { type: 'analyze'; bytes: Uint8Array }
  | { type: 'bookmarks'; bytes: Uint8Array }
  | { type: 'link-list'; bytes: Uint8Array; page: number }
  | { type: 'destination-list'; bytes: Uint8Array }
  | { type: 'page-label-list'; bytes: Uint8Array }
  | { type: 'portfolio'; bytes: Uint8Array }
  | { type: 'salvage'; bytes: Uint8Array }
  | { type: 'text-runs'; bytes: Uint8Array; pages: number[]; key: string }
  | { type: 'object-list'; bytes: Uint8Array; pages: number[]; key: string }
  | { type: 'annotation-list'; bytes: Uint8Array }
  | { type: 'measurement-list'; bytes: Uint8Array }
  | { type: 'text-find'; bytes: Uint8Array; find: string; matchCase: boolean; wholeWord: boolean; pages?: number[] }
  | { type: 'hidden-inspect'; bytes: Uint8Array }
  | { type: 'attachments-list'; bytes: Uint8Array }
  | { type: 'attachment-extract'; bytes: Uint8Array; ids: string[] }
  | { type: 'accessibility-inspect'; bytes: Uint8Array }
  | { type: 'preflight'; bytes: Uint8Array; options: PreflightOptions }
  | { type: 'pdfa-inspect'; bytes: Uint8Array; profile: PdfaProfile }
  | { type: 'flatten-inspect'; bytes: Uint8Array; pages: number[] | null; dpi: number; jobs: boolean }
  | { type: 'colour-inspect'; bytes: Uint8Array; profile: Uint8Array; intent: 'perceptual' | 'relative'; blackPointCompensation: boolean; preserveBlackAndWhite: boolean }
  | { type: 'watermark-find'; bytes: Uint8Array }
  | { type: 'mark-list'; bytes: Uint8Array; pages: number[]; key: string }
  | { type: 'mark-matches'; bytes: Uint8Array; key: string; page: number; ids: string[] }
  | { type: 'form-list'; bytes: Uint8Array }
  | { type: 'form-export'; bytes: Uint8Array; format: FormDataFormat }
  | { type: 'comments-export'; bytes: Uint8Array; source?: string }
  | { type: 'apply'; bytes: Uint8Array; operation: EditOperation; now?: Date }
  | { type: 'merge'; inputs: MergeInput[]; now?: Date }
  | { type: 'split'; bytes: Uint8Array; groups: number[][]; now?: Date };

export type EditTaskResult<T extends EditTask> = T extends { type: 'analyze' }
  ? DocumentAnalysis
  : T extends { type: 'bookmarks' }
    ? BookmarkTree
  : T extends { type: 'apply' }
    ? EditResult
    : T extends { type: 'merge' }
      ? EditResult
      : SplitPart[];

export interface RunOptions {
  /** Aborting stops the job. The document the job was working on is unchanged (jobs never modify their input). */
  signal?: AbortSignal;
  onProgress?: (progress: EditProgress) => void;
}

export interface EditRunner {
  analyze(bytes: Uint8Array, options?: RunOptions): Promise<DocumentAnalysis>;
  /** The text of some pages (0-based), for the text editor. `key` names the document state so the parsed file can be reused. */
  listText(bytes: Uint8Array, pages: number[], key: string, options?: RunOptions): Promise<Array<{ page: number; listing: TextRunListing }>>;
  listObjects(bytes: Uint8Array, pages: number[], key: string, options?: RunOptions): Promise<Array<{ page: number; listing: ObjectListing }>>;
  /** Every comment and mark in the document, for the comments list. */
  listAnnotations(bytes: Uint8Array, options?: RunOptions): Promise<AnnotationInfo[]>;
  /** The measurements on the pages (distance, perimeter, area), each recomputed from its own points and scale. */
  listMeasurements(bytes: Uint8Array, options?: RunOptions): Promise<MeasurementInfo[]>;
  /** Where a text is on the pages (boxes in points on the displayed page), for marking search results. */
  findText(bytes: Uint8Array, find: { find: string; matchCase: boolean; wholeWord: boolean }, pages?: number[], options?: RunOptions): Promise<Array<{ page: number; rects: DisplayRect[] }>>;
  /** The form fields of the document with their values and where they are on the pages. */
  listFormFields(bytes: Uint8Array, options?: RunOptions): Promise<FormFieldInfo[]>;
  /** The form's values as a data file (JSON, XFDF or FDF). */
  exportFormData(bytes: Uint8Array, format: FormDataFormat, options?: RunOptions): Promise<string>;
  /** The comments as an XFDF file, and which comments could not be written. */
  exportComments(bytes: Uint8Array, source?: string, options?: RunOptions): Promise<XfdfExport>;
  /** What hidden data the document carries. */
  inspectHidden(bytes: Uint8Array, options?: RunOptions): Promise<HiddenItem[]>;
  /** The attached files (document attachments and file-attachment notes) with their details. */
  listAttachments(bytes: Uint8Array, options?: RunOptions): Promise<AttachmentInfo[]>;
  /** The decoded bytes of the chosen attachments; one that cannot be read is reported in `problems`, not silently skipped. */
  extractAttachments(bytes: Uint8Array, ids: string[], options?: RunOptions): Promise<{ files: Array<{ name: string; bytes: Uint8Array; checksumMatches: boolean | null }>; problems: string[] }>;
  /** Print-production inspection: fonts, page boxes and bleed, colour, output intents, transparency, resolution, PDF/X-related requirements. */
  preflight(bytes: Uint8Array, options: PreflightOptions, runOptions?: RunOptions): Promise<PreflightReport>;
  inspectPdfa(bytes: Uint8Array, profile: PdfaProfile, runOptions?: RunOptions): Promise<PdfaReport>;
  /** What converting to CMYK would do and what it could not convert; changes nothing. */
  /** What transparency the pages use and what flattening would do; with `jobs`, also the one-page documents to render for each region. */
  inspectTransparency(bytes: Uint8Array, options: { pages: number[] | null; dpi: number; jobs?: boolean }, runOptions?: RunOptions): Promise<{ report: TransparencyReport; jobs: FlattenJob[] }>;
  inspectColour(bytes: Uint8Array, options: { profile: Uint8Array; intent: 'perceptual' | 'relative'; blackPointCompensation: boolean; preserveBlackAndWhite: boolean }, runOptions?: RunOptions): Promise<ColourConvertReport>;
  /** Automated accessibility findings: tags, language, title, pictures, headings, tables, links, fields, reading order. */
  inspectAccessibility(bytes: Uint8Array, options?: RunOptions): Promise<AccessibilityReport>;
  /** The watermarks the document seems to carry, with how sure each is and where it is drawn. */
  findWatermarks(bytes: Uint8Array, options?: RunOptions): Promise<WatermarkListing>;
  /** Everything on some pages (0-based) that can be clicked to remove it as a watermark, with its exact outline. */
  listMarks(bytes: Uint8Array, pages: number[], key: string, options?: RunOptions): Promise<Array<{ page: number; listing: MarkListing }>>;
  /** How many things match the chosen ones on their page and in the document, and how many places draw the form involved. */
  countMarkMatches(bytes: Uint8Array, key: string, page: number, ids: string[], options?: RunOptions): Promise<MarkMatches>;
  /** The bookmark tree, for display and editing. */
  readBookmarks(bytes: Uint8Array, options?: RunOptions): Promise<BookmarkTree>;
  /** The links on one page (0-based). */
  listLinks(bytes: Uint8Array, page: number, options?: RunOptions): Promise<LinkInfo[]>;
  /** The named destinations of the document. */
  listDestinations(bytes: Uint8Array, options?: RunOptions): Promise<DestinationInfo[]>;
  /** Rebuilds a damaged file from the objects found in it; null when nothing usable can be recovered. The input is not changed. */
  salvage(bytes: Uint8Array, options?: RunOptions): Promise<Salvaged | null>;
  /** Whether the file is a PDF portfolio, and how it presents its files. */
  readPortfolio(bytes: Uint8Array, options?: RunOptions): Promise<PortfolioInfo>;
  /** The page label ranges the file defines (empty when it has none). */
  listPageLabels(bytes: Uint8Array, options?: RunOptions): Promise<PageLabelRange[]>;
  apply(bytes: Uint8Array, operation: EditOperation, options?: RunOptions & Pick<EditOptions, 'now'>): Promise<EditResult>;
  merge(inputs: MergeInput[], options?: RunOptions & Pick<EditOptions, 'now'>): Promise<EditResult>;
  split(bytes: Uint8Array, groups: number[][], options?: RunOptions & Pick<EditOptions, 'now'>): Promise<SplitPart[]>;
  /** Stops running and queued jobs and releases resources. */
  dispose(): void;
}

let textCache: { key: string; doc: Awaited<ReturnType<typeof loadForEdit>>['doc'] } | null = null;

/** Reading the whole file is the expensive part: keep the last one for the same document state. */
async function cachedDoc(bytes: Uint8Array, key: string): Promise<NonNullable<typeof textCache>['doc']> {
  if (!textCache || textCache.key !== key) {
    const loaded = await loadForEdit(bytes);
    textCache = { key, doc: loaded.doc };
  }
  return textCache.doc;
}

/** Runs one task in the current thread. */
export async function runEditTask(task: EditTask, onProgress?: (p: EditProgress) => void): Promise<unknown> {
  const options: EditOptions = { ...(onProgress ? { onProgress } : {}), ...('now' in task && task.now ? { now: task.now } : {}) };
  switch (task.type) {
    case 'analyze':
      return (await analyzeDocument(task.bytes)).analysis;
    case 'text-runs': {
      const doc = await cachedDoc(task.bytes, task.key);
      return task.pages.map((page) => ({ page, listing: listPageText(doc, page, doc.getPages()[page]?.getRotation().angle ?? 0) }));
    }
    case 'object-list': {
      const doc = await cachedDoc(task.bytes, task.key);
      return task.pages.map((page) => ({ page, listing: listPageObjects(doc, page, doc.getPages()[page]?.getRotation().angle ?? 0) }));
    }
    case 'measurement-list': {
      const loaded = await loadForEdit(task.bytes);
      return listMeasurements(loaded.doc, loaded.doc.getPages().map((p) => p.getRotation().angle));
    }
    case 'annotation-list': {
      const loaded = await loadForEdit(task.bytes);
      return listAnnotations(loaded.doc, loaded.doc.getPages().map((p) => p.getRotation().angle));
    }
    case 'text-find': {
      const loaded = await loadForEdit(task.bytes);
      const total = loaded.doc.getPageCount();
      const list = task.pages ?? Array.from({ length: total }, (_, i) => i);
      const out: Array<{ page: number; rects: DisplayRect[] }> = [];
      let count = 0;
      for (const page of list) {
        const rects = findTextBoxes(loaded.doc, page, loaded.doc.getPages()[page]?.getRotation().angle ?? 0, { find: task.find, matchCase: task.matchCase, wholeWord: task.wholeWord });
        count += rects.length;
        if (count > 20000) throw makeError('edit-failed');
        if (rects.length > 0) out.push({ page, rects });
      }
      return out;
    }
    case 'comments-export': {
      const loaded = await loadForEdit(task.bytes);
      return exportCommentsXfdf(loaded.doc, task.source);
    }
    case 'form-export': {
      const loaded = await loadForEdit(task.bytes);
      return exportFormData(listFormFields(loaded.doc), task.format);
    }
    case 'form-list': {
      const loaded = await loadForEdit(task.bytes);
      return listFormFields(loaded.doc);
    }
    case 'attachments-list': {
      const loaded = await loadForEdit(task.bytes);
      return listAttachments(loaded.doc);
    }
    case 'attachment-extract': {
      const loaded = await loadForEdit(task.bytes);
      const files: Array<{ name: string; bytes: Uint8Array; checksumMatches: boolean | null }> = [];
      const problems: string[] = [];
      for (const id of task.ids) {
        try {
          const r = extractAttachment(loaded.doc, id);
          files.push({ name: r.name, bytes: r.bytes, checksumMatches: r.info.checksumMatches });
        } catch (e) {
          problems.push(e instanceof Error ? e.message : String(e));
        }
      }
      return { files, problems };
    }
    case 'hidden-inspect': {
      const loaded = await loadForEdit(task.bytes);
      return inspectHidden(loaded.doc);
    }
    case 'preflight': {
      const loaded = await loadForEdit(task.bytes);
      return preflightDocument(loaded.doc, task.bytes, task.options);
    }
    case 'flatten-inspect': {
      const loaded = await loadForEdit(task.bytes);
      const report = inspectTransparency(loaded.doc, { pages: task.pages, dpi: task.dpi });
      return { report, jobs: task.jobs ? await flattenJobs(loaded.doc, report) : [] };
    }
    case 'colour-inspect': {
      const loaded = await loadForEdit(task.bytes);
      return convertColours(loaded.doc, { profile: task.profile, intent: task.intent, blackPointCompensation: task.blackPointCompensation, preserveBlackAndWhite: task.preserveBlackAndWhite, dryRun: true, jpx: await decodeJpxPictures(loaded.doc) });
    }
    case 'pdfa-inspect': {
      const loaded = await loadForEdit(task.bytes);
      return inspectPdfa(loaded.doc, task.bytes, task.profile);
    }
    case 'accessibility-inspect': {
      const loaded = await loadForEdit(task.bytes);
      return inspectAccessibility(loaded.doc);
    }
    case 'watermark-find': {
      const loaded = await loadForEdit(task.bytes);
      return findWatermarks(loaded.doc);
    }
    case 'mark-list': {
      const doc = await cachedDoc(task.bytes, task.key);
      return task.pages.map((page) => ({ page, listing: listPageMarks(doc, page) }));
    }
    case 'mark-matches': {
      const doc = await cachedDoc(task.bytes, task.key);
      return countMarkMatches(doc, task.page, task.ids);
    }
    case 'salvage':
      return salvageDocument(task.bytes);
    case 'portfolio': {
      const loaded = await loadForEdit(task.bytes);
      return readPortfolio(loaded.doc);
    }
    case 'page-label-list': {
      const loaded = await loadForEdit(task.bytes);
      return readPageLabelRanges(loaded.doc);
    }
    case 'destination-list': {
      const loaded = await loadForEdit(task.bytes);
      return readDestinations(loaded.doc);
    }
    case 'link-list': {
      const loaded = await loadForEdit(task.bytes);
      return readLinks(loaded.doc, task.page);
    }
    case 'bookmarks': {
      const loaded = await loadForEdit(task.bytes);
      return readBookmarks(loaded.doc);
    }
    case 'apply':
      return applyOperation(task.bytes, task.operation, options);
    case 'merge':
      return mergeDocuments(task.inputs, options);
    case 'split':
      return splitDocument(task.bytes, task.groups, options);
  }
}

/** The runner that does the work right here, on the calling thread. */
export function createInlineRunner(): EditRunner {
  const checkAborted = (signal: AbortSignal | undefined): void => {
    if (signal?.aborted) throw makeError('cancelled');
  };
  return {
    analyze: async (bytes, options) => {
      checkAborted(options?.signal);
      return (await runEditTask({ type: 'analyze', bytes })) as DocumentAnalysis;
    },
    listText: async (bytes, pages, key, options) => {
      checkAborted(options?.signal);
      return (await runEditTask({ type: 'text-runs', bytes, pages, key })) as Array<{ page: number; listing: TextRunListing }>;
    },
    listObjects: async (bytes, pages, key, options) => {
      checkAborted(options?.signal);
      return (await runEditTask({ type: 'object-list', bytes, pages, key })) as Array<{ page: number; listing: ObjectListing }>;
    },
    findText: async (bytes, find, pages, options) => {
      checkAborted(options?.signal);
      return (await runEditTask({ type: 'text-find', bytes, ...find, ...(pages ? { pages } : {}) })) as Array<{ page: number; rects: DisplayRect[] }>;
    },
    exportComments: async (bytes, source, options) => {
      checkAborted(options?.signal);
      return (await runEditTask({ type: 'comments-export', bytes, ...(source ? { source } : {}) })) as XfdfExport;
    },
    exportFormData: async (bytes, format, options) => {
      checkAborted(options?.signal);
      return (await runEditTask({ type: 'form-export', bytes, format })) as string;
    },
    listFormFields: async (bytes, options) => {
      checkAborted(options?.signal);
      return (await runEditTask({ type: 'form-list', bytes })) as FormFieldInfo[];
    },
    listAttachments: async (bytes, options) => {
      checkAborted(options?.signal);
      return (await runEditTask({ type: 'attachments-list', bytes })) as AttachmentInfo[];
    },
    extractAttachments: async (bytes, ids, options) => {
      checkAborted(options?.signal);
      return (await runEditTask({ type: 'attachment-extract', bytes, ids })) as { files: Array<{ name: string; bytes: Uint8Array; checksumMatches: boolean | null }>; problems: string[] };
    },
    inspectHidden: async (bytes, options) => {
      checkAborted(options?.signal);
      return (await runEditTask({ type: 'hidden-inspect', bytes })) as HiddenItem[];
    },
    preflight: async (bytes, options, runOptions) => {
      checkAborted(runOptions?.signal);
      return (await runEditTask({ type: 'preflight', bytes, options })) as PreflightReport;
    },
    inspectPdfa: async (bytes, profile, runOptions) => {
      checkAborted(runOptions?.signal);
      return (await runEditTask({ type: 'pdfa-inspect', bytes, profile })) as PdfaReport;
    },
    inspectTransparency: async (bytes, options, runOptions) => {
      checkAborted(runOptions?.signal);
      return (await runEditTask({ type: 'flatten-inspect', bytes, pages: options.pages, dpi: options.dpi, jobs: options.jobs === true })) as { report: TransparencyReport; jobs: FlattenJob[] };
    },
    inspectColour: async (bytes, options, runOptions) => {
      checkAborted(runOptions?.signal);
      return (await runEditTask({ type: 'colour-inspect', bytes, ...options })) as ColourConvertReport;
    },
    inspectAccessibility: async (bytes, options) => {
      checkAborted(options?.signal);
      return (await runEditTask({ type: 'accessibility-inspect', bytes })) as AccessibilityReport;
    },
    findWatermarks: async (bytes, options) => {
      checkAborted(options?.signal);
      return (await runEditTask({ type: 'watermark-find', bytes })) as WatermarkListing;
    },
    listMarks: async (bytes, pages, key, options) => {
      checkAborted(options?.signal);
      return (await runEditTask({ type: 'mark-list', bytes, pages, key })) as Array<{ page: number; listing: MarkListing }>;
    },
    countMarkMatches: async (bytes, key, page, ids, options) => {
      checkAborted(options?.signal);
      return (await runEditTask({ type: 'mark-matches', bytes, key, page, ids })) as MarkMatches;
    },
    listMeasurements: async (bytes, options) => {
      checkAborted(options?.signal);
      return (await runEditTask({ type: 'measurement-list', bytes })) as MeasurementInfo[];
    },
    listAnnotations: async (bytes, options) => {
      checkAborted(options?.signal);
      return (await runEditTask({ type: 'annotation-list', bytes })) as AnnotationInfo[];
    },
    salvage: async (bytes, options) => {
      checkAborted(options?.signal);
      return (await runEditTask({ type: 'salvage', bytes })) as Salvaged | null;
    },
    readPortfolio: async (bytes, options) => {
      checkAborted(options?.signal);
      return (await runEditTask({ type: 'portfolio', bytes })) as PortfolioInfo;
    },
    listPageLabels: async (bytes, options) => {
      checkAborted(options?.signal);
      return (await runEditTask({ type: 'page-label-list', bytes })) as PageLabelRange[];
    },
    listDestinations: async (bytes, options) => {
      checkAborted(options?.signal);
      return (await runEditTask({ type: 'destination-list', bytes })) as DestinationInfo[];
    },
    listLinks: async (bytes, page, options) => {
      checkAborted(options?.signal);
      return (await runEditTask({ type: 'link-list', bytes, page })) as LinkInfo[];
    },
    readBookmarks: async (bytes, options) => {
      checkAborted(options?.signal);
      return (await runEditTask({ type: 'bookmarks', bytes })) as BookmarkTree;
    },
    apply: async (bytes, operation, options) => {
      checkAborted(options?.signal);
      return (await runEditTask({ type: 'apply', bytes, operation, ...(options?.now ? { now: options.now } : {}) }, options?.onProgress)) as EditResult;
    },
    merge: async (inputs, options) => {
      checkAborted(options?.signal);
      return (await runEditTask({ type: 'merge', inputs, ...(options?.now ? { now: options.now } : {}) }, options?.onProgress)) as EditResult;
    },
    split: async (bytes, groups, options) => {
      checkAborted(options?.signal);
      return (await runEditTask({ type: 'split', bytes, groups, ...(options?.now ? { now: options.now } : {}) }, options?.onProgress)) as SplitPart[];
    },
    dispose: () => undefined,
  };
}

let configured: EditRunner | null = null;
/** The application chooses where editing runs (a worker); everything else, tests included, runs inline unless told otherwise. */
export function setDefaultEditRunner(runner: EditRunner | null): void {
  configured = runner;
}
export function defaultEditRunner(): EditRunner {
  configured ??= createInlineRunner();
  return configured;
}
