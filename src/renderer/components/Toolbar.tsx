import { useEffect, useState } from 'react';
import { formatZoomPercent } from '../../shared/zoom';
import type { ViewerState } from '../viewer/document-viewer';

export interface ToolbarProps {
  hasDocument: boolean;
  state: ViewerState | null;
  showThumbs: boolean;
  showInfo: boolean;
  onOpen(): void;
  onZoomIn(): void;
  onZoomOut(): void;
  onFitWidth(): void;
  onFitPage(): void;
  onRotate(direction: 'cw' | 'ccw'): void;
  onPrevious(): void;
  onNext(): void;
  onGoTo(page: number): void;
  onToggleThumbs(): void;
  onToggleInfo(): void;
}

export function Toolbar(props: ToolbarProps) {
  const { hasDocument, state } = props;
  const [pageText, setPageText] = useState('1');

  useEffect(() => {
    if (state) setPageText(String(state.currentPage));
  }, [state?.currentPage]);

  const disabled = !hasDocument;
  return (
    <div className="pw-toolbar" role="toolbar" aria-label="Viewer toolbar">
      <div className="pw-group">
        <button type="button" onClick={props.onOpen} title="Open PDF (Ctrl+O)">
          Open
        </button>
      </div>
      <div className="pw-group" role="group" aria-label="Navigation">
        <button type="button" disabled={disabled} onClick={props.onPrevious} title="Previous page">
          ‹
        </button>
        <input
          className="pw-page-input"
          aria-label="Page number"
          inputMode="numeric"
          disabled={disabled}
          value={pageText}
          onChange={(event) => setPageText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') props.onGoTo(Number(pageText));
          }}
        />
        <span className="pw-page-total" aria-label="Total pages">
          / {state?.numPages ?? 0}
        </span>
        <button type="button" disabled={disabled} onClick={props.onNext} title="Next page">
          ›
        </button>
      </div>
      <div className="pw-group" role="group" aria-label="Zoom">
        <button type="button" disabled={disabled} onClick={props.onZoomOut} title="Zoom out (Ctrl+-)">
          −
        </button>
        <span className="pw-zoom-label" aria-label="Zoom level">
          {state ? formatZoomPercent(state.scale) : '—'}
        </span>
        <button type="button" disabled={disabled} onClick={props.onZoomIn} title="Zoom in (Ctrl++)">
          +
        </button>
        <button
          type="button"
          disabled={disabled}
          aria-pressed={state?.zoomMode === 'fit-width'}
          onClick={props.onFitWidth}
        >
          Fit width
        </button>
        <button
          type="button"
          disabled={disabled}
          aria-pressed={state?.zoomMode === 'fit-page'}
          onClick={props.onFitPage}
        >
          Fit page
        </button>
      </div>
      <div className="pw-group" role="group" aria-label="Rotate view">
        <button type="button" disabled={disabled} onClick={() => props.onRotate('ccw')} title="Rotate view counter-clockwise">
          ⟲
        </button>
        <button type="button" disabled={disabled} onClick={() => props.onRotate('cw')} title="Rotate view clockwise">
          ⟳
        </button>
      </div>
      <div className="pw-group pw-group-end" role="group" aria-label="Panels">
        <button type="button" aria-pressed={props.showThumbs} onClick={props.onToggleThumbs}>
          Thumbnails
        </button>
        <button type="button" disabled={disabled} aria-pressed={props.showInfo} onClick={props.onToggleInfo}>
          Info
        </button>
      </div>
    </div>
  );
}
