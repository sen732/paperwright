/** Shared types for the page-editing engine. Page indices are 0-based throughout. */

export interface EditWarning {
  /** Stable identifier, for tests and for the interface to key on. */
  code: string;
  /** Plain-language explanation of what was not preserved. */
  message: string;
}

export interface PageSizeInput {
  width: number;
  height: number;
}

export type EditOperation =
  | { kind: 'rotate'; pages: number[]; /** Clockwise degrees; a multiple of 90. */ degrees: number }
  | { kind: 'delete'; pages: number[] }
  /** `order[i]` is the old index of the page that should end up at position i. */
  | { kind: 'reorder'; order: number[] }
  /** Moves the pages (keeping their relative order) so they sit before the page currently at `before` (0..pageCount). */
  | { kind: 'move'; pages: number[]; before: number }
  /** Inserts a copy of each page directly after the original. */
  | { kind: 'duplicate'; pages: number[] }
  | { kind: 'insert-blank'; at: number; count: number; size?: PageSizeInput }
  | { kind: 'insert-pages'; at: number; source: Uint8Array; sourcePages?: number[] }
  /** Keeps only these pages (in their current order). */
  | { kind: 'extract'; pages: number[] };

export interface EditResult {
  bytes: Uint8Array;
  pageCount: number;
  /** For each page of the result, its index in the input document, or -1 if the page is new. */
  pageMap: number[];
  /**
   * Pages (of the result) that keep their position in `pageMap` but LOOK different, so a viewer must redraw them
   * (rotation). Pages that are new (-1) are not listed: they are always drawn.
   */
  changedPages: number[];
  description: string;
  warnings: EditWarning[];
}

/** Where a long operation is, for a progress indicator. */
export interface EditProgress {
  /** Short plain-language description of the current step. */
  label: string;
  /** 0..1, monotonically increasing within one operation (or one step of a longer job). */
  fraction: number;
}

export interface EditOptions {
  /** Used for the modification date; injectable for deterministic tests. */
  now?: Date;
  /** Called as an operation moves through its steps. Never required; failures in it are ignored. */
  onProgress?: (progress: EditProgress) => void;
}
