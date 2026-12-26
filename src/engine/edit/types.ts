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

/** Margins to remove, in points, as the page is displayed. */
export type StampAnchor = 'top-left' | 'top-center' | 'top-right' | 'center' | 'bottom-left' | 'bottom-center' | 'bottom-right';

/**
 * Text added to pages: header, footer, page number, Bates number or watermark. The text may contain {page}, {pages},
 * {roman}, {date} and {bates}. Distances are in points, measured in the page as displayed.
 */
/** The font files of one typeface family. Bold and slanted text needs the matching file; the regular one is used for text that has no style of its own. */
export interface FontFiles {
  regular?: Uint8Array;
  bold?: Uint8Array;
  italic?: Uint8Array;
  boldItalic?: Uint8Array;
}

export interface StampSpec {
  text: string;
  font: 'Helvetica' | 'Times' | 'Courier';
  /** A typeface from font files instead of `font`. */
  fontFiles?: FontFiles;
  /** Font files to look in, in order, when `font` lacks a letter of the text. */
  fontFallbacks?: Uint8Array[];
  bold: boolean;
  italic: boolean;
  size: number;
  color: { r: number; g: number; b: number };
  opacity: number;
  anchor: StampAnchor;
  marginX: number;
  marginY: number;
  /** Degrees counter-clockwise, about the middle of the text. */
  rotation: number;
  /** `under` draws behind the page's own content (not hidden by a white background only if that is transparent). */
  layer: 'over' | 'under';
  pageNumberStart: number;
  /** The date written for {date}, supplied by the caller so the edit stays a pure function of its input. */
  date: string;
  batesPrefix: string;
  batesSuffix: string;
  batesStart: number;
  batesDigits: number;
  /** Pages (0-based, ascending) that are numbered one after another from `batesStart`; without it the number follows the page's place in the document. */
  batesPages?: number[];
  /** New text typed by the reader (not a header, footer or watermark): its font is named so that the page reader lists it as ordinary, editable text. */
  editable?: boolean;
}

/** A picture file (PNG or JPEG). */
export interface PictureInput {
  format: 'png' | 'jpeg';
  bytes: Uint8Array;
}

/** A picture to put on a page. Position and size are in points on the page as displayed, from its top-left corner. */
export interface AddImageSpec {
  image: PictureInput;
  x: number;
  y: number;
  width: number;
  height: number;
  /** Clockwise degrees as displayed, around the centre of the picture. Default 0. */
  rotation?: number;
  /** Above 0 and up to 1. Default 1. */
  opacity?: number;
  /** Over the page's content (default) or under it. */
  layer?: 'over' | 'under';
}

/** A background for pages: a flat colour, a picture, or a picture over a colour. It is drawn under the page's content. */
export interface BackgroundSpec {
  color?: { r: number; g: number; b: number };
  image?: PictureInput;
  /** cover: fills the page and crops the overflow; contain: shows the whole picture; stretch: distorts it to fit. Default cover. */
  fit?: 'cover' | 'contain' | 'stretch';
  opacity?: number;
}

/** One range of page labels: from page `from` (0-based) until the next range. */
export interface PageLabelRange {
  from: number;
  /** D decimal, R / r roman, A / a letters, null for a label made of the prefix alone. */
  style: 'D' | 'R' | 'r' | 'A' | 'a' | null;
  prefix: string;
  /** The number the first page of the range shows (1 or more). */
  start: number;
}

/** One link on a page. `id` names a link that is already in the file; leave it out for a new one. */
/** One named destination. `left`/`top` are page units from the left / bottom edge as stored; both absent = whole page (Fit). */
export interface DestinationInput {
  name: string;
  /** 0-based page. */
  page: number;
  left?: number;
  top?: number;
}

export interface LinkInput {
  id?: string;
  /** Where the link is, in the page's own coordinates. */
  rect: { x0: number; y0: number; x1: number; y1: number };
  /** What it opens. Leave it out on an existing link to keep what it already does. */
  target?: { type: 'uri'; uri: string } | { type: 'page'; /** 0-based */ page: number };
  /** Draw a thin border around the link. Leave it out on an existing link to keep what it has. */
  border?: boolean;
}

/** One bookmark in an edited tree. `id` names a bookmark that is already in the file; leave it out for a new one. */
export interface BookmarkInput {
  id?: string;
  title: string;
  /** 0-based page the bookmark opens. Leave it out on an existing bookmark to keep what it already does. */
  page?: number;
  open: boolean;
  children: BookmarkInput[];
}

export interface CropMargins {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export type AnnotationKind = 'highlight' | 'underline' | 'strikeout' | 'squiggly' | 'note' | 'freetext' | 'square' | 'circle' | 'line' | 'arrow' | 'ink' | 'stamp' | 'callout';

/** What a stamp shows: wording (a standard stamp or the reader's own lines) or a picture. */
export interface StampArt {
  /** A standard stamp name (Approved, Draft, Confidential...) or a name of the reader's own for a custom stamp. */
  name: string;
  /** The text lines of a custom stamp; the first is the large one. Absent for a standard stamp, which uses its own wording. */
  lines?: string[];
  /** A picture drawn instead of text (PNG or JPEG). */
  image?: { format: 'png' | 'jpeg'; bytes: Uint8Array };
}

/** A comment or mark to put on a page. Coordinates are points on the page as displayed, from its top-left corner. */
export interface AnnotationSpec {
  kind: AnnotationKind;
  color: { r: number; g: number; b: number };
  /** 0 < opacity <= 1. */
  opacity: number;
  contents: string;
  author: string;
  /** A name for the annotation (stored as /NM); a fresh one is made when absent. Imported comments keep theirs. */
  id?: string;
  /** Text markup: one box per line of text. Note: its first box's top-left is where the icon goes. Text box, square, circle: the first box. */
  rects?: Array<{ x: number; y: number; width: number; height: number }>;
  /** Line and arrow: the two end points (an arrow points at the second). Callout: the one point the callout points at (the text box is `rects[0]`). */
  points?: Array<{ x: number; y: number }>;
  /** Freehand drawing: one list of points per stroke. */
  strokes?: Array<Array<{ x: number; y: number }>>;
  /** Stroke width in points (lines, shapes, freehand, underline); default 1.5. */
  width?: number;
  /** Square and circle: the colour inside; none when absent. */
  fill?: { r: number; g: number; b: number };
  /** Text box: size of the text in points; default 12. */
  fontSize?: number;
  /** Stamp: what it shows. The box is `rects[0]`. */
  stamp?: StampArt;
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
  /**
   * Puts pages of `source` in the place of `pages`, in order. More source pages than replaced ones: the rest follows the last
   * replaced page. Fewer: the replaced pages left over are deleted. `keepAnnotations` keeps the comments, links and form fields
   * of the old pages where they were.
   */
  | { kind: 'replace-pages'; pages: number[]; source: Uint8Array; sourcePages?: number[]; keepAnnotations: boolean }
  /** Keeps only these pages (in their current order). */
  | { kind: 'extract'; pages: number[] }
  /** Sets the visible area of pages by removing margins (as displayed). `margins: null` restores the full page. Content is kept. */
  | { kind: 'crop'; pages: number[]; margins: CropMargins | null }
  /** Gives pages a new displayed size in points, either scaling the content to fit or leaving it as it is. */
  | { kind: 'bookmarks'; tree: BookmarkInput[] }
  /** Replaces the web and page links of one page (0-based) with this list. Links that do something else are left alone. */
  /** Puts a picture on a page. */
  | { kind: 'add-image'; page: number; spec: AddImageSpec }
  /** Gives pages a background drawn under their content. */
  | { kind: 'background'; pages: number[]; spec: BackgroundSpec }
  /** Replaces all page labels. An empty list removes them. */
  | { kind: 'page-labels'; ranges: PageLabelRange[] }
  | { kind: 'links'; page: number; links: LinkInput[] }
  /** Replaces all named destinations with this list. An empty list removes them. */
  | { kind: 'destinations'; destinations: DestinationInput[] }
  | { kind: 'object'; page: number; object: string; objectKind: 'image' | 'inline-image' | 'form' | 'path'; action: { type: 'place'; rect: { x: number; y: number; width: number; height: number } } | { type: 'rotate'; degrees: number } | { type: 'crop'; margins: { left: number; top: number; right: number; bottom: number } } | { type: 'delete' } | { type: 'replace-image'; bytes: Uint8Array } }
  | { kind: 'edit-block'; page: number; lines: Array<{ runs: string[]; texts: string[] }>; text: string; mergeAt?: number }
  /** Changes the colour, bold or italic of characters [from, to) of a paragraph's text without changing the text. */
  | { kind: 'format-block'; page: number; lines: Array<{ runs: string[]; texts: string[] }>; from: number; to: number; color?: { r: number; g: number; b: number }; bold?: boolean; italic?: boolean; size?: number; family?: 'helvetica' | 'times' | 'courier'; /** A typeface from font files (instead of `family`). */ fontFiles?: FontFiles; /** For bold and italic: font files of the text's own typeface, used when the document has no such version of it. */ variantFiles?: FontFiles; lineSpacing?: number; charSpacing?: number; underline?: boolean; align?: 'left' | 'center' | 'right' | 'justify'; /** The width to wrap the paragraph to, points. */ width?: number }
  /** Moves a paragraph (or one line) by a distance on the page as shown, points, y down. */
  | { kind: 'move-text'; page: number; lines: Array<{ runs: string[]; texts: string[] }>; dx: number; dy: number }
  | { kind: 'delete-text'; page: number; lines: Array<{ runs: string[]; texts: string[] }> }
  | { kind: 'edit-line'; page: number; runs: string[]; expected: string[]; text: string }
  | { kind: 'edit-text'; page: number; run: string; expected: string; text: string }
  /** Replaces every occurrence of `find` in the editable text of the pages (all pages when `pages` is left out). */
  | { kind: 'replace-text'; find: string; replace: string; matchCase: boolean; wholeWord: boolean; pages?: number[] }
  | { kind: 'stamp'; pages: number[]; specs: StampSpec[] }
  /** Adds annotations (comments, highlights, shapes) to a page, each with an appearance every PDF reader draws. */
  | { kind: 'annotate'; page: number; specs: AnnotationSpec[] }
  /** Draws squares, circles, lines, arrows and freehand strokes into the page itself (not as comments). */
  | { kind: 'add-shapes'; page: number; specs: AnnotationSpec[] }
  /** Makes areas of a page open an address or a page; the page's other links stay. Areas are in points on the page as displayed, from its top-left. */
  | { kind: 'add-link'; page: number; rects: Array<{ x: number; y: number; width: number; height: number }>; target: LinkInput['target'] }
  /** Adds measurements (distance, perimeter, area) to a page as annotations with a /Measure dictionary. */
  /** Adds (replacing an earlier recognition on the same pages) an invisible text layer made by OCR. */
  | { kind: 'ocr-apply'; pages: import('./ocr-layer').OcrPagePayload[] }
  /** Removes the recognition layer from pages (the page's own content stays). */
  | { kind: 'ocr-remove'; pages: number[] }
  | { kind: 'measure'; page: number; specs: import('./measure').MeasureSpec[] }
  /** Changes the text, colour or opacity of an annotation (identified by `id` from the annotation list). */
  | { kind: 'edit-annotation'; page: number; id: string; contents?: string; color?: { r: number; g: number; b: number }; opacity?: number }
  | { kind: 'delete-annotation'; page: number; ids: string[] }
  /** Draws annotations into the page content and removes them as annotations (pages: all when left out). */
  | { kind: 'flatten-annotations'; pages?: number[] }
  /** Removes hidden data: document information and metadata, attachments, JavaScript, thumbnails, comments, bookmarks. */
  | { kind: 'sanitize'; metadata: boolean; attachments: boolean; javascript: boolean; thumbnails: boolean; comments: boolean; bookmarks: boolean; /** Pictures, fonts and other resources nothing draws. */ unusedResources?: boolean }
  /** Permanently removes whatever is under the marked areas (text, picture pixels, shapes, comments) and paints them over. Areas are points on the displayed page from its top-left. */
  | { kind: 'redact'; areas: Array<{ page: number; rects: Array<{ x: number; y: number; width: number; height: number }> }>; color?: { r: number; g: number; b: number }; /** Go ahead although an embedded font file would keep the shapes of characters that only the removed text used. */ keepFontShapes?: boolean }
  /** Sets form field values by field name (text, checkbox true/false, radio/dropdown option, list box options) and redraws the fields. */
  | { kind: 'fill-form'; values: Record<string, string | boolean | string[]> }
  /** Draws the form fields into the pages and removes the form, so the values can no longer be changed. */
  | { kind: 'flatten-form' }
  /** Removes watermarks found by findWatermarks, chosen by their ids: the drawing instructions and the resources only they used. */
  | { kind: 'remove-watermarks'; ids: string[] }
  /**
   * Removes things the reader clicked on a page (listPageMarks ids): just those, every match on that page, or every match in
   * the document. `forms` says whether something inside a form object drawn in several places changes only where it was
   * clicked ('instance') or everywhere the form is drawn ('all').
   */
  | { kind: 'remove-objects'; page: number; ids: string[]; scope: import('./watermark-pick').MarkScope; forms: import('./watermark-pick').FormReach }
  /** Marks the document to be saved password protected (the passwords are kept by the application, never in the file). */
  | { kind: 'set-protection'; permissions: { print: boolean; modify: boolean; copy: boolean; annotate: boolean; fillForms: boolean; accessibility: boolean; assemble: boolean; printHighQuality: boolean }; strength: 'aes256' | 'aes128' }
  | { kind: 'clear-protection' }
  /** Adds a form field (text, multi-line text, check box, radio button, drop-down, list box) to a page. */
  | { kind: 'add-form-field'; page: number; field: import('./forms').NewField }
  | { kind: 'edit-form-field'; name: string; changes: import('./forms').FieldChanges }
  | { kind: 'delete-form-field'; name: string }
  /** Sets how Tab moves between fields on the pages. */
  | { kind: 'form-tab-order'; pages: number[]; order: 'row' | 'column' | 'structure' }
  /** Fills the form from the text of a data file (JSON, XFDF or FDF). */
  /** Adds the comments of an XFDF file (kinds Paperwright draws); comments already on the page under the same name are not added twice. */
  | { kind: 'import-comments'; text: string }
  | { kind: 'import-form-data'; format: 'json' | 'xfdf' | 'fdf'; text: string }
  | { kind: 'resize'; pages: number[]; width: number; height: number; scaleContent: boolean }
  /** Smaller file: merges identical pictures, recompresses streams and, for presets other than lossless, downsamples pictures. */
  | { kind: 'accessibility'; action: import('./accessibility-fix').AccessibilityAction }
  | { kind: 'print'; action: import('./print').PrintAction }
  | { kind: 'pdfa'; action: import('./pdfa-fix').PdfaAction }
  /** The parts of preparing for PDF/X that change nothing visible (pdfx.ts). */
  | ({ kind: 'prepare-pdfx' } & import('./pdfx').PdfxPreparation)
  | { kind: 'colour'; action: import('./colour-convert').ColourAction }
  | { kind: 'attachment-add'; name: string; bytes: Uint8Array; description?: string; mime?: string; modified?: number | null; relationship?: string }
  | { kind: 'attachment-remove'; ids: string[] }
  /** Presents the attached files as a portfolio, or stops doing so. `initial` is the id of the attachment that opens first. */
  | { kind: 'portfolio'; on: boolean; view?: 'details' | 'tile'; initial?: string | null }
  | { kind: 'flatten-transparency'; pages: number[] | null; dpi: number; rasters: import('./transparency').FlattenRaster[] }
  | { kind: 'optimize'; preset: 'lossless' | 'standard' | 'small' | 'custom'; imageDpi?: number; quality?: number };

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
