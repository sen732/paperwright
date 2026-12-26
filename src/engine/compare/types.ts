/**
 * Document comparison: what is read from each document, and what the comparison reports.
 *
 * Structural findings (text, typeface, position, pictures, drawn shapes, page layout) come from the PDFs' own content and are the
 * reliable part. Visual findings come from drawing both pages and comparing pixels; they are reported separately and labelled as
 * such, because they say that something looks different, not what changed.
 */

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type TextSource = 'text' | 'ocr';

export interface Word {
  text: string;
  /** Where the word is on the page as shown (points from the top left). For recognized text this is only as accurate as the recognition. */
  rect: Box;
  font: string;
  size: number;
  bold: boolean;
  italic: boolean;
  source: TextSource;
  /** How far into its run the word starts, points (position estimates get less exact with distance from the start of a run). */
  runOffset: number;
  /** Position of the word in the page's reading order. */
  order: number;
}

export interface PictureInfo {
  kind: 'image' | 'inline-image' | 'form';
  rect: Box;
  pixels: { width: number; height: number } | null;
  /** Hash of the stored data (the same picture re-used gives the same value; a re-encoded copy does not). Null when it cannot be read. */
  hash: string | null;
}

export interface ShapeInfo {
  rect: Box;
}

export interface PageExtract {
  index: number;
  width: number;
  height: number;
  rotation: number;
  words: Word[];
  pictures: PictureInfo[];
  shapes: ShapeInfo[];
  /** 'text' (the page's own text), 'ocr' (an invisible recognized-text layer), 'none' (no text at all, a picture of a page or a blank page). */
  textKind: TextSource | 'none';
  notes: string[];
}

export interface DocumentExtract {
  pages: PageExtract[];
  title: string;
  /** Comments, form fields, bookmarks, attached files and properties. */
  extras?: DocumentExtras;
}

export interface DocumentExtras {
  comments: Array<{ page: number; type: string; text: string; author: string; colour: string; opacity: number; rect: Box }>;
  fields: Array<{ name: string; type: string; value: string; /** A password field: its value is never shown. */ hidden: boolean; options: string[]; required: boolean; readOnly: boolean; page: number | null; rect: Box | null }>;
  bookmarks: Array<{ title: string; /** Titles of the bookmarks it is under. */ path: string[]; page: number | null }>;
  files: Array<{ name: string; size: number | null; hash: string | null; description: string }>;
  properties: Record<string, string>;
  problems: string[];
}

// ----- Results -----

export type ChangeKind =
  | 'text-added'
  | 'text-removed'
  | 'text-modified'
  | 'text-moved'
  | 'font-changed'
  | 'size-changed'
  | 'style-changed'
  | 'position-changed'
  | 'picture-added'
  | 'picture-removed'
  | 'picture-replaced'
  | 'picture-moved'
  | 'shape-added'
  | 'shape-removed'
  | 'shape-moved'
  | 'page-size-changed';

export interface Change {
  id: number;
  kind: ChangeKind;
  /** Page numbers (1-based) in document A and B; null when the thing does not exist there. */
  pageA: number | null;
  pageB: number | null;
  /** Where it is, in A and B (points on the page as shown). */
  rectsA: Box[];
  rectsB: Box[];
  /** The text before and after, for text changes and the words a format change applies to. */
  before: string;
  after: string;
  /** A sentence that says what changed. */
  detail: string;
  /** For text read from a recognized-text layer: it may contain recognition mistakes. */
  fromOcr: boolean;
}

export type ExtraGroup = 'comment' | 'field' | 'bookmark' | 'file' | 'property';

/** A difference in what the documents carry besides the content of their pages. */
export interface ExtraChange {
  id: number;
  group: ExtraGroup;
  change: 'added' | 'removed' | 'changed';
  detail: string;
  /** Page numbers (1-based), null when it is not on a page there. */
  pageA: number | null;
  pageB: number | null;
  before: string;
  after: string;
}

export type PagePairKind = 'same' | 'moved' | 'added' | 'removed';

export interface PagePair {
  /** 0-based page index in each document, null when the page exists only on the other side. */
  a: number | null;
  b: number | null;
  kind: PagePairKind;
  /** 0..1, how alike the two pages' content is (text, or visual signature for pages without text). */
  similarity: number;
  /** Indexes into `changes`. */
  changes: number[];
  identical: boolean;
  note: string | null;
}

export interface CompareOptions {
  ignoreCase?: boolean;
  /** Treat punctuation as not part of the words (compares "Total:" with "Total"). */
  ignorePunctuation?: boolean;
  /** Report typeface, size, style and position changes of text that reads the same. */
  formatting?: boolean;
  /** Report pictures and shapes. */
  graphics?: boolean;
  /** Report comments, form fields, bookmarks, attached files and document properties. */
  extras?: boolean;
  /** 'auto' pairs pages by content (finds inserted, removed and reordered pages); 'number' pairs page 1 with page 1 and so on. */
  pairing?: 'auto' | 'number';
  /** Smallest movement of text that is reported, points. */
  positionTolerance?: number;
  /** Smallest change of size that is reported, points. */
  sizeTolerance?: number;
  /** A page whose content is at least this alike (0..1) is paired with its counterpart. */
  pairThreshold?: number;
  /** Visual signatures (small greyscale pictures of the pages, `SIGNATURE_SIZE` square), for pages that have no text to pair by. */
  signaturesA?: Map<number, Uint8Array>;
  signaturesB?: Map<number, Uint8Array>;
}

export const SIGNATURE_SIZE = 16;

export interface CompareSummary {
  pagesA: number;
  pagesB: number;
  pairedPages: number;
  identicalPages: number;
  pagesAdded: number;
  pagesRemoved: number;
  pagesMoved: number;
  counts: Record<ChangeKind, number>;
  wordsAdded: number;
  wordsRemoved: number;
  total: number;
}

export interface CompareResult {
  pairs: PagePair[];
  changes: Change[];
  /** Differences in comments, form fields, bookmarks, attached files and properties; not part of `summary`. */
  extras: ExtraChange[];
  summary: CompareSummary;
  /** Things the person should know about how far to trust the result. */
  warnings: string[];
  options: Required<Omit<CompareOptions, 'signaturesA' | 'signaturesB'>>;
}
