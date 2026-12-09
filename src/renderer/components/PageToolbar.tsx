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
  onExtract(): void;
  onMove(direction: 'up' | 'down'): void;
  onMerge(): void;
  onSplit(): void;
  onCrop(): void;
  onResize(): void;
  onHeaderFooter(): void;
  onPageNumbers(): void;
  onWatermark(): void;
  onReplaceText(): void;
  editingText: boolean;
  onToggleEditText(): void;
  addingText: boolean;
  onToggleAddText(): void;
  editingObjects: boolean;
  onToggleEditObjects(): void;
}

export function PageToolbar(p: PageToolbarProps) {
  const off = !p.enabled || p.busy;
  const noPages = off || !p.hasSelection;
  return (
    <div className="pw-toolbar pw-pagebar" role="toolbar" aria-label="Page editing toolbar">
      <div className="pw-group" role="group" aria-label="File">
        <button type="button" disabled={!p.enabled || p.busy || !p.dirty} onClick={p.onSave} title="Save (Ctrl+S)">
          Save
        </button>
        <button type="button" disabled={!p.enabled || p.busy} onClick={p.onSaveAs} title="Save As (Ctrl+Shift+S)">
          Save As…
        </button>
        <label className="pw-check" title="When saving over an existing file, keep the previous version next to it as a .bak file">
          <input type="checkbox" checked={p.keepBackup} onChange={(e) => p.onKeepBackup(e.target.checked)} /> Keep backup
        </label>
        <button type="button" disabled={!p.canUndo || p.busy} onClick={p.onUndo} title={p.undoLabel ? `Undo ${p.undoLabel} (Ctrl+Z)` : 'Undo (Ctrl+Z)'}>
          Undo
        </button>
        <button type="button" disabled={!p.canRedo || p.busy} onClick={p.onRedo} title={p.redoLabel ? `Redo ${p.redoLabel} (Ctrl+Y)` : 'Redo (Ctrl+Y)'}>
          Redo
        </button>
      </div>
      <div className="pw-group" role="group" aria-label="Pages" title={p.readOnlyReason ?? undefined}>
        <span className="pw-selection-label" aria-live="polite">{p.selectionLabel}</span>
        <button type="button" disabled={noPages} onClick={() => p.onRotate(-90)} title="Rotate selected pages counter-clockwise (saved in the file)">
          Rotate ⟲
        </button>
        <button type="button" disabled={noPages} onClick={() => p.onRotate(90)} title="Rotate selected pages clockwise (saved in the file)">
          Rotate ⟳
        </button>
        <button type="button" disabled={noPages} onClick={p.onDelete} title="Delete selected pages (Delete)">
          Delete
        </button>
        <button type="button" disabled={noPages} onClick={p.onDuplicate} title="Duplicate selected pages">
          Duplicate
        </button>
        <button type="button" disabled={noPages} onClick={() => p.onMove('up')} title="Move selected pages up">
          Move up
        </button>
        <button type="button" disabled={noPages} onClick={() => p.onMove('down')} title="Move selected pages down">
          Move down
        </button>
      </div>
      <div className="pw-group" role="group" aria-label="Page setup">
        <button type="button" disabled={off} onClick={p.onCrop} title="Crop pages by margins (the content stays in the file)">
          Crop…
        </button>
        <button type="button" disabled={off} onClick={p.onResize} title="Change the page size, scaling the content or not">
          Resize…
        </button>
      </div>
      <div className="pw-group" role="group" aria-label="Add text to pages">
        <button type="button" disabled={off} onClick={p.onHeaderFooter} title="Add a header or footer, with page numbers, the date or Bates numbers">
          Header &amp; footer…
        </button>
        <button type="button" disabled={off} onClick={p.onPageNumbers} title="Number the pages">
          Page numbers…
        </button>
        <button type="button" disabled={off} onClick={p.onWatermark} title="Add a text watermark">
          Watermark…
        </button>
      </div>
      <div className="pw-group" role="group" aria-label="Edit content">
        <button type="button" disabled={off} aria-pressed={p.editingText} onClick={p.onToggleEditText} title="Click text on the page to change it">
          Edit text
        </button>
        <button type="button" disabled={off} onClick={p.onReplaceText} title="Find text and replace it everywhere in the document">
          Replace text…
        </button>
        <button type="button" disabled={off || !p.editingText} aria-pressed={p.addingText} onClick={p.onToggleAddText} title="Click an empty place on the page to type a new line of text there (Edit text must be on)">
          Add text
        </button>
        <button type="button" disabled={off} aria-pressed={p.editingObjects} onClick={p.onToggleEditObjects} title="Click a picture or shape to move, resize, replace or delete it">
          Edit objects
        </button>
      </div>
      <div className="pw-group" role="group" aria-label="Insert and export">
        <button type="button" disabled={off} onClick={p.onInsertBlank} title="Insert a blank page after the selection">
          Insert blank
        </button>
        <button type="button" disabled={off} onClick={p.onInsertFromFile} title="Insert the pages of another PDF after the selection">
          Insert from file…
        </button>
        <button type="button" disabled={noPages} onClick={p.onExtract} title="Save selected pages as a new PDF">
          Extract…
        </button>
        <button type="button" disabled={!p.enabled || p.busy} onClick={p.onSplit} title="Split this PDF into several files">
          Split…
        </button>
        <button type="button" disabled={p.busy} onClick={p.onMerge} title="Merge PDFs into one new file">
          Merge…
        </button>
      </div>
    </div>
  );
}
