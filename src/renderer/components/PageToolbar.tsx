import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { ShortcutChoices } from '../../shared/shortcuts';
import { commandsOf, labelled, type Command } from './commands';
import { ToolsPanel } from './ToolsPanel';
import { OverflowBar, type BarGroup, type BarItem } from './OverflowBar';
import { STANDARD_STAMPS, type AnnotationKind, type NewFieldType } from '../../engine/edit';
import { FIELD_TYPES } from './FormDialogs';
import { isShapeTool, type AnnotationTool } from '../viewer/annotation-layer';

export const REDACT_TOOL = { label: 'Redact area', hint: 'Drag a box over text, pictures or shapes to mark them for permanent removal' };
export const ANNOTATION_TOOLS: Array<{ kind: AnnotationKind; label: string; hint: string }> = [
  { kind: 'highlight', label: 'Highlight', hint: 'Drag across text to highlight it' },
  { kind: 'underline', label: 'Underline', hint: 'Drag across text to underline it' },
  { kind: 'strikeout', label: 'Strikethrough', hint: 'Drag across text to strike it through' },
  { kind: 'squiggly', label: 'Squiggly', hint: 'Drag across text to mark it with a wavy underline' },
  { kind: 'note', label: 'Note', hint: 'Click where the sticky note goes, then type the comment' },
  { kind: 'freetext', label: 'Text box', hint: 'Drag a box and type text into it' },
  { kind: 'callout', label: 'Callout', hint: 'Drag from what you want to point at to where the text should go, then type' },
  { kind: 'square', label: 'Rectangle', hint: 'Drag to draw a rectangle' },
  { kind: 'circle', label: 'Ellipse', hint: 'Drag to draw an ellipse' },
  { kind: 'line', label: 'Line', hint: 'Drag to draw a line' },
  { kind: 'arrow', label: 'Arrow', hint: 'Drag to draw an arrow' },
  { kind: 'ink', label: 'Draw', hint: 'Draw freehand with the pointer' },
];
export const ANNOTATION_COLORS: Array<{ name: string; value: { r: number; g: number; b: number } }> = [
  { name: 'Yellow', value: { r: 1, g: 0.9, b: 0 } },
  { name: 'Red', value: { r: 0.85, g: 0.05, b: 0.05 } },
  { name: 'Green', value: { r: 0.1, g: 0.65, b: 0.2 } },
  { name: 'Blue', value: { r: 0.1, g: 0.3, b: 0.9 } },
  { name: 'Orange', value: { r: 1, g: 0.55, b: 0 } },
  { name: 'Purple', value: { r: 0.5, g: 0.15, b: 0.7 } },
  { name: 'Black', value: { r: 0, g: 0, b: 0 } },
];

export interface PageToolbarProps {
  enabled: boolean;
  /** Why editing is unavailable, shown as a tooltip and banner. */
  readOnlyReason: string | null;
  hasSelection: boolean;
  selectionLabel: string;
  canUndo: boolean;
  canRedo: boolean;
  undoLabel: string | null;
  redoLabel: string | null;
  dirty: boolean;
  busy: boolean;
  keepBackup: boolean;
  onKeepBackup(on: boolean): void;
  onUndo(): void;
  onRedo(): void;
  onSave(): void;
  onSaveAs(): void;
  onRotate(degrees: 90 | -90 | 180): void;
  onDelete(): void;
  onDuplicate(): void;
  onInsertBlank(): void;
  onInsertFromFile(): void;
  onReplacePages(): void;
  onExtract(): void;
  onMove(direction: 'up' | 'down'): void;
  onMerge(): void;
  onSplit(): void;
  onCrop(): void;
  onLinks(): void;
  onAddPicture(): void;
  onBackground(): void;
  onPageLabels(): void;
  onDestinations(): void;
  onResize(): void;
  onHeaderFooter(): void;
  onPageNumbers(): void;
  onWatermark(): void;
  onRemoveWatermark(): void;
  removingWatermark: boolean;
  onReplaceText(): void;
  editingText: boolean;
  onToggleEditText(): void;
  addingText: boolean;
  onToggleAddText(): void;
  editingObjects: boolean;
  onToggleEditObjects(): void;
  commentBar: boolean;
  onToggleCommentBar(): void;
  annotTool: AnnotationTool | null;
  onAnnotTool(tool: AnnotationTool | null): void;
  onShapes(): void;
  onAddLink(): void;
  /** The chosen stamp: a standard stamp's name, 'custom', 'picture', or '' for none. */
  stampChoice: string;
  stampArmed: string;
  onStampChoice(choice: string): void;
  fieldType: NewFieldType | null;
  onFieldType(type: NewFieldType | null): void;
  onFields(): void;
  onFormData(): void;
  protectedWithPassword: boolean;
  /** Why the protection cannot be changed (the document was opened with the password for reading), or null. */
  protectionLocked: string | null;
  onProtect(): void;
  onUnprotect(): void;
  fillingForm: boolean;
  onToggleFillForm(): void;
  onFlattenForm(): void;
  redactionCount: number;
  onMarkSearch(): void;
  onApplyRedactions(): void;
  onClearRedactions(): void;
  onHiddenData(): void;
  onOptimize(): void;
  onAccessibility(): void;
  onPreflight(): void;
  onPdfa(): void;
  onColour(): void;
  onTransparency(): void;
  onAttachments(): void;
  onOcr(): void;
  onConvert(): void;
  onCompare(): void;
  onBatch(): void;
  measuring: boolean;
  onMeasure(): void;
  annotColor: string;
  onAnnotColor(name: string): void;
  annotOpacity: number;
  onAnnotOpacity(opacity: number): void;
  onShowComments(): void;
  onFlattenComments(): void;
  /** Why signing is not possible right now (for example the document is password protected), or null. */
  signLocked: string | null;
  hasDocument: boolean;
  onSignInvisible(): void;
  onSignatures(): void;
  signatureCount: number;
  /** The shortcuts the reader changed. */
  shortcuts: ShortcutChoices;
  /** Receives the current commands of both toolbars (also while the second one is hidden). */
  commandsRef: { current: Command[] };
  /** Where the Tools panel goes while it is shown. */
  toolsHost: HTMLElement | null;
  onCloseTools(): void;
}

export function PageToolbar(p: PageToolbarProps) {
  const off = !p.enabled || p.busy;
  const noPages = off || !p.hasSelection;
  const it = (key: string, node: ReactNode): BarItem => ({ key, node });
  // Most used first: whatever does not fit the window moves, from the end, into "More…".
  const pageGroups: BarGroup[] = [
    {
      label: 'File',
      items: [
        it('save', (
          <button type="button" disabled={!p.enabled || p.busy || !p.dirty} onClick={p.onSave} title="Save">
            Save
          </button>
        )),
        it('save-as', (
          <button type="button" disabled={!p.enabled || p.busy} onClick={p.onSaveAs} title="Save As">
            Save As…
          </button>
        )),
        it('undo', (
          <button type="button" disabled={!p.canUndo || p.busy} onClick={p.onUndo} title={p.undoLabel ? `Undo ${p.undoLabel}` : 'Undo'}>
            Undo
          </button>
        )),
        it('redo', (
          <button type="button" disabled={!p.canRedo || p.busy} onClick={p.onRedo} title={p.redoLabel ? `Redo ${p.redoLabel}` : 'Redo'}>
            Redo
          </button>
        )),
      ],
    },
    {
      label: 'Edit content',
      items: [
        it('edit-text', (
          <button type="button" disabled={off} aria-pressed={p.editingText} onClick={p.onToggleEditText} title="Click text on the page to change it">
            Edit text
          </button>
        )),
        it('add-text', (
          <button type="button" disabled={off || !p.editingText} aria-pressed={p.addingText} onClick={p.onToggleAddText} title="Click an empty place on the page to type a new line of text there (Edit text must be on)">
            Add text
          </button>
        )),
        it('comment', (
          <button type="button" disabled={!p.enabled} aria-pressed={p.commentBar} onClick={p.onToggleCommentBar} title="Show the comment and mark-up tools">
            Comment
          </button>
        )),
        it('edit-objects', (
          <button type="button" disabled={off} aria-pressed={p.editingObjects} onClick={p.onToggleEditObjects} title="Click a picture or shape to move, resize, replace or delete it">
            Edit objects
          </button>
        )),
        it('shapes', (
          <button type="button" disabled={off} aria-pressed={isShapeTool(p.annotTool)} onClick={p.onShapes} title="Draw rectangles, ellipses, lines, arrows and freehand strokes into the page (not as comments)">
            Shapes
          </button>
        )),
        it('add-link', (
          <button type="button" disabled={off} aria-pressed={p.annotTool === 'link'} onClick={p.onAddLink} title="Make text open a web address or a page: select the text first, or press this and drag across it">
            Add link
          </button>
        )),
        it('replace-text', (
          <button type="button" disabled={off} onClick={p.onReplaceText} title="Find text and replace it everywhere in the document">
            Replace text…
          </button>
        )),
      ],
    },
    {
      label: 'Pages',
      items: [
        it('selection', (
          <span className="pw-selection-label" aria-live="polite" title={p.readOnlyReason ?? undefined}>
            {p.selectionLabel}
          </span>
        )),
        it('rotate-ccw', (
          <button type="button" disabled={noPages} onClick={() => p.onRotate(-90)} title="Rotate selected pages counter-clockwise (saved in the file)">
            Rotate ⟲
          </button>
        )),
        it('rotate-cw', (
          <button type="button" disabled={noPages} onClick={() => p.onRotate(90)} title="Rotate selected pages clockwise (saved in the file)">
            Rotate ⟳
          </button>
        )),
        it('delete', (
          <button type="button" disabled={noPages} onClick={p.onDelete} title="Delete selected pages (Delete)">
            Delete
          </button>
        )),
        it('duplicate', (
          <button type="button" disabled={noPages} onClick={p.onDuplicate} title="Duplicate selected pages">
            Duplicate
          </button>
        )),
        it('move-up', (
          <button type="button" disabled={noPages} onClick={() => p.onMove('up')} title="Move selected pages up">
            Move up
          </button>
        )),
        it('move-down', (
          <button type="button" disabled={noPages} onClick={() => p.onMove('down')} title="Move selected pages down">
            Move down
          </button>
        )),
      ],
    },
    {
      label: 'Insert and export',
      items: [
        it('insert-blank', (
          <button type="button" disabled={off} onClick={p.onInsertBlank} title="Insert a blank page after the selection">
            Insert blank
          </button>
        )),
        it('insert-file', (
          <button type="button" disabled={off} onClick={p.onInsertFromFile} title="Insert the pages of another PDF after the selection">
            Insert from file…
          </button>
        )),
        it('replace-pages', (
          <button type="button" disabled={noPages} onClick={p.onReplacePages} title="Put pages of another PDF in the place of the selected pages">
            Replace pages…
          </button>
        )),
        it('extract', (
          <button type="button" disabled={noPages} onClick={p.onExtract} title="Save selected pages as a new PDF">
            Extract…
          </button>
        )),
        it('split', (
          <button type="button" disabled={!p.enabled || p.busy} onClick={p.onSplit} title="Split this PDF into several files">
            Split…
          </button>
        )),
        it('merge', (
          <button type="button" disabled={p.busy} onClick={p.onMerge} title="Merge PDFs into one new file">
            Merge…
          </button>
        )),
      ],
    },
    {
      label: 'Add text to pages',
      items: [
        it('header-footer', (
          <button type="button" disabled={off} onClick={p.onHeaderFooter} title="Add a header or footer, with page numbers, the date or Bates numbers">
            Header &amp; footer…
          </button>
        )),
        it('page-numbers', (
          <button type="button" disabled={off} onClick={p.onPageNumbers} title="Number the pages">
            Page numbers…
          </button>
        )),
        it('watermark', (
          <button type="button" disabled={off} onClick={p.onWatermark} title="Add a text watermark">
            Watermark…
          </button>
        )),
        it('remove-watermark', (
          <button type="button" disabled={off} aria-pressed={p.removingWatermark} onClick={p.onRemoveWatermark} title="Click a watermark on the page to select it and remove it from the page content">
            Remove watermark
          </button>
        )),
      ],
    },
    {
      label: 'Page setup',
      items: [
        it('crop', (
          <button type="button" disabled={off} onClick={p.onCrop} title="Crop pages by margins (the content stays in the file)">
            Crop…
          </button>
        )),
        it('links', (
          <button type="button" disabled={off} onClick={p.onLinks} title="Add, change or remove the web and page links on the current page">
            Links…
          </button>
        )),
        it('destinations', (
          <button type="button" disabled={off} onClick={p.onDestinations} title="Add, change or remove the named places in this document that links and bookmarks can open">
            Destinations…
          </button>
        )),
        it('page-labels', (
          <button type="button" disabled={off} onClick={p.onPageLabels} title="Set the names readers show for pages, such as i, ii, iii or A-1">
            Page labels…
          </button>
        )),
        it('add-picture', (
          <button type="button" disabled={off} onClick={p.onAddPicture} title="Put a PNG or JPEG picture on the current page">
            Add picture…
          </button>
        )),
        it('background', (
          <button type="button" disabled={off} onClick={p.onBackground} title="Give pages a colour or picture background">
            Background…
          </button>
        )),
        it('resize', (
          <button type="button" disabled={off} onClick={p.onResize} title="Change the page size, scaling the content or not">
            Resize…
          </button>
        )),
      ],
    },
    {
      label: 'Digital signatures',
      items: [
        it('sign', (
          <button type="button" disabled={!p.enabled || p.busy || p.signLocked !== null} aria-pressed={p.annotTool === 'sign'} onClick={() => p.onAnnotTool(p.annotTool === 'sign' ? null : 'sign')} title={p.signLocked ?? 'Drag a box on the page where a digital signature goes, then sign with your certificate'}>
            Sign…
          </button>
        )),
        it('sign-invisible', (
          <button type="button" disabled={!p.hasDocument || p.busy || p.signLocked !== null} onClick={p.onSignInvisible} title={p.signLocked ?? 'Sign the document with your certificate without a visible mark on the page'}>
            Sign invisibly…
          </button>
        )),
        it('signatures', (
          <button type="button" disabled={!p.hasDocument} onClick={p.onSignatures} title="See the digital signatures of this document and whether they hold, and choose which certificates you trust">
            Signatures{p.signatureCount > 0 ? ` (${p.signatureCount})` : ''}…
          </button>
        )),
      ],
    },
    {
      label: 'Saving',
      items: [
        it('keep-backup', (
          <label className="pw-check" title="When saving over an existing file, keep the previous version next to it as a .bak file">
            <input type="checkbox" checked={p.keepBackup} onChange={(e) => p.onKeepBackup(e.target.checked)} /> Keep backup
          </label>
        )),
      ],
    },
  ];

  const commentGroups: BarGroup[] = [
    {
      label: 'Mark-up tools',
      items: [
        ...ANNOTATION_TOOLS.map((t) =>
          it(`tool-${t.kind}`, (
            <button type="button" disabled={off} aria-pressed={p.annotTool === t.kind} onClick={() => p.onAnnotTool(p.annotTool === t.kind ? null : t.kind)} title={t.hint}>
              {t.label}
            </button>
          )),
        ),
        it('stamp', (
          <select aria-label="Stamp" data-armed={p.stampArmed} value={p.stampChoice} onChange={(e) => p.onStampChoice(e.target.value)} disabled={off} title="Choose a stamp, then click or drag on the page where it goes">
            <option value="">Stamp…</option>
            {Object.entries(STANDARD_STAMPS).map(([name, wording]) => (
              <option key={name} value={name}>
                {wording}
              </option>
            ))}
            <option value="custom">Custom text…</option>
            <option value="picture">Picture…</option>
          </select>
        )),
        it('colour', (
          <select aria-label="Comment colour" value={p.annotColor} onChange={(e) => p.onAnnotColor(e.target.value)} disabled={off}>
            {ANNOTATION_COLORS.map((c) => (
              <option key={c.name} value={c.name}>
                {c.name}
              </option>
            ))}
          </select>
        )),
        it('opacity', (
          <select aria-label="Comment opacity" value={String(p.annotOpacity)} onChange={(e) => p.onAnnotOpacity(Number(e.target.value))} disabled={off}>
            {[1, 0.75, 0.5, 0.25].map((o) => (
              <option key={o} value={String(o)}>
                {Math.round(o * 100)}%
              </option>
            ))}
          </select>
        )),
        it('comments', (
          <button type="button" disabled={!p.enabled} onClick={p.onShowComments} title="Show the list of comments">
            Comments
          </button>
        )),
      ],
    },
    {
      label: 'Forms',
      items: [
        it('fill-form', (
          <button type="button" disabled={off} aria-pressed={p.fillingForm} onClick={p.onToggleFillForm} title="Fill in the form fields of this document">
            Fill form
          </button>
        )),
        it('add-field', (
          <select aria-label="Add field" value={p.fieldType ?? ''} disabled={off} onChange={(e) => p.onFieldType((e.target.value || null) as NewFieldType | null)} title="Choose a kind of field, then drag a box on the page where it goes">
            <option value="">Add field…</option>
            {FIELD_TYPES.map((f) => (
              <option key={f.type} value={f.type}>
                {f.label}
              </option>
            ))}
          </select>
        )),
        it('fields', (
          <button type="button" disabled={off} onClick={p.onFields} title="Change the properties of the fields, delete them or set the tab order">
            Fields…
          </button>
        )),
        it('form-data', (
          <button type="button" disabled={!p.enabled} onClick={p.onFormData} title="Save the form's values to a file, or fill the form from a data file">
            Form data…
          </button>
        )),
        it('flatten-form', (
          <button type="button" disabled={off} onClick={p.onFlattenForm} title="Draw the form fields into the pages and remove the form">
            Flatten form
          </button>
        )),
      ],
    },
    {
      label: 'Redaction',
      items: [
        it('redact', (
          <button type="button" disabled={off} aria-pressed={p.annotTool === 'redact'} onClick={() => p.onAnnotTool(p.annotTool === 'redact' ? null : 'redact')} title={REDACT_TOOL.hint}>
            {REDACT_TOOL.label}
          </button>
        )),
        it('mark-text', (
          <button type="button" disabled={off} onClick={p.onMarkSearch} title="Find text and mark every match for redaction">
            Mark text…
          </button>
        )),
        it('apply-redactions', (
          <button type="button" disabled={off || p.redactionCount === 0} onClick={p.onApplyRedactions} title="Permanently remove everything under the marked areas. This cannot be undone after the document is saved.">
            Apply redactions ({p.redactionCount})
          </button>
        )),
        it('clear-marks', (
          <button type="button" disabled={p.redactionCount === 0} onClick={p.onClearRedactions} title="Remove the marks without changing the document">
            Clear marks
          </button>
        )),
        it('hidden-data', (
          <button type="button" disabled={off} onClick={p.onHiddenData} title="See and remove hidden information: metadata, attachments, scripts, thumbnails, comments, bookmarks">
            Hidden data…
          </button>
        )),
      ],
    },
    {
      label: 'Document tools',
      items: [
        it('measure', (
          <button type="button" disabled={off} aria-pressed={p.measuring} onClick={p.onMeasure} title="Measure distances, perimeters and areas on the page, calibrate the scale to a known length, and keep the measurements in the PDF as standard measurement annotations.">
            Measure
          </button>
        )),
        it('batch', (
          <button type="button" onClick={p.onBatch} title="Apply one workflow (Bates numbering with continuous numbers across files, rotate, remove hidden data, flatten, reduce size) to many PDFs. Originals are never changed; results are saved as new files.">
            Batch…
          </button>
        )),
        it('attachments', (
          <button type="button" disabled={off} onClick={p.onAttachments} title="See the files attached to this PDF, save them out, attach new files or remove them. Attachments are never opened or run.">
            Attachments…
          </button>
        )),
        it('compare', (
          <button type="button" disabled={off} onClick={p.onCompare} title="Compare this document with another open document: changed words, typefaces, sizes, positions, pictures, shapes and pages, with the two pages side by side and a report you can save. Everything is compared on this computer.">
            Compare…
          </button>
        )),
        it('convert', (
          <button type="button" onClick={p.onConvert} title="Convert this PDF to Word, Excel, PowerPoint, text or pictures, or make PDFs from pictures, text and office documents. Everything is converted on this computer.">
            Convert…
          </button>
        )),
        it('ocr', (
          <button type="button" disabled={off} onClick={p.onOcr} title="Make scanned pages searchable: reads them with a recognition engine on this computer and adds the words as invisible text. Nothing is sent anywhere and the pages look the same.">
            Recognize text…
          </button>
        )),
        it('preflight', (
          <button type="button" disabled={off} onClick={p.onPreflight} title="Check fonts, page boxes and bleed, colour, output intents, transparency and picture resolution for print; add bleed, printer marks and an output intent. Inspection only: this is not a PDF/X or PDF/A conformance test.">
            Preflight…
          </button>
        )),
        it('pdfa', (
          <button type="button" disabled={off} onClick={p.onPdfa} title="Check the file against PDF/A requirements and prepare it: metadata, file identifier, annotation flags, forbidden actions, output intent. Inspection only: this is not a PDF/A conformance test.">
            PDF/A…
          </button>
        )),
        it('colour-cmyk', (
          <button type="button" disabled={off} onClick={p.onColour} title="Convert the document's RGB colours to CMYK through an ICC profile you choose. Shows what can and cannot be converted before it changes anything.">
            Colour to CMYK…
          </button>
        )),
        it('flatten-transparency', (
          <button type="button" disabled={off} onClick={p.onTransparency} title="Replace transparent painting (opacity, blend modes, soft masks) by pictures of how it looks, keeping everything else. Shows what was found before it changes anything.">
            Flatten transparency…
          </button>
        )),
        it('accessibility', (
          <button type="button" disabled={off} onClick={p.onAccessibility} title="Check tags, reading order, language, title, picture descriptions, tables and form fields; fix what can be fixed safely. Automated checks only: this is not a PDF/UA conformance test.">
            Accessibility…
          </button>
        )),
        it('optimize', (
          <button type="button" disabled={off} onClick={p.onOptimize} title="Make the file smaller: merge identical pictures, recompress, and optionally reduce picture resolution. Shows the size before you decide.">
            Optimize…
          </button>
        )),
      ],
    },
    {
      label: 'Protect and flatten',
      items: [
        it('protect', (
          <button type="button" disabled={off || p.protectionLocked !== null} onClick={p.onProtect} title={p.protectionLocked ?? 'Save this document with a password to open it and permissions that limit printing, copying and changing'}>
            Protect…
          </button>
        )),
        ...(p.protectedWithPassword
          ? [
              it('unprotect', (
                <button type="button" disabled={off || p.protectionLocked !== null} onClick={p.onUnprotect} title={p.protectionLocked ?? 'Save this document without a password'}>
                  Remove password
                </button>
              )),
            ]
          : []),
        it('flatten-comments', (
          <button type="button" disabled={off} onClick={p.onFlattenComments} title="Draw all comments and marks into the pages so they can no longer be changed or removed">
            Flatten comments
          </button>
        )),
      ],
    },
  ];

  const allGroups = [...pageGroups, ...commentGroups];
  p.commandsRef.current = commandsOf(allGroups);
  return (
    <>
      {p.toolsHost && createPortal(<ToolsPanel groups={allGroups} choices={p.shortcuts} onClose={p.onCloseTools} />, p.toolsHost)}
      <OverflowBar label="Page editing toolbar" className="pw-pagebar" groups={labelled(pageGroups, p.shortcuts)} />
      {p.commentBar && <OverflowBar label="Comment and mark-up tools" className="pw-pagebar pw-commentbar" testId="comment-bar" groups={labelled(commentGroups, p.shortcuts)} />}
    </>
  );
}
