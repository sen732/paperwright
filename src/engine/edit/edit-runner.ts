/**
 * Where editing work runs. The engine functions are pure `bytes -> bytes`, so they can run on the interface thread (tests,
 * small tools) or in a worker (the desktop app, so a large document never freezes the interface). `EditRunner` is the
 * seam; `runEditTask` is the single place that maps a task description to the engine call, used by both.
 */

import { makeError } from '../../shared/errors';
import { analyzeDocument, type DocumentAnalysis } from './analyze';
import { readBookmarks, type BookmarkTree } from './bookmarks';
import { loadForEdit } from './analyze';
import { applyOperation, mergeDocuments, splitDocument, type MergeInput, type SplitPart } from './operations';
import type { EditOperation, EditOptions, EditProgress, EditResult } from './types';

/** A job the engine can run. Everything in it can be copied between threads (structured clone). */
export type EditTask =
  | { type: 'analyze'; bytes: Uint8Array }
  | { type: 'bookmarks'; bytes: Uint8Array }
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
  /** The bookmark tree, for display and editing. */
  readBookmarks(bytes: Uint8Array, options?: RunOptions): Promise<BookmarkTree>;
  apply(bytes: Uint8Array, operation: EditOperation, options?: RunOptions & Pick<EditOptions, 'now'>): Promise<EditResult>;
  merge(inputs: MergeInput[], options?: RunOptions & Pick<EditOptions, 'now'>): Promise<EditResult>;
  split(bytes: Uint8Array, groups: number[][], options?: RunOptions & Pick<EditOptions, 'now'>): Promise<SplitPart[]>;
  /** Stops running and queued jobs and releases resources. */
  dispose(): void;
}

/** Runs one task in the current thread. */
export async function runEditTask(task: EditTask, onProgress?: (p: EditProgress) => void): Promise<unknown> {
  const options: EditOptions = { ...(onProgress ? { onProgress } : {}), ...('now' in task && task.now ? { now: task.now } : {}) };
  switch (task.type) {
    case 'analyze':
      return (await analyzeDocument(task.bytes)).analysis;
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
