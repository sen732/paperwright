import { useEffect, useState } from 'react';
import { withShortcut } from './commands';
import { formatZoomPercent } from '../../shared/zoom';
import type { ShortcutChoices } from '../../shared/shortcuts';
import type { ViewerState } from '../viewer/document-viewer';

export interface ToolbarProps {
  hasDocument: boolean;
  /** The page's label when the file names its pages (i, ii, A-1 …). */
  pageLabel?: string | null;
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
  onRecent(): void;
  onPrint(): void;
  onPreferences(): void;
  showTools: boolean;
  onToggleTools(): void;
  /** The shortcuts the reader changed. */
  shortcuts: ShortcutChoices;
  /** One line about the recovery copy of the active document (null: nothing to say). */
  recoveryStatus: string | null;
}

export function Toolbar(props: ToolbarProps) {
  const { hasDocument, state } = props;
  const [pageText, setPageText] = useState('1');

  useEffect(() => {
    if (state) setPageText(String(state.currentPage));
  }, [state?.currentPage]);

  const disabled = !hasDocument;
  const hint = (text: string, id: string): string => withShortcut(text, id, props.shortcuts);
  return (
    <div className="pw-toolbar" role="toolbar" aria-label="Viewer toolbar">
      <div className="pw-group">
        <button type="button" onClick={props.onOpen} title={hint('Open PDF', 'open')}>
          Open
        </button>
        <button type="button" onClick={props.onRecent} title="Recent documents">
          Recent…
        </button>
        <button type="button" disabled={disabled} onClick={props.onPrint} title={hint('Print', 'print')}>
          Print…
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
        {props.pageLabel ? (
          <span className="pw-page-label" data-testid="page-label" title="This page's label in the file">
            ({props.pageLabel})
          </span>
        ) : null}
        <button type="button" disabled={disabled} onClick={props.onNext} title="Next page">
          ›
        </button>
      </div>
      <div className="pw-group" role="group" aria-label="Zoom">
        <button type="button" disabled={disabled} onClick={props.onZoomOut} title={hint('Zoom out', 'zoom-out')}>
          −
        </button>
        <span className="pw-zoom-label" aria-label="Zoom level">
          {state ? formatZoomPercent(state.scale) : '—'}
        </span>
        <button type="button" disabled={disabled} onClick={props.onZoomIn} title={hint('Zoom in', 'zoom-in')}>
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
      {props.recoveryStatus && (
        <span className="pw-recovery-status" role="status" data-testid="recovery-status" title={props.recoveryStatus}>
          {props.recoveryStatus}
        </span>
      )}
      <div className="pw-group pw-group-end" role="group" aria-label="Panels">
        <button type="button" aria-pressed={props.showThumbs} onClick={props.onToggleThumbs}>
          Thumbnails
        </button>
        <button type="button" disabled={disabled} aria-pressed={props.showInfo} onClick={props.onToggleInfo}>
          Info
        </button>
        <button type="button" aria-pressed={props.showTools} onClick={props.onToggleTools} title="Show every tool in a list at the right">
          Tools
        </button>
        <button type="button" onClick={props.onPreferences} title="Preferences">
          Preferences…
        </button>
      </div>
    </div>
  );
}
