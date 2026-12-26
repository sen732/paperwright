/**
 * Page operations. Every operation takes the bytes of a valid, editable PDF and
 * returns the bytes of a new, independently validated PDF. The input is never
 * modified, and on any failure nothing is returned: callers keep the previous
 * document. Operations are real PDF edits (page tree, page dictionaries and
 * document structure), not overlays.
 */

import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRef, type PDFContext, type PDFObject } from 'pdf-lib';
import { PaperwrightError, makeError } from '../../shared/errors';
import { loadForEdit } from './analyze';
import { copyPagesInto } from './copy-pages';
import { carryAnnotations, redirectDestinations } from './replace-pages';
import { writeBookmarks } from './bookmarks';
import { addLink, writeLinks } from './links';
import { writeDestinations } from './destinations';
import { writePageLabelRanges } from './page-labels';
import { addBackground, addImage } from './images';
import { editLineText, editRunText } from './text-edit';
import { deleteBlock, placeBlock } from './text-place';
import { editBlockText, formatBlockText } from './text-block';
import { editObject } from './object-edit';
import { loadStampFont, stampPage, validateStamp } from './stamp';
import { replaceText } from './text-replace';
import { findLeaks, secretsFrom } from './leaks';
import { fontResidue, redactPage } from './redact';
import { scrubFont } from './font-scrub';
import { removeWatermarks } from './watermark';
import { removeMarks } from './watermark-pick';
import { permissionBits } from '../security/standard-handler';
import { addFormField, editFormField, fillForm, flattenForm, listFormFields, removeFormField, setTabOrder } from './forms';
import { parseFormData } from './forms-data';
import { sanitizeDocument } from './sanitize';
import { optimizeDocument, presetDpi, presetQuality } from './optimize';
import { addMeasurement, validateMeasure } from './measure';
import { applyOcrLayer, isTagged, removeOcrStreams } from './ocr-layer';
import { applyAccessibilityFix } from './accessibility-fix';
import { applyPrintAction } from './print';
import { preparePdfx } from './pdfx';
import { prepareXfa } from './xfa';
import { convertColours, decodeJpxPictures } from './colour-convert';
import { flattenTransparency } from './transparency';
import { addAttachment, removeAttachments } from './attachments';
import { endPortfolio, makePortfolio } from './portfolio';
import { applyPdfaAction, touchXmpModifyDate } from './pdfa-fix';
import { parseCommentsXfdf, geometryOf } from './annotations-xfdf';
import { addAnnotation, annotationNames, deleteAnnotations, flattenAnnotations, updateAnnotation, validateAnnotation } from './annotations';
import { coordinateDestinationsOn, cropPage, resizePage, type Rect } from './page-boxes';
import { createBlankLeaf, rebuildPageTree } from './page-tree';
import { clearDeadStructureLinks, repairStructureTree } from './repair';
import { N, arrayOf, dictOf, items, refKey } from './pdf-objects';
import {
  capturePageLabels,
  fixDestinations,
  materializeInheritedAttributes,
  pageRefKeys,
  pruneFormFields,
  pruneUnreachable,
  renumberIfSparse,
  remapPageLabels,
  type RefSet,
} from './structure';
import type { EditOperation, EditOptions, EditResult, EditWarning } from './types';
import { validateEditedDocument, type Expectation } from './validate';

// ---------------------------------------------------------------------------
// Selection helpers
// ---------------------------------------------------------------------------

function invalidSelection(detail: string): PaperwrightError {
  return new PaperwrightError('edit-invalid-selection', `The selected pages cannot be used for this operation: ${detail}.`);
}

/** Validates 0-based indices: integers, in range, no duplicates. Returns them sorted ascending. */
export function normalizeSelection(pages: readonly number[], pageCount: number, allowEmpty = false): number[] {
  if (!allowEmpty && pages.length === 0) throw invalidSelection('no pages were selected');
  const seen = new Set<number>();
  for (const p of pages) {
    if (!Number.isInteger(p) || p < 0 || p >= pageCount) throw invalidSelection(`page ${p + 1} does not exist`);
    if (seen.has(p)) throw invalidSelection(`page ${p + 1} is selected more than once`);
    seen.add(p);
  }
  return [...seen].sort((a, b) => a - b);
}

/** The page order produced by moving `pages` so they sit before original index `before`. */
export function moveOrder(pageCount: number, pages: readonly number[], before: number): number[] {
  const moved = normalizeSelection(pages, pageCount);
  if (!Number.isInteger(before) || before < 0 || before > pageCount) throw invalidSelection('the target position is not valid');
  const movedSet = new Set(moved);
  const rest: number[] = [];
  let insertAt = 0;
  for (let i = 0; i < pageCount; i++) {
    if (i === before) insertAt = rest.length;
    if (!movedSet.has(i)) rest.push(i);
  }
  if (before === pageCount) insertAt = rest.length;
  return [...rest.slice(0, insertAt), ...moved, ...rest.slice(insertAt)];
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

export function describeOperation(op: EditOperation): string {
  switch (op.kind) {
    case 'rotate': {
      const d = ((op.degrees % 360) + 360) % 360;
      const way = d === 90 ? 'clockwise' : d === 270 ? 'counter-clockwise' : 'by 180°';
      return `Rotate ${plural(op.pages.length, 'page')} ${way}`;
    }
    case 'delete':
      return `Delete ${plural(op.pages.length, 'page')}`;
    case 'reorder':
      return 'Reorder pages';
    case 'move':
      return `Move ${plural(op.pages.length, 'page')}`;
    case 'duplicate':
      return `Duplicate ${plural(op.pages.length, 'page')}`;
    case 'insert-blank':
      return `Insert ${plural(op.count, 'blank page')}`;
    case 'insert-pages':
      return 'Insert pages from another document';
    case 'replace-pages':
      return `Replace ${plural(op.pages.length, 'page')}`;
    case 'extract':
      return `Extract ${plural(op.pages.length, 'page')}`;
    case 'crop':
      return op.margins === null ? `Remove the crop from ${plural(op.pages.length, 'page')}` : `Crop ${plural(op.pages.length, 'page')}`;
    case 'bookmarks':
      return 'Edit bookmarks';
    case 'links':
      return 'Edit links';
    case 'destinations':
      return 'Edit named destinations';
    case 'page-labels':
      return 'Edit page labels';
    case 'add-image':
      return 'Add picture';
    case 'background':
      return 'Set background';
    case 'edit-text':
    case 'edit-line':
    case 'edit-block':
      return 'Edit text';
    case 'replace-text':
      return 'Replace text';
    case 'annotate':
      return op.specs.length === 1 ? 'Add comment' : `Add ${op.specs.length} comments`;
    case 'add-shapes':
      return op.specs.length === 1 ? 'Draw shape' : `Draw ${op.specs.length} shapes`;
    case 'add-link':
      return 'Add link';
    case 'ocr-apply':
      return `Add searchable text to ${plural(op.pages.length, 'page')}`;
    case 'ocr-remove':
      return `Remove recognized text from ${plural(op.pages.length, 'page')}`;
    case 'measure':
      return op.specs.length === 1 ? 'Add measurement' : `Add ${op.specs.length} measurements`;
    case 'edit-annotation':
      return 'Edit comment';
    case 'delete-annotation':
      return op.ids.length === 1 ? 'Delete comment' : `Delete ${op.ids.length} comments`;
    case 'flatten-annotations':
      return 'Flatten comments';
    case 'redact':
      return 'Redact';
    case 'sanitize':
      return 'Remove hidden data';
    case 'print':
      return op.action.type === 'set-boxes' ? 'Set page boxes' : op.action.type === 'set-bleed' ? 'Set bleed' : op.action.type === 'add-marks' ? 'Add printer marks' : op.action.type === 'set-trapped' ? 'Set trapped' : 'Set output intent';
    case 'pdfa':
      return 'Prepare for PDF/A';
    case 'prepare-pdfx':
      return 'Prepare for PDF/X';
    case 'colour':
      return 'Convert RGB to CMYK';
    case 'flatten-transparency':
      return 'Flatten transparency';
    case 'attachment-add':
      return 'Attach file';
    case 'attachment-remove':
      return 'Remove attachments';
    case 'portfolio':
      return op.on ? 'Make a portfolio' : 'Stop being a portfolio';
    case 'accessibility':
      return op.action.type === 'metadata' ? 'Edit accessibility settings' : op.action.type === 'set-alt' ? 'Edit alternative text' : op.action.type === 'retag' ? 'Change tag' : op.action.type === 'reorder' ? 'Change reading order' : 'Repair tags';
    case 'optimize':
      return op.preset === 'lossless' ? 'Optimize (lossless)' : 'Reduce file size';
    case 'fill-form':
      return 'Fill in form';
    case 'flatten-form':
      return 'Flatten form';
    case 'remove-watermarks':
      return op.ids.length === 1 ? 'Remove watermark' : `Remove ${op.ids.length} watermarks`;
    case 'remove-objects':
      return op.scope === 'document' ? 'Remove matching watermarks in document' : op.scope === 'page' ? 'Remove matching watermarks on page' : op.ids.length === 1 ? 'Remove watermark' : `Remove ${op.ids.length} watermark objects`;
    case 'set-protection':
      return 'Set password protection';
    case 'clear-protection':
      return 'Remove password protection';
    case 'add-form-field':
      return 'Add form field';
    case 'edit-form-field':
      return 'Change form field';
    case 'delete-form-field':
      return 'Delete form field';
    case 'form-tab-order':
      return 'Set tab order';
    case 'import-form-data':
      return 'Import form data';
    case 'import-comments':
      return 'Import comments';
    case 'format-block':
      return 'Format text';
    case 'move-text':
      return 'Move text';
    case 'delete-text':
      return 'Delete text';
    case 'object':
      return op.action.type === 'delete' ? 'Delete object' : op.action.type === 'replace-image' ? 'Replace image' : op.action.type === 'rotate' ? 'Rotate object' : op.action.type === 'crop' ? 'Crop picture' : 'Move or resize object';
    case 'stamp':
      return `Add text to ${plural(op.pages.length, 'page')}`;
    case 'resize':
      return `Resize ${plural(op.pages.length, 'page')}`;
  }
}

// ---------------------------------------------------------------------------
// Page cloning (duplicate)
// ---------------------------------------------------------------------------

/** A direct (non-reference) copy of a value; references are kept as references. */
function cloneDirect(ctx: PDFContext, value: PDFObject): PDFObject {
  if (value instanceof PDFArray) {
    const copy = PDFArray.withContext(ctx);
    for (const item of items(value)) copy.push(cloneDirect(ctx, item));
    return copy;
  }
  if (value instanceof PDFDict && !(value instanceof PDFRef)) {
    const copy = PDFDict.withContext(ctx);
    for (const [key, v] of value.entries()) copy.set(key, cloneDirect(ctx, v));
    return copy;
  }
  return value;
}

/**
 * A new page that shares the original's content and resources (so file size
 * barely grows) but owns its annotations. Form-field widgets are not
 * duplicated: two widgets for one field is a different feature.
 */
function duplicateLeaf(doc: PDFDocument, source: PDFRef, warnings: EditWarning[]): PDFRef {
  const ctx = doc.context;
  const original = dictOf(ctx, source);
  if (!original) throw makeError('edit-failed');
  const copy = PDFDict.withContext(ctx);
  for (const [key, value] of original.entries()) {
    if (key === N('Parent') || key === N('Annots') || key === N('StructParents') || key === N('B') || key === N('Thumb')) continue;
    copy.set(key, cloneDirect(ctx, value));
  }
  const ref = ctx.register(copy);
  const annots = arrayOf(ctx, original.get(N('Annots')));
  if (annots) {
    const list = PDFArray.withContext(ctx);
    let skippedWidgets = 0;
    for (const entry of items(annots)) {
      const annot = dictOf(ctx, entry);
      if (!annot) continue;
      const subtype = annot.get(N('Subtype'));
      if (subtype === N('Widget')) {
        skippedWidgets++;
        continue;
      }
      if (subtype === N('Popup')) continue;
      const clone = PDFDict.withContext(ctx);
      for (const [key, value] of annot.entries()) {
        if (key === N('Popup') || key === N('Parent') || key === N('StructParent') || key === N('IRT')) continue;
        clone.set(key, cloneDirect(ctx, value));
      }
      clone.set(N('P'), ref);
      list.push(ctx.register(clone));
    }
    if (list.size() > 0) copy.set(N('Annots'), list);
    if (skippedWidgets > 0 && !warnings.some((w) => w.code === 'form-fields-not-duplicated')) {
      warnings.push({
        code: 'form-fields-not-duplicated',
        message: 'Interactive form fields were not copied to the duplicated pages; their appearance is on the original pages only.',
      });
    }
  }
  return ref;
}

// ---------------------------------------------------------------------------
// The pipeline
// ---------------------------------------------------------------------------

function randomHex(bytes: number): string {
  const buffer = new Uint8Array(bytes);
  globalThis.crypto.getRandomValues(buffer);
  return Array.from(buffer, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** A modification changes the second half of the file identifier; the first half stays. */
function refreshFileIdentifier(doc: PDFDocument): void {
  const ctx = doc.context;
  const id = arrayOf(ctx, ctx.trailerInfo.ID);
  if (!id || id.size() < 2) return;
  const fresh = PDFArray.withContext(ctx);
  const first = id.get(0);
  if (first) fresh.push(first);
  fresh.push(PDFHexString.of(randomHex(16)));
  ctx.trailerInfo.ID = fresh;
}

interface PageSnapshot {
  rotation: number;
  width: number;
  height: number;
}

function snapshotPages(doc: PDFDocument): PageSnapshot[] {
  return doc.getPages().map((page) => {
    const angle = page.getRotation().angle;
    const box = page.getMediaBox();
    return { rotation: angle, width: box.width, height: box.height };
  });
}

interface Plan {
  /** The page objects of the result, in order. */
  leaves: PDFRef[];
  /** Old index per result page, -1 for new pages. */
  pageMap: number[];
  /** Expected rotation per result page (degrees, normalized) when it is known. */
  rotations?: Array<number | undefined>;
  /** The page dictionaries were edited in place: the page tree keeps its leaves and order. */
  inPlace?: boolean;
  /** Pages (of the result) whose appearance changed and must be redrawn. */
  changed?: number[];
  /** Expected unrotated MediaBox size per page, when an operation changes it. */
  sizes?: Array<{ width: number; height: number } | undefined>;
  /** Expected CropBox (user space) per page, when an operation sets it. */
  crops?: Array<Rect | undefined>;
  warnings: EditWarning[];
}

function normalizeAngle(angle: number): number {
  return ((Math.round(angle) % 360) + 360) % 360;
}

async function plan(doc: PDFDocument, op: EditOperation, before: PageSnapshot[]): Promise<Plan> {
  const pages = doc.getPages();
  const refs = pages.map((p) => p.ref);
  const n = refs.length;
  const warnings: EditWarning[] = [];
  const identity = refs.map((_, i) => i);

  switch (op.kind) {
    case 'rotate': {
      if (!Number.isInteger(op.degrees) || op.degrees % 90 !== 0) throw invalidSelection('rotation must be a multiple of 90 degrees');
      const selection = normalizeSelection(op.pages, n);
      const rotations: number[] = before.map((b) => normalizeAngle(b.rotation));
      for (const i of selection) {
        const current = before[i]?.rotation ?? 0;
        if (current % 90 !== 0) throw makeError('edit-refused-unsupported');
        const next = normalizeAngle(current + op.degrees);
        const leaf = pages[i]?.node;
        if (!leaf) throw makeError('edit-failed');
        if (next === 0) leaf.delete(N('Rotate'));
        else leaf.set(N('Rotate'), PDFNumber.of(next));
        rotations[i] = next;
      }
      return { leaves: refs, pageMap: identity, rotations, inPlace: true, changed: selection, warnings };
    }
    case 'crop': {
      const selection = normalizeSelection(op.pages, n);
      const crops: Array<Rect | undefined> = identity.map(() => undefined);
      for (const i of selection) {
        const leaf = pages[i]?.node;
        if (!leaf) throw makeError('edit-failed');
        crops[i] = cropPage(doc.context, leaf, before[i]?.rotation ?? 0, op.margins);
      }
      return { leaves: refs, pageMap: identity, inPlace: true, changed: selection, crops, warnings };
    }
    case 'resize': {
      const selection = normalizeSelection(op.pages, n);
      const sizes: Array<{ width: number; height: number } | undefined> = identity.map((i) => (before[i] ? { width: before[i].width, height: before[i].height } : undefined));
      const crops: Array<Rect | undefined> = identity.map(() => undefined);
      if (op.scaleContent) {
        // Scaling moves the content, so a link or bookmark that opens a position on these pages would land in the wrong
        // place. Refuse rather than leave the document's navigation quietly wrong.
        const targets = new Set(selection.map((i) => refKey(refs[i] as PDFRef)));
        const affected = coordinateDestinationsOn(doc.context, targets);
        if (affected > 0) {
          throw invalidSelection(
            `${affected} link, bookmark or named destination${affected === 1 ? '' : 's'} open${affected === 1 ? 's' : ''} a specific position on ${selection.length === 1 ? 'this page' : 'these pages'}, and scaling would move them to the wrong place. Resize without scaling the content, or choose pages that nothing points into`,
          );
        }
      }
      for (const i of selection) {
        const leaf = pages[i]?.node;
        if (!leaf) throw makeError('edit-failed');
        const box = resizePage(doc.context, doc.context, leaf, before[i]?.rotation ?? 0, { width: op.width, height: op.height, scaleContent: op.scaleContent }, warnings);
        sizes[i] = { width: box.x1 - box.x0, height: box.y1 - box.y0 };
        crops[i] = box;
      }
      return { leaves: refs, pageMap: identity, inPlace: true, changed: selection, sizes, crops, warnings };
    }
    case 'object': {
      const selection = normalizeSelection([op.page], n);
      const i = selection[0] as number;
      const leaf = pages[i]?.node;
      if (!leaf) throw makeError('edit-failed');
      const outcome = await editObject(doc, leaf, normalizeAngle(before[i]?.rotation ?? 0), { object: op.object, kind: op.objectKind, action: op.action });
      warnings.push(...outcome.warnings);
      return { leaves: refs, pageMap: identity, inPlace: true, changed: selection, warnings };
    }
    case 'edit-text': {
      const selection = normalizeSelection([op.page], n);
      const i = selection[0] as number;
      const leaf = pages[i]?.node;
      if (!leaf) throw makeError('edit-failed');
      const rotation = normalizeAngle(before[i]?.rotation ?? 0);
      const outcome = editRunText(doc, leaf, rotation, { page: i, run: op.run, expected: op.expected, text: op.text });
      warnings.push(...outcome.warnings);
      return { leaves: refs, pageMap: identity, inPlace: true, changed: selection, warnings };
    }
    case 'edit-block': {
      const selection = normalizeSelection([op.page], n);
      const i = selection[0] as number;
      const leaf = pages[i]?.node;
      if (!leaf) throw makeError('edit-failed');
      const outcome = editBlockText(doc, leaf, { page: i, lines: op.lines, text: op.text, ...(op.mergeAt !== undefined ? { mergeAt: op.mergeAt } : {}) });
      warnings.push(...outcome.warnings);
      return { leaves: refs, pageMap: identity, inPlace: true, changed: selection, warnings };
    }
    case 'format-block': {
      const selection = normalizeSelection([op.page], n);
      const i = selection[0] as number;
      const leaf = pages[i]?.node;
      if (!leaf) throw makeError('edit-failed');
      const outcome = formatBlockText(doc, leaf, { lines: op.lines, from: op.from, to: op.to, ...(op.color ? { color: op.color } : {}), ...(op.bold !== undefined ? { bold: op.bold } : {}), ...(op.italic !== undefined ? { italic: op.italic } : {}), ...(op.size !== undefined ? { size: op.size } : {}), ...(op.family !== undefined ? { family: op.family } : {}), ...(op.fontFiles !== undefined ? { fontFiles: op.fontFiles } : {}), ...(op.variantFiles !== undefined ? { variantFiles: op.variantFiles } : {}), ...(op.lineSpacing !== undefined ? { lineSpacing: op.lineSpacing } : {}), ...(op.charSpacing !== undefined ? { charSpacing: op.charSpacing } : {}), ...(op.underline !== undefined ? { underline: op.underline } : {}), ...(op.align !== undefined ? { align: op.align } : {}), ...(op.width !== undefined ? { width: op.width } : {}) });
      warnings.push(...outcome.warnings);
      return { leaves: refs, pageMap: identity, inPlace: true, changed: selection, warnings };
    }
    case 'move-text':
    case 'delete-text': {
      const selection = normalizeSelection([op.page], n);
      const i = selection[0] as number;
      const leaf = pages[i]?.node;
      if (!leaf) throw makeError('edit-failed');
      const outcome = op.kind === 'move-text' ? placeBlock(doc, leaf, normalizeAngle(before[i]?.rotation ?? 0), { lines: op.lines, dx: op.dx, dy: op.dy }) : deleteBlock(doc, leaf, { lines: op.lines });
      warnings.push(...outcome.warnings);
      return { leaves: refs, pageMap: identity, inPlace: true, changed: selection, warnings };
    }
    case 'edit-line': {
      const selection = normalizeSelection([op.page], n);
      const i = selection[0] as number;
      const leaf = pages[i]?.node;
      if (!leaf) throw makeError('edit-failed');
      const outcome = editLineText(doc, leaf, normalizeAngle(before[i]?.rotation ?? 0), { page: i, runs: op.runs, expected: op.expected, text: op.text });
      warnings.push(...outcome.warnings);
      return { leaves: refs, pageMap: identity, inPlace: true, changed: selection, warnings };
    }
    case 'replace-text': {
      const selection = op.pages ? normalizeSelection(op.pages, n) : undefined;
      const outcome = replaceText(doc, before.map((b) => normalizeAngle(b?.rotation ?? 0)), { find: op.find, replace: op.replace, matchCase: op.matchCase, wholeWord: op.wholeWord }, selection);
      warnings.push(...outcome.warnings);
      return { leaves: refs, pageMap: identity, inPlace: true, changed: outcome.pages, warnings };
    }
    case 'add-image': {
      if (!Number.isInteger(op.page) || op.page < 0 || op.page >= n) throw invalidSelection('that page does not exist');
      await addImage(doc, op.page, op.spec);
      return { leaves: refs, pageMap: identity, inPlace: true, changed: [op.page], warnings };
    }
    case 'background': {
      const selection = normalizeSelection(op.pages, n);
      await addBackground(doc, selection, op.spec);
      return { leaves: refs, pageMap: identity, inPlace: true, changed: selection, warnings };
    }
    case 'page-labels': {
      writePageLabelRanges(doc, op.ranges);
      return { leaves: refs, pageMap: identity, inPlace: true, changed: [], warnings };
    }
    case 'links': {
      writeLinks(doc, op.page, op.links);
      return { leaves: refs, pageMap: identity, inPlace: true, changed: [op.page], warnings };
    }
    case 'add-link': {
      const selection = normalizeSelection([op.page], n);
      addLink(doc, selection[0] as number, normalizeAngle(before[selection[0] as number]?.rotation ?? 0), op.rects, op.target);
      return { leaves: refs, pageMap: identity, inPlace: true, changed: selection, warnings };
    }
    case 'destinations': {
      writeDestinations(doc, op.destinations);
      return { leaves: refs, pageMap: identity, inPlace: true, changed: [], warnings };
    }
    case 'bookmarks': {
      writeBookmarks(doc, op.tree);
      return { leaves: refs, pageMap: identity, inPlace: true, changed: [], warnings };
    }
    case 'annotate': {
      if (!Array.isArray(op.specs) || op.specs.length === 0 || op.specs.length > 200) throw invalidSelection('between 1 and 200 annotations can be added at once');
      op.specs.forEach(validateAnnotation);
      const selection = normalizeSelection([op.page], n);
      const i = selection[0] as number;
      const leaf = pages[i]?.node;
      const leafRef = refs[i];
      if (!leaf || !leafRef) throw makeError('edit-failed');
      for (const spec of op.specs) await addAnnotation({ doc }, leaf, leafRef, normalizeAngle(before[i]?.rotation ?? 0), spec);
      return { leaves: refs, pageMap: identity, inPlace: true, changed: selection, warnings };
    }
    case 'add-shapes': {
      if (!Array.isArray(op.specs) || op.specs.length === 0 || op.specs.length > 200) throw invalidSelection('between 1 and 200 shapes can be drawn at once');
      op.specs.forEach(validateAnnotation);
      if (op.specs.some((s) => !['square', 'circle', 'line', 'arrow', 'ink'].includes(s.kind))) throw invalidSelection('only shapes, lines and freehand strokes can be drawn into the page');
      const selection = normalizeSelection([op.page], n);
      const i = selection[0] as number;
      const leaf = pages[i]?.node;
      const leafRef = refs[i];
      if (!leaf || !leafRef) throw makeError('edit-failed');
      // a shape is made like its comment counterpart and at once becomes part of the page, so both look the same
      const made = new Set<PDFObject>();
      for (const spec of op.specs) made.add(await addAnnotation({ doc }, leaf, leafRef, normalizeAngle(before[i]?.rotation ?? 0), spec));
      flattenAnnotations(doc, leaf, warnings, made);
      for (const ref of made) doc.context.delete(ref as PDFRef);
      return { leaves: refs, pageMap: identity, inPlace: true, changed: selection, warnings };
    }
    case 'ocr-apply': {
      const entries = pages.map((p, i) => ({ leaf: p.node, ref: refs[i] as PDFRef, rotation: normalizeAngle(before[i]?.rotation ?? 0) }));
      const done = applyOcrLayer(doc, entries, op.pages, isTagged(doc));
      const changed = op.pages.map((p) => p.page);
      if (isTagged(doc)) warnings.push({ code: 'ocr-tagged', message: 'The document has tags. The recognized text is marked as an artifact and is not added to the tag tree, so screen readers do not read it; use the accessibility tools to tag the content.' });
      void done;
      return { leaves: refs, pageMap: identity, inPlace: true, changed, warnings };
    }
    case 'ocr-remove': {
      const selection = normalizeSelection(op.pages, n);
      for (const i of selection) removeOcrStreams(doc.context, pages[i]?.node as PDFDict);
      return { leaves: refs, pageMap: identity, inPlace: true, changed: selection, warnings };
    }
    case 'measure': {
      if (!Array.isArray(op.specs) || op.specs.length === 0 || op.specs.length > 100) throw invalidSelection('between 1 and 100 measurements can be added at once');
      op.specs.forEach(validateMeasure);
      const selection = normalizeSelection([op.page], n);
      const i = selection[0] as number;
      const leaf = pages[i]?.node;
      const leafRef = refs[i];
      if (!leaf || !leafRef) throw makeError('edit-failed');
      for (const spec of op.specs) await addMeasurement(doc, leaf, leafRef, normalizeAngle(before[i]?.rotation ?? 0), spec);
      return { leaves: refs, pageMap: identity, inPlace: true, changed: selection, warnings };
    }
    case 'edit-annotation': {
      const selection = normalizeSelection([op.page], n);
      const leaf = pages[selection[0] as number]?.node;
      if (!leaf) throw makeError('edit-failed');
      await updateAnnotation(doc, leaf, op.id, { ...(op.contents !== undefined ? { contents: op.contents } : {}), ...(op.color ? { color: op.color } : {}), ...(op.opacity !== undefined ? { opacity: op.opacity } : {}) });
      return { leaves: refs, pageMap: identity, inPlace: true, changed: selection, warnings };
    }
    case 'delete-annotation': {
      const selection = normalizeSelection([op.page], n);
      const leaf = pages[selection[0] as number]?.node;
      if (!leaf) throw makeError('edit-failed');
      deleteAnnotations(doc, leaf, op.ids);
      return { leaves: refs, pageMap: identity, inPlace: true, changed: selection, warnings };
    }
    case 'flatten-annotations': {
      const selection = op.pages ? normalizeSelection(op.pages, n) : identity;
      const changed: number[] = [];
      for (const i of selection) {
        const leaf = pages[i]?.node;
        if (!leaf) throw makeError('edit-failed');
        if (flattenAnnotations(doc, leaf, warnings) > 0) changed.push(i);
      }
      if (changed.length === 0) throw invalidSelection('there are no comments or marks to flatten on these pages');
      return { leaves: refs, pageMap: identity, inPlace: true, changed, warnings };
    }
    case 'fill-form': {
      if (!op.values || typeof op.values !== 'object') throw invalidSelection('there are no values to fill in');
      const n = fillForm(doc, op.values, warnings);
      warnings.push({ code: 'form-filled', message: `Filled in ${n} field${n === 1 ? '' : 's'}.` });
      return { leaves: refs, pageMap: identity, inPlace: true, changed: identity, warnings };
    }
    case 'add-form-field': {
      const i = (normalizeSelection([op.page], n) as number[])[0] as number;
      addFormField(doc, i, op.field, normalizeAngle(before[i]?.rotation ?? 0));
      return { leaves: refs, pageMap: identity, inPlace: true, changed: [i], warnings };
    }
    case 'edit-form-field': {
      editFormField(doc, op.name, op.changes ?? {});
      return { leaves: refs, pageMap: identity, inPlace: true, changed: identity, warnings };
    }
    case 'delete-form-field': {
      removeFormField(doc, op.name);
      return { leaves: refs, pageMap: identity, inPlace: true, changed: identity, warnings };
    }
    case 'form-tab-order': {
      const list = normalizeSelection(op.pages, n) as number[];
      if (!['row', 'column', 'structure'].includes(op.order)) throw invalidSelection('choose row, column or structure order');
      setTabOrder(doc, list, op.order);
      return { leaves: refs, pageMap: identity, inPlace: true, changed: [], warnings };
    }
    case 'import-comments': {
      if (typeof op.text !== 'string') throw invalidSelection('the comments file is not valid');
      let parsed: ReturnType<typeof parseCommentsXfdf>;
      try {
        parsed = parseCommentsXfdf(op.text, n, geometryOf(doc, before.map((b) => normalizeAngle(b.rotation ?? 0))));
      } catch (error) {
        if (error instanceof PaperwrightError) throw error;
        throw invalidSelection(error instanceof Error && error.message === 'not-xfdf' ? 'this is not an XFDF comments file' : 'the comments file could not be read');
      }
      const changed = new Set<number>();
      let added = 0;
      let duplicates = 0;
      const skipped = [...parsed.skipped];
      const known = new Map<number, Set<string>>();
      for (const c of parsed.comments) {
        const i = c.page;
        const leaf = pages[i]?.node;
        const leafRef = refs[i];
        if (!leaf || !leafRef) continue;
        if (!known.has(i)) known.set(i, annotationNames(doc.context, leaf));
        const names = known.get(i) as Set<string>;
        if (c.spec.id && names.has(c.spec.id)) {
          duplicates++;
          continue;
        }
        try {
          validateAnnotation(c.spec);
          await addAnnotation({ doc }, leaf, leafRef, normalizeAngle(before[i]?.rotation ?? 0), c.spec);
        } catch (error) {
          skipped.push({ page: i, element: c.spec.kind, reason: error instanceof Error ? error.message : 'it could not be added' });
          continue;
        }
        if (c.spec.id) names.add(c.spec.id);
        changed.add(i);
        added++;
      }
      if (added === 0 && duplicates === 0) throw invalidSelection(skipped.length > 0 ? `none of the comments in the file could be added (${skipped[0]?.reason})` : 'the file has no comments');
      warnings.push({ code: 'comments-imported', message: `Added ${added} comment${added === 1 ? '' : 's'}${duplicates ? `; ${duplicates} already in the document were not added again` : ''}.` });
      if (skipped.length > 0) warnings.push({ code: 'comments-skipped', message: `${skipped.length} comment${skipped.length === 1 ? ' was' : 's were'} not imported: ${[...new Set(skipped.map((s) => `${s.element} (${s.reason})`))].slice(0, 4).join('; ')}.` });
      return { leaves: refs, pageMap: identity, inPlace: true, changed: [...changed], warnings };
    }
    case 'import-form-data': {
      const imported = parseFormData(op.text, op.format, listFormFields(doc));
      if (Object.keys(imported.values).length === 0) throw invalidSelection(imported.skipped.length > 0 ? `none of the fields in the file are in this form (${imported.skipped.slice(0, 3).join(', ')}…)` : 'the file has no values');
      fillForm(doc, imported.values, warnings);
      if (imported.skipped.length > 0) warnings.push({ code: 'form-data-skipped', message: `Not in this form: ${imported.skipped.slice(0, 5).join(', ')}${imported.skipped.length > 5 ? ` and ${imported.skipped.length - 5} more` : ''}.` });
      return { leaves: refs, pageMap: identity, inPlace: true, changed: identity, warnings };
    }
    case 'set-protection': {
      const keys = ['print', 'modify', 'copy', 'annotate', 'fillForms', 'accessibility', 'assemble', 'printHighQuality'] as const;
      if (!op.permissions || keys.some((k) => typeof op.permissions[k] !== 'boolean') || !['aes256', 'aes128'].includes(op.strength)) throw invalidSelection('the protection settings are not valid');
      doc.catalog.set(PDFName.of('PaperwrightProtect'), doc.context.obj({ M: 'fresh', P: permissionBits(op.permissions), S: op.strength }));
      return { leaves: refs, pageMap: identity, inPlace: true, changed: [], warnings };
    }
    case 'clear-protection': {
      if (!doc.catalog.has(PDFName.of('PaperwrightProtect'))) throw invalidSelection('this document is not set to be password protected');
      doc.catalog.delete(PDFName.of('PaperwrightProtect'));
      return { leaves: refs, pageMap: identity, inPlace: true, changed: [], warnings };
    }
    case 'remove-watermarks': {
      if (!Array.isArray(op.ids) || op.ids.length === 0 || op.ids.length > 500 || op.ids.some((x) => typeof x !== 'string')) throw invalidSelection('choose at least one watermark');
      const done = removeWatermarks(doc, op.ids);
      warnings.push({ code: 'watermark-removed', message: `Removed ${done.removed} watermark drawing${done.removed === 1 ? '' : 's'} from ${done.pages.length} page${done.pages.length === 1 ? '' : 's'}.` });
      return { leaves: refs, pageMap: identity, inPlace: true, changed: done.pages, warnings };
    }
    case 'remove-objects': {
      if (!Number.isInteger(op.page) || op.page < 0 || op.page >= n) throw invalidSelection('that page does not exist');
      if (!Array.isArray(op.ids) || op.ids.length === 0 || op.ids.length > 500 || op.ids.some((x) => typeof x !== 'string')) throw invalidSelection('choose at least one object');
      if (!['selected', 'page', 'document'].includes(op.scope) || !['instance', 'all'].includes(op.forms)) throw invalidSelection('the removal settings are not valid');
      const done = removeMarks(doc, op.page, op.ids, op.scope, op.forms);
      const skipped = done.skipped > 0 ? ` ${done.skipped} matching object${done.skipped === 1 ? ' was' : 's were'} left because removing ${done.skipped === 1 ? 'it' : 'them'} could change other content.` : '';
      warnings.push({ code: 'watermark-removed', message: `Removed ${done.removed} object${done.removed === 1 ? '' : 's'} from ${done.pages.length} page${done.pages.length === 1 ? '' : 's'}.${skipped}` });
      return { leaves: refs, pageMap: identity, inPlace: true, changed: done.pages, warnings };
    }
    case 'flatten-form': {
      const n = flattenForm(doc);
      warnings.push({ code: 'form-flattened', message: `Flattened ${n} form field${n === 1 ? '' : 's'}.` });
      return { leaves: refs, pageMap: identity, inPlace: true, changed: identity, warnings };
    }
    case 'sanitize': {
      const chosen = { metadata: op.metadata, attachments: op.attachments, javascript: op.javascript, thumbnails: op.thumbnails, comments: op.comments, bookmarks: op.bookmarks, unusedResources: op.unusedResources === true };
      if (!Object.values(chosen).some(Boolean)) throw invalidSelection('choose what to remove');
      const removed = sanitizeDocument(doc, chosen);
      const total = Object.values(removed).reduce((a, b) => a + (b ?? 0), 0);
      if (total === 0) throw invalidSelection('none of the chosen kinds of hidden data is in this document');
      warnings.push({ code: 'sanitized', message: `Removed ${total} piece${total === 1 ? '' : 's'} of hidden data.` });
      return { leaves: refs, pageMap: identity, inPlace: true, changed: chosen.comments || chosen.thumbnails || chosen.unusedResources ? identity : [], warnings };
    }
    case 'print': {
      if (!op.action || typeof op.action !== 'object') throw invalidSelection('no print-production change was given');
      for (const message of applyPrintAction(doc, op.action)) warnings.push({ code: 'print', message });
      const act = op.action;
      const changed = 'pages' in act ? (act.pages === 'all' ? [...Array(doc.getPageCount()).keys()] : [...act.pages]) : [];
      // the media box of a touched page may legitimately change; the others must not
      const sizes: Array<{ width: number; height: number } | undefined> = identity.map((i) => (changed.includes(i) || !before[i] ? undefined : { width: before[i].width, height: before[i].height }));
      return { leaves: refs, pageMap: identity, inPlace: true, changed, sizes, warnings };
    }
    case 'colour': {
      const a = op.action;
      if (!a || typeof a !== 'object' || a.type !== 'rgb-to-cmyk' || !(a.profile instanceof Uint8Array)) throw invalidSelection('no colour conversion was given');
      const report = convertColours(doc, { ...a, jpx: await decodeJpxPictures(doc) });
      for (const message of report.messages) warnings.push({ code: report.complete ? 'colour' : 'colour-incomplete', message });
      if (a.setOutputIntent) for (const message of applyPrintAction(doc, { type: 'set-output-intent', standard: 'GTS_PDFX', profile: a.profile, identifier: a.identifier ?? 'CMYK output profile' })) warnings.push({ code: 'colour', message });
      return { leaves: refs, pageMap: identity, inPlace: true, changed: identity, warnings };
    }
    case 'attachment-add': {
      if (typeof op.name !== 'string' || !(op.bytes instanceof Uint8Array)) throw invalidSelection('no file was given to attach');
      const done = addAttachment(doc, { name: op.name, bytes: op.bytes, description: op.description, mime: op.mime, modified: op.modified, relationship: op.relationship });
      for (const message of done.messages) warnings.push({ code: 'attachment', message });
      return { leaves: refs, pageMap: identity, inPlace: true, changed: [], warnings };
    }
    case 'portfolio': {
      if (op.on) makePortfolio(doc, { view: op.view === 'tile' ? 'tile' : 'details', initial: op.initial });
      else endPortfolio(doc);
      return { leaves: refs, pageMap: identity, inPlace: true, changed: [], warnings };
    }
    case 'attachment-remove': {
      if (!Array.isArray(op.ids) || op.ids.length === 0) throw invalidSelection('no attachment was chosen');
      const done = removeAttachments(doc, op.ids);
      for (const message of done.messages) warnings.push({ code: 'attachment', message });
      return { leaves: refs, pageMap: identity, inPlace: true, changed: [], warnings };
    }
    case 'flatten-transparency': {
      if (!Number.isFinite(op.dpi) || op.dpi < 36 || op.dpi > 1200) throw invalidSelection('choose a resolution between 36 and 1200 dpi');
      if (!Array.isArray(op.rasters)) throw invalidSelection('the pictures of the flattened regions were not supplied');
      const wanted = op.pages === null ? null : normalizeSelection(op.pages, refs.length);
      const done = flattenTransparency(doc, { pages: wanted, dpi: op.dpi, rasters: op.rasters });
      for (const message of done.messages) warnings.push({ code: done.complete ? 'flattened' : 'flatten-incomplete', message });
      return { leaves: refs, pageMap: identity, inPlace: true, changed: done.changedPages, warnings };
    }
    case 'pdfa': {
      if (!op.action || typeof op.action !== 'object') throw invalidSelection('no PDF/A change was given');
      for (const message of applyPdfaAction(doc, op.action)) warnings.push({ code: 'pdfa', message });
      return { leaves: refs, pageMap: identity, inPlace: true, changed: [], warnings };
    }
    case 'prepare-pdfx': {
      for (const message of preparePdfx(doc, op)) warnings.push({ code: 'print', message });
      return { leaves: refs, pageMap: identity, inPlace: true, changed: [], warnings };
    }
    case 'accessibility': {
      if (!op.action || typeof op.action !== 'object') throw invalidSelection('no accessibility change was given');
      for (const message of applyAccessibilityFix(doc, op.action)) warnings.push({ code: 'accessibility', message });
      return { leaves: refs, pageMap: identity, inPlace: true, changed: [], warnings };
    }
    case 'optimize': {
      if (op.preset === 'custom' && presetDpi(op) === null) throw invalidSelection('choose a resolution between 36 and 1200 dpi');
      if (op.preset === 'custom' && presetQuality(op) === null) throw invalidSelection('choose a picture quality between 1 and 100');
      const report = await optimizeDocument(doc, op);
      const parts: string[] = [];
      if (report.merged > 0) parts.push(`${report.merged} duplicate picture${report.merged === 1 ? '' : 's'} merged`);
      if (report.downsampled > 0) parts.push(`${report.downsampled} picture${report.downsampled === 1 ? '' : 's'} reduced to ${report.targetDpi} dpi`);
      if (report.jpeg > 0) parts.push(`${report.jpeg} photo${report.jpeg === 1 ? '' : 's'} stored as JPEG at quality ${presetQuality(op)}`);
      if (report.recompressed > 0) parts.push(`${report.recompressed} stream${report.recompressed === 1 ? '' : 's'} recompressed`);
      warnings.push({ code: 'optimized', message: parts.length > 0 ? `${parts.join('; ')}.` : 'Nothing could be made smaller.' });
      for (const [why, n] of Object.entries(report.kept)) warnings.push({ code: 'optimize-kept', message: `Kept as they are: ${n} of ${why}.` });
      return { leaves: refs, pageMap: identity, inPlace: true, changed: report.downsampled + report.jpeg > 0 ? identity : [], warnings };
    }
    case 'redact': {
      if (!Array.isArray(op.areas) || op.areas.length === 0 || op.areas.length > 5000) throw invalidSelection('mark at least one area to redact');
      const changed: number[] = [];
      const seen = new Set<number>();
      let total = { glyphs: 0, images: 0, shapes: 0, annotations: 0 };
      const removedText: string[] = [];
      const fontCodes: Map<string, { name: string; chars: Map<number, string> }> = new Map();
      for (const entry of op.areas) {
        const i = (normalizeSelection([entry.page], n) as number[])[0] as number;
        if (seen.has(i)) throw invalidSelection('a page is listed twice');
        seen.add(i);
        const leaf = pages[i]?.node;
        if (!leaf) throw makeError('edit-failed');
        const outcome = await redactPage(doc, leaf, normalizeAngle(before[i]?.rotation ?? 0), { rects: entry.rects, color: op.color ?? { r: 0, g: 0, b: 0 } }, warnings);
        total = { glyphs: total.glyphs + outcome.glyphs, images: total.images + outcome.images, shapes: total.shapes + outcome.shapes, annotations: total.annotations + outcome.annotations };
        removedText.push(...outcome.removed);
        for (const [key, v] of outcome.fontCodes) {
          const have = fontCodes.get(key) ?? { name: v.name, chars: new Map<number, string>() };
          for (const [code, ch] of v.chars) have.chars.set(code, ch);
          fontCodes.set(key, have);
        }
        changed.push(i);
      }
      let residue = fontResidue(doc, fontCodes);
      if (residue.length > 0) {
        // empty the outlines and remove every other trace of the characters where the font allows it
        const scrubbed: string[] = [];
        residue = residue.filter((r) => {
          if (r.locked !== null) return true;
          const out = scrubFont(doc.context, { key: r.key, codes: r.codes, shown: r.shown });
          if (out.why !== null) return true;
          const left = [...r.codes].filter(([code, ch]) => r.must.has(code) && !out.handled.has(code) && ch.trim() !== '');
          if (left.length === 0) {
            scrubbed.push(r.font);
            return false;
          }
          r.characters = [...new Set(left.map(([, ch]) => ch))].join('');
          return true;
        });
        if (scrubbed.length > 0) warnings.push({ code: 'redact-font-scrubbed', message: `Emptied the outlines and removed the text mapping of the redacted characters in the embedded font${scrubbed.length === 1 ? '' : 's'} ${scrubbed.join(', ')}.` });
      }
      if (residue.length > 0) {
        const what = residue.map((r) => `${r.font} (${r.characters.length > 12 ? `${r.characters.slice(0, 12)}…` : r.characters})`).join(', ');
        if (!op.keepFontShapes) throw new PaperwrightError('edit-refused-font-residue', `Nothing was changed. The embedded font file${residue.length === 1 ? '' : 's'} ${what} would still hold the shapes of characters that appear nowhere else in the document, which shows what the removed text contained. Paperwright cannot rewrite font files`);
        warnings.push({ code: 'redact-font-outlines', message: `Kept on request: the embedded font file${residue.length === 1 ? '' : 's'} ${what} still hold${residue.length === 1 ? 's' : ''} the shapes (and text mapping) of characters that were in the removed text, but it does not say where or in what order they were used. This is a known residual risk.` });
      }
      pruneUnreachable(doc);
      const leaks = findLeaks(doc, secretsFrom(removedText));
      if (leaks.length > 0) throw invalidSelection(`the removed text is also in ${leaks.join(' and in ')}. Remove it there first (Hidden data…, or edit the comment or form field), then redact again`);
      warnings.push({ code: 'redacted', message: `Redacted ${seen.size} ${seen.size === 1 ? 'page' : 'pages'}: ${total.glyphs} characters, ${total.images} picture${total.images === 1 ? '' : 's'}, ${total.shapes} shape${total.shapes === 1 ? '' : 's'} and ${total.annotations} comment${total.annotations === 1 ? '' : 's'} removed.` });
      return { leaves: refs, pageMap: identity, inPlace: true, changed, warnings };
    }
    case 'stamp': {
      if (!Array.isArray(op.specs) || op.specs.length === 0 || op.specs.length > 12) throw invalidSelection('between 1 and 12 pieces of text can be added at once');
      op.specs.forEach(validateStamp);
      const selection = normalizeSelection(op.pages, n);
      for (const i of selection) if ((before[i]?.rotation ?? 0) % 90 !== 0) throw makeError('edit-refused-unsupported');
      const shared = { doc, fonts: new Map() };
      for (const spec of op.specs) {
        const font = await loadStampFont(shared, spec);
        for (const i of selection) {
          const leaf = pages[i]?.node;
          if (!leaf) throw makeError('edit-failed');
          stampPage(shared, font, leaf, normalizeAngle(before[i]?.rotation ?? 0), spec, i, n);
        }
      }
      return { leaves: refs, pageMap: identity, inPlace: true, changed: selection, warnings };
    }
    case 'delete': {
      const selection = new Set(normalizeSelection(op.pages, n));
      if (selection.size === n) throw invalidSelection('a document must keep at least one page');
      const keep = identity.filter((i) => !selection.has(i));
      return { leaves: keep.map((i) => refs[i] as PDFRef), pageMap: keep, warnings };
    }
    case 'extract': {
      const keep = normalizeSelection(op.pages, n);
      return { leaves: keep.map((i) => refs[i] as PDFRef), pageMap: keep, warnings };
    }
    case 'reorder':
    case 'move': {
      const order = op.kind === 'reorder' ? [...op.order] : moveOrder(n, op.pages, op.before);
      if (order.length !== n || new Set(order).size !== n || order.some((i) => !Number.isInteger(i) || i < 0 || i >= n)) {
        throw invalidSelection('the new page order is not a permutation of the pages');
      }
      return { leaves: order.map((i) => refs[i] as PDFRef), pageMap: order, warnings };
    }
    case 'duplicate': {
      const selection = new Set(normalizeSelection(op.pages, n));
      const leaves: PDFRef[] = [];
      const pageMap: number[] = [];
      identity.forEach((i) => {
        leaves.push(refs[i] as PDFRef);
        pageMap.push(i);
        if (selection.has(i)) {
          leaves.push(duplicateLeaf(doc, refs[i] as PDFRef, warnings));
          pageMap.push(-1);
        }
      });
      return { leaves, pageMap, warnings };
    }
    case 'insert-blank': {
      if (!Number.isInteger(op.count) || op.count < 1 || op.count > 1000) throw invalidSelection('between 1 and 1000 blank pages can be inserted at once');
      if (!Number.isInteger(op.at) || op.at < 0 || op.at > n) throw invalidSelection('the insertion position is not valid');
      let width: number;
      let height: number;
      let rotate = 0;
      if (op.size) {
        ({ width, height } = op.size);
        if (!(width >= 3 && height >= 3 && width <= 14400 && height <= 14400)) throw invalidSelection('the page size is not valid');
      } else {
        const ref = before[Math.max(0, Math.min(n - 1, op.at === 0 ? 0 : op.at - 1))] as PageSnapshot;
        ({ width, height } = ref);
        rotate = ref.rotation;
      }
      const blanks = Array.from({ length: op.count }, () => createBlankLeaf(doc, width, height, rotate));
      const leaves = [...refs.slice(0, op.at), ...blanks, ...refs.slice(op.at)];
      const pageMap = [...identity.slice(0, op.at), ...blanks.map(() => -1), ...identity.slice(op.at)];
      return { leaves, pageMap, warnings };
    }
    case 'insert-pages': {
      if (!Number.isInteger(op.at) || op.at < 0 || op.at > n) throw invalidSelection('the insertion position is not valid');
      const { doc: source } = await loadForEdit(op.source);
      const sourceCount = source.getPageCount();
      const selection = op.sourcePages ? normalizeSelection(op.sourcePages, sourceCount) : Array.from({ length: sourceCount }, (_, i) => i);
      const copied = copyPagesInto(doc, source, selection);
      warnings.push(...copied.warnings);
      const leaves = [...refs.slice(0, op.at), ...copied.refs, ...refs.slice(op.at)];
      const pageMap = [...identity.slice(0, op.at), ...copied.refs.map(() => -1), ...identity.slice(op.at)];
      return { leaves, pageMap, warnings };
    }
    case 'replace-pages': {
      const targets = [...new Set(normalizeSelection(op.pages, n))].sort((a, b) => a - b);
      const { doc: source } = await loadForEdit(op.source);
      const sourceSizes = snapshotPages(source);
      const chosen = op.sourcePages ? normalizeSelection(op.sourcePages, sourceSizes.length) : sourceSizes.map((_, i) => i);
      // the document keeps its own bookmarks, which now lead to the new pages; those of the source would only repeat them
      source.catalog.delete(N('Outlines'));
      const copied = copyPagesInto(doc, source, chosen);
      warnings.push(...copied.warnings);
      const replacement = new Map<number, number>(); // old page -> index in `copied.refs`
      targets.slice(0, copied.refs.length).forEach((page, i) => replacement.set(page, i));
      redirectDestinations(doc, new Map([...replacement].map(([page, i]) => [refKey(refs[page] as PDFRef), copied.refs[i] as PDFRef])));
      if (op.keepAnnotations) for (const [page, i] of replacement) carryAnnotations(doc, refs[page] as PDFRef, copied.refs[i] as PDFRef);
      const dropped = new Set(targets.slice(copied.refs.length));
      const last = targets[Math.min(targets.length, copied.refs.length) - 1] as number;
      const extra = copied.refs.slice(targets.length);
      const out: Array<{ ref: PDFRef; old: number; from: number }> = [];
      identity.forEach((i) => {
        if (dropped.has(i)) return;
        const from = replacement.get(i);
        out.push(from === undefined ? { ref: refs[i] as PDFRef, old: i, from: -1 } : { ref: copied.refs[from] as PDFRef, old: i, from });
        if (i === last) extra.forEach((ref, k) => out.push({ ref, old: -1, from: targets.length + k }));
      });
      const shape = out.map((o) => (o.from >= 0 ? sourceSizes[chosen[o.from] as number] : before[o.old]) as PageSnapshot);
      return {
        leaves: out.map((o) => o.ref),
        // a replaced page keeps its place (its label, and where the reader is) but looks different
        pageMap: out.map((o) => o.old),
        changed: out.flatMap((o, i) => (o.from >= 0 && o.old >= 0 ? [i] : [])),
        rotations: shape.map((s) => normalizeAngle(s.rotation)),
        sizes: shape.map((s) => ({ width: s.width, height: s.height })),
        warnings,
      };
    }
  }
}

function formatBytes(n: number): string {
  return n < 1024 ? `${n} bytes` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(2)} MB`;
}

/**
 * Applies one operation. Throws a classified PaperwrightError (document
 * unchanged) when the document may not be edited, the selection is invalid,
 * or the result fails validation.
 */
export async function applyOperation(bytes: Uint8Array, op: EditOperation, options: EditOptions = {}): Promise<EditResult> {
  const progress = (label: string, fraction: number): void => {
    try {
      options.onProgress?.({ label, fraction });
    } catch {
      /* a broken progress listener must never fail an edit */
    }
  };
  progress('Reading the document', 0.05);
  const { doc } = await loadForEdit(bytes);
  progress('Applying the change', 0.3);
  try {
    materializeInheritedAttributes(doc);
    const labelsBefore = capturePageLabels(doc);
    const oldKeys = pageRefKeys(doc);
    const before = snapshotPages(doc);

    const xfaWarnings: EditWarning[] = [];
    const refused = prepareXfa(doc, op, xfaWarnings);
    if (refused) throw new PaperwrightError('edit-refused-unsupported', refused);

    const planned = await plan(doc, op, before);
    planned.warnings.push(...xfaWarnings);
    if (!planned.inPlace) rebuildPageTree(doc, planned.leaves);

    const newKeys = new Set(planned.leaves.map(refKey));
    const removed: RefSet = new Set(oldKeys.filter((k) => !newKeys.has(k)));
    const warnings = planned.warnings;
    progress('Updating bookmarks, links and tags', 0.5);
    if (removed.size > 0) {
      fixDestinations(doc, removed);
      pruneFormFields(doc);
      // Tags are pruned to the remaining pages, not discarded; only a tree this code cannot reason about is removed (and reported).
      const tags = repairStructureTree(doc, removed);
      clearDeadStructureLinks(doc, tags);
      if (tags.state === 'removed') {
        warnings.push({
          code: 'tags-removed',
          message: `The document’s accessibility tags (logical structure) were removed because ${tags.reason ?? 'pages were deleted'}.`,
        });
      }
    }
    if (!planned.inPlace) remapPageLabels(doc, labelsBefore, planned.pageMap);
    pruneUnreachable(doc);
    await renumberIfSparse(doc);

    progress('Saving the result', 0.65);
    const now = options.now ?? new Date();
    doc.setModificationDate(now);
    touchXmpModifyDate(doc, now);
    refreshFileIdentifier(doc);
    // A file written for an older PDF version keeps it: no object streams (a PDF 1.5 feature) and the same header, so that
    // an edit does not turn a PDF 1.4 file into one that needs a newer reader (PDF/A-1 files are PDF 1.4).
    const sourceVersion = /^%PDF-(1\.\d)/.exec(new TextDecoder('latin1').decode(bytes.subarray(0, 16)))?.[1];
    const legacy = sourceVersion !== undefined && sourceVersion < '1.5';
    let out = await doc.save({ useObjectStreams: !legacy, addDefaultPage: false, updateFieldAppearances: false });
    if (sourceVersion !== undefined && sourceVersion < '1.7' && new TextDecoder('latin1').decode(out.subarray(0, 8)) === '%PDF-1.7') {
      out = out.slice();
      out.set(new TextEncoder().encode(`%PDF-${sourceVersion}`), 0);
    }
    if (op.kind === 'optimize') {
      // safe fallback: a result that is not smaller is not offered, and the document stays as it is
      if (out.length >= bytes.length) throw invalidSelection('this file is already as small as these settings can make it');
      const pct = Math.round((1 - out.length / bytes.length) * 100);
      warnings.unshift({ code: 'optimize-size', message: `File size: ${formatBytes(bytes.length)} → ${formatBytes(out.length)} (${pct} % smaller).` });
    }

    const expectation: Expectation = {
      pageCount: planned.leaves.length,
      rotations: planned.rotations ?? planned.pageMap.map((old) => (old >= 0 ? normalizeAngle(before[old]?.rotation ?? 0) : undefined)),
      sizes: planned.sizes ?? planned.pageMap.map((old) => (old >= 0 ? { width: before[old]?.width ?? 0, height: before[old]?.height ?? 0 } : undefined)),
      ...(planned.crops ? { crops: planned.crops } : {}),
    };
    progress('Checking the result', 0.85);
    await validateEditedDocument(out, expectation);
    progress('Done', 1);
    const changedPages = planned.changed ?? [];
    return { bytes: out, pageCount: planned.leaves.length, pageMap: planned.pageMap, changedPages, description: describeOperation(op), warnings };
  } catch (error) {
    if (error instanceof PaperwrightError) throw error;
    throw makeError('edit-failed', error);
  }
}

// ---------------------------------------------------------------------------
// Whole-document operations built on the above
// ---------------------------------------------------------------------------

export interface MergeInput {
  name: string;
  bytes: Uint8Array;
  /** Pages of this document to include (0-based); all if omitted. */
  pages?: number[];
}

/**
 * Merges documents in order. The first document is the base and keeps its own
 * bookmarks, labels and form; later documents contribute pages (and their form
 * fields).
 */
export async function mergeDocuments(inputs: readonly MergeInput[], options: EditOptions = {}): Promise<EditResult> {
  const [first, ...rest] = inputs;
  if (!first) throw invalidSelection('no documents were selected');
  const warnings: EditWarning[] = [];
  const addWarnings = (list: readonly EditWarning[]): void => {
    for (const w of list) if (!warnings.some((x) => x.code === w.code)) warnings.push(w);
  };
  let bytes = first.bytes;
  let pageMap: number[];
  if (first.pages) {
    const step = await applyOperation(first.bytes, { kind: 'extract', pages: first.pages }, options);
    bytes = step.bytes;
    pageMap = step.pageMap;
    addWarnings(step.warnings);
  } else {
    const count = (await loadForEdit(first.bytes)).doc.getPageCount();
    pageMap = Array.from({ length: count }, (_, i) => i);
  }
  for (const input of rest) {
    const step = await applyOperation(
      bytes,
      { kind: 'insert-pages', at: pageMap.length, source: input.bytes, ...(input.pages ? { sourcePages: input.pages } : {}) },
      options,
    );
    bytes = step.bytes;
    pageMap = [...pageMap, ...step.pageMap.slice(pageMap.length).map(() => -1)];
    addWarnings(step.warnings);
  }
  const finalCount = (await loadForEdit(bytes)).doc.getPageCount();
  await validateEditedDocument(bytes, { pageCount: finalCount });
  return { bytes, pageCount: finalCount, pageMap, changedPages: [], description: `Merge ${plural(inputs.length, 'document')}`, warnings };
}

export interface SplitPart {
  /** 0-based pages of the source in this part. */
  pages: number[];
  bytes: Uint8Array;
  warnings: EditWarning[];
}

/** Splits into one document per page group. Groups must not be empty; they may overlap. */
export async function splitDocument(bytes: Uint8Array, groups: readonly number[][], options: EditOptions = {}): Promise<SplitPart[]> {
  if (groups.length === 0) throw invalidSelection('no page ranges were given');
  const pageCount = (await loadForEdit(bytes)).doc.getPageCount();
  const parts: SplitPart[] = [];
  for (const group of groups) {
    const pages = normalizeSelection(group, pageCount);
    const result = await applyOperation(bytes, { kind: 'extract', pages }, options);
    parts.push({ pages, bytes: result.bytes, warnings: result.warnings });
  }
  return parts;
}

/** Page groups of at most `size` consecutive pages. */
export function everyNPages(pageCount: number, size: number): number[][] {
  if (!Number.isInteger(size) || size < 1) throw invalidSelection('the group size must be at least 1');
  const groups: number[][] = [];
  for (let start = 0; start < pageCount; start += size) {
    groups.push(Array.from({ length: Math.min(size, pageCount - start) }, (_, i) => start + i));
  }
  return groups;
}

/**
 * Parses a page-range string such as "1-3, 5, 8-" (1-based, inclusive; an open
 * end means the last page) into 0-based indices in the order written.
 */
export function parsePageRanges(text: string, pageCount: number): number[] {
  const out: number[] = [];
  const parts = text.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
  if (parts.length === 0) throw invalidSelection('no pages were entered');
  for (const part of parts) {
    const m = /^(\d+)?\s*(-)?\s*(\d+)?$/.exec(part);
    if (!m || (m[1] === undefined && m[3] === undefined)) throw invalidSelection(`"${part}" is not a page or a range`);
    const from = m[1] !== undefined ? Number(m[1]) : 1;
    const to = m[2] === undefined ? from : m[3] !== undefined ? Number(m[3]) : pageCount;
    if (from < 1 || to < 1 || from > pageCount || to > pageCount) throw invalidSelection(`"${part}" is outside the document (1-${pageCount})`);
    if (from > to) throw invalidSelection(`"${part}" is a backwards range`);
    for (let p = from; p <= to; p++) out.push(p - 1);
  }
  return out;
}

