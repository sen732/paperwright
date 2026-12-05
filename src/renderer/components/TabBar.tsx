import type { OpenDocument } from '../state/document-store';

export interface TabBarProps {
  documents: readonly OpenDocument[];
  activeId: string | null;
  onSelect(id: string): void;
  onClose(id: string): void;
}

export function TabBar({ documents, activeId, onSelect, onClose }: TabBarProps) {
  if (documents.length === 0) return null;
  return (
    <div className="pw-tabs" role="tablist" aria-label="Open documents">
      {documents.map((doc) => (
        <div key={doc.id} className={doc.id === activeId ? 'pw-tab is-active' : 'pw-tab'}>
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
