import { useEffect, useState } from 'react';
import { defaultEditRunner, type AnnotationInfo } from '../../engine/edit';
import { fileButton } from './file-button';

const LABEL: Record<string, string> = {
  Highlight: 'Highlight',
  Underline: 'Underline',
  StrikeOut: 'Strikethrough',
  Squiggly: 'Squiggly underline',
  Text: 'Note',
  FreeText: 'Text box',
  Square: 'Rectangle',
  Circle: 'Ellipse',
  Line: 'Line',
  Ink: 'Drawing',
  Stamp: 'Stamp',
};

function formatDate(pdfDate: string): string {
  const m = /^D:(\d{4})(\d\d)(\d\d)(\d\d)?(\d\d)?/.exec(pdfDate);
  return m ? `${m[1]}-${m[2]}-${m[3]}${m[4] ? ` ${m[4]}:${m[5] ?? '00'}` : ''}` : '';
}

export interface CommentsPanelProps {
  docId: string;
  /** Changes whenever the document's content changes, so the list is read again. */
  documentKey: string;
  getBytes(): Uint8Array | null;
  editable: boolean;
  busy: boolean;
  author: string;
  onAuthor(name: string): void;
  onGoTo(page: number): void;
  onChange(page: number, id: string, contents: string): void;
  onDelete(page: number, id: string): void;
  onFlatten(): void;
  /** The comments as an XFDF file's text, and how many were written / could not be. */
  onExport(): Promise<{ xml: string; exported: number; skipped: number }>;
  /** Adds the comments of an XFDF file. */
  onImport(text: string): void;
}

export function CommentsPanel(props: CommentsPanelProps) {
  const [items, setItems] = useState<AnnotationInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    const bytes = props.getBytes();
    if (!bytes) return undefined;
    let live = true;
    defaultEditRunner()
      .listAnnotations(bytes)
      .then(
        (list) => {
          if (!live) return;
          setError(null);
          setItems(list);
        },
        (e: unknown) => live && setError(e instanceof Error ? e.message : 'The comments could not be read.'),
      );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.docId, props.documentKey]);

  return (
    <div className="pw-comments" data-testid="comments-panel">
      <label className="pw-comments-author">
        Your name
        <input aria-label="Your name" value={props.author} onChange={(e) => props.onAuthor(e.target.value)} maxLength={100} />
      </label>
      {error && <p className="pw-error">{error}</p>}
      {items && items.length === 0 && <p className="pw-hint">No comments yet. Choose a tool in the Comment group and mark the page.</p>}
      <ul className="pw-comment-list">
        {(items ?? []).map((a) => (
          <li key={a.id} className="pw-comment" data-id={a.id}>
            <button type="button" className="pw-comment-head" onClick={() => props.onGoTo(a.page + 1)} title="Go to this comment">
              <span
                className="pw-comment-swatch"
                style={{ background: a.color ? `rgb(${Math.round(a.color.r * 255)}, ${Math.round(a.color.g * 255)}, ${Math.round(a.color.b * 255)})` : '#999' }}
              />
              <strong>{LABEL[a.subtype] ?? a.subtype}</strong> · page {a.page + 1}
              {a.author ? ` · ${a.author}` : ''}
              {a.date ? ` · ${formatDate(a.date)}` : ''}
            </button>
            {editing === a.id ? (
              <div>
                <textarea aria-label="Comment text" value={draft} onChange={(e) => setDraft(e.target.value)} rows={3} />
                <div className="pw-comment-actions">
                  <button
                    type="button"
                    onClick={() => {
                      props.onChange(a.page, a.id, draft);
                      setEditing(null);
                    }}
                  >
                    Save
                  </button>
                  <button type="button" onClick={() => setEditing(null)}>
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              <>
                {a.contents && <p className="pw-comment-text">{a.contents}</p>}
                <div className="pw-comment-actions">
                  <button
                    type="button"
                    disabled={!props.editable || props.busy || !a.editable}
                    onClick={() => {
                      setDraft(a.contents);
                      setEditing(a.id);
                    }}
                  >
                    Edit
                  </button>
                  <button type="button" disabled={!props.editable || props.busy || !a.editable} onClick={() => props.onDelete(a.page, a.id)}>
                    Delete
                  </button>
                </div>
              </>
            )}
          </li>
        ))}
      </ul>
      <div className="pw-comment-actions" data-testid="comments-xfdf">
        <button
          type="button"
          disabled={props.busy || !items || items.length === 0}
          title="Save the comments as an XFDF file that other PDF software can read"
          onClick={() =>
            void props.onExport().then(
              (r) => {
                const url = URL.createObjectURL(new Blob([r.xml], { type: 'application/vnd.adobe.xfdf' }));
                const a = document.createElement('a');
                a.href = url;
                a.download = 'comments.xfdf';
                a.click();
                setTimeout(() => URL.revokeObjectURL(url), 1000);
                setNote(`${r.exported} comment${r.exported === 1 ? '' : 's'} saved${r.skipped ? `; ${r.skipped} of a kind that cannot be saved as XFDF here were left out` : ''}.`);
              },
              () => setError('The comments could not be exported.'),
            )
          }
        >
          Export comments…
        </button>
        <label className="pw-file-button" title="Add the comments of an XFDF file" {...fileButton(!props.editable || props.busy)}>
          <span>Import comments…</span>
          <input
            type="file"
            aria-label="Comments file"
            accept=".xfdf,.xml"
            disabled={!props.editable || props.busy}
            hidden
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (!file) return;
              if (file.size > 16 * 1024 * 1024) return setError('That file is too large.');
              void file.text().then((t) => (setError(null), setNote(null), props.onImport(t)));
            }}
          />
        </label>
      </div>
      {note && <p className="pw-hint" role="status">{note}</p>}
      {items && items.length > 0 && (
        <button type="button" disabled={!props.editable || props.busy} onClick={props.onFlatten} title="Draw all comments into the pages and remove them as comments">
          Flatten all comments
        </button>
      )}
    </div>
  );
}
