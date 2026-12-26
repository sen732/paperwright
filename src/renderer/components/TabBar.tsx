import { useEffect, useRef } from 'react';
import type { OpenDocument } from '../state/document-store';
import { PAGE_DRAG_TYPE } from '../viewer/thumbnails';

/** How long dragged pages must rest on a tab before its document comes to the front. */
const OPEN_AFTER_MS = 500;

export interface TabBarProps {
  documents: readonly OpenDocument[];
  activeId: string | null;
  onSelect(id: string): void;
  onClose(id: string): void;
}

export function TabBar({ documents, activeId, onSelect, onClose }: TabBarProps) {
  const waiting = useRef<{ id: string; timer: ReturnType<typeof setTimeout> } | null>(null);
  const stop = (): void => {
    if (waiting.current) clearTimeout(waiting.current.timer);
    waiting.current = null;
  };
  useEffect(() => stop, []);
  if (documents.length === 0) return null;
  return (
    <div className="pw-tabs" role="tablist" aria-label="Open documents">
      {documents.map((doc) => (
        <div
          key={doc.id}
          className={doc.id === activeId ? 'pw-tab is-active' : 'pw-tab'}
          onDragOver={(event) => {
            // pages dragged onto another document's tab: that document comes to the front, and they can be dropped among its pages
            if (!event.dataTransfer.types.includes(PAGE_DRAG_TYPE) || doc.id === activeId || waiting.current?.id === doc.id) return;
            stop();
            waiting.current = {
              id: doc.id,
              timer: setTimeout(() => {
                waiting.current = null;
                onSelect(doc.id);
              }, OPEN_AFTER_MS),
            };
          }}
          onDragLeave={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) stop();
          }}
          onDrop={stop}
        >
          <button
            type="button"
            role="tab"
            aria-selected={doc.id === activeId}
            title={doc.editState?.dirty ? `${doc.name} (unsaved changes)` : doc.name}
            onClick={() => onSelect(doc.id)}
          >
            {doc.name}
            {doc.editState?.dirty ? (
              <span className="pw-dirty" role="img" aria-label="unsaved changes" data-testid="dirty-indicator">
                {' '}●
              </span>
            ) : null}
          </button>
          <button
            type="button"
            className="pw-tab-close"
            aria-label={`Close ${doc.name}`}
            onClick={() => onClose(doc.id)}
          >
            ×
          </button>
        </div>
      ))}
    </div>
  );
}
