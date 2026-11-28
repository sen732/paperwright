import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { PaperwrightApi } from '../../shared/ipc';
import { getBrowserPdfEngine } from '../pdf/pdfjs-browser';
import { DocumentStore } from '../state/document-store';
import { openFiles, readBrowserFiles, type OpenFileInput } from '../state/open-files';
import { ViewRegistry } from '../state/view-registry';
import { InfoPanel } from './InfoPanel';
import { TabBar } from './TabBar';
import { Toolbar } from './Toolbar';

declare global {
  interface Window {
    /** Present only inside Electron (exposed by the preload script). */
    paperwright?: PaperwrightApi;
  }
}

function hasFiles(event: DragEvent | React.DragEvent): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes('Files');
}

export function App() {
  const store = useMemo(() => new DocumentStore(), []);
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const pageParentRef = useRef<HTMLDivElement>(null);
  const thumbParentRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const registryRef = useRef<ViewRegistry | null>(null);
  const [, bump] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [showInfo, setShowInfo] = useState(false);
  const [showThumbs, setShowThumbs] = useState(true);

  // Create the registry once the host elements exist.
  useEffect(() => {
    const pageParent = pageParentRef.current;
    const thumbParent = thumbParentRef.current;
    if (!pageParent || !thumbParent) return;
    const registry = new ViewRegistry(pageParent, thumbParent);
    registryRef.current = registry;
    const unsubscribe = registry.subscribe(() => bump((n) => n + 1));
    registry.sync(store.getSnapshot());
    return () => {
      unsubscribe();
      registry.destroyAll();
      registryRef.current = null;
      void store.closeAll();
    };
  }, [store]);

  useEffect(() => {
    registryRef.current?.sync(snapshot);
  }, [snapshot]);

  const openInput = useCallback(
    async (files: OpenFileInput[]) => {
      if (files.length > 0) await openFiles(getBrowserPdfEngine(), store, files);
    },
    [store],
  );

  const handleOpen = useCallback(async () => {
    const api = window.paperwright;
    if (api) {
      const result = await api.openPdfFiles();
      if (result.canceled) return;
      const good: OpenFileInput[] = [];
      const problems: string[] = [];
      for (const file of result.files) {
        if (file.ok) good.push({ name: file.name, data: file.data });
        else problems.push(`${file.name}: ${file.message}`);
      }
      await openInput(good);
      if (problems.length > 0) store.setNotice(problems.join('\n'));
    } else {
      fileInputRef.current?.click(); // plain-browser fallback (development and tests)
    }
  }, [openInput, store]);

  const handleDrop = useCallback(
    async (event: React.DragEvent) => {
      event.preventDefault();
      setDragging(false);
      const files = Array.from(event.dataTransfer.files);
      if (files.length > 0) await openInput(await readBrowserFiles(files));
    },
    [openInput],
  );

  // Keyboard shortcuts.
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (!(event.ctrlKey || event.metaKey)) return;
      const view = registryRef.current?.viewFor(store.getSnapshot().activeId) ?? null;
      switch (event.key) {
        case 'o':
          event.preventDefault();
          void handleOpen();
          break;
        case 'w': {
          const id = store.getSnapshot().activeId;
          if (id) {
            event.preventDefault();
            void store.close(id);
          }
          break;
        }
        case '=':
        case '+':
          if (view) {
            event.preventDefault();
            view.viewer.zoomIn();
          }
          break;
        case '-':
          if (view) {
            event.preventDefault();
            view.viewer.zoomOut();
          }
          break;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [handleOpen, store]);

  const registry = registryRef.current;
  const activeId = snapshot.activeId;
  const view = registry?.viewFor(activeId) ?? null;
  const viewerState = registry?.stateFor(activeId) ?? null;
  const activeDoc = snapshot.documents.find((d) => d.id === activeId) ?? null;

  return (
    <div
      className="pw-app"
      onDragOver={(event) => {
        if (hasFiles(event)) {
          event.preventDefault();
          setDragging(true);
        }
      }}
      onDragLeave={(event) => {
        if (event.currentTarget === event.target) setDragging(false);
      }}
      onDrop={(event) => void handleDrop(event)}
    >
      <Toolbar
        hasDocument={view !== null}
        state={viewerState}
        showThumbs={showThumbs}
        showInfo={showInfo}
        onOpen={() => void handleOpen()}
        onZoomIn={() => view?.viewer.zoomIn()}
        onZoomOut={() => view?.viewer.zoomOut()}
        onFitWidth={() => view?.viewer.fitWidth()}
        onFitPage={() => view?.viewer.fitPage()}
        onRotate={(direction) => view?.viewer.rotate(direction)}
        onPrevious={() => view?.viewer.previousPage()}
        onNext={() => view?.viewer.nextPage()}
        onGoTo={(page) => view?.viewer.goToPage(page)}
        onToggleThumbs={() => setShowThumbs((v) => !v)}
        onToggleInfo={() => setShowInfo((v) => !v)}
      />
      <TabBar
        documents={snapshot.documents}
        activeId={activeId}
        onSelect={(id) => store.activate(id)}
        onClose={(id) => void store.close(id)}
      />
      {snapshot.notice && (
        <div className="pw-notice" role="alert">
          <pre>{snapshot.notice}</pre>
          <button type="button" onClick={() => store.setNotice(null)} aria-label="Dismiss message">
            ×
          </button>
        </div>
      )}
      <div className="pw-body">
        <aside className="pw-sidebar" hidden={!showThumbs || snapshot.documents.length === 0}>
          <div ref={thumbParentRef} className="pw-thumb-parent" />
        </aside>
        <main className="pw-main">
          <div ref={pageParentRef} className="pw-page-parent" />
          {snapshot.documents.length === 0 && (
            <div className="pw-empty">
              <h1>Paperwright</h1>
              <p>Open a PDF, or drop one anywhere in this window.</p>
              <button type="button" onClick={() => void handleOpen()}>
                Open PDF…
              </button>
            </div>
          )}
          {viewerState?.error && (
            <div className="pw-notice" role="alert">
              <pre>{viewerState.error}</pre>
            </div>
          )}
        </main>
        {showInfo && activeDoc && <InfoPanel document={activeDoc} />}
      </div>
      {dragging && <div className="pw-drop-overlay">Drop PDF files to open</div>}
      <input
        ref={fileInputRef}
        className="pw-file-input"
        type="file"
        accept="application/pdf,.pdf"
        multiple
        hidden
        data-testid="file-input"
        onChange={async (event) => {
          const files = Array.from(event.target.files ?? []);
          event.target.value = '';
          if (files.length > 0) await openInput(await readBrowserFiles(files));
        }}
      />
    </div>
  );
}
