/**
 * The bar shown while removing a watermark by clicking it: what is selected, how far the removal should reach, whether a
 * shared drawing group changes in one place or everywhere, the live preview switch and the Remove button. The automatic
 * search is one button away, but nothing is searched until the reader asks for it.
 */

import type { RefObject } from 'react';
import type { FormReach, MarkInfo, MarkMatches, MarkScope } from '../../engine/edit';
import { MARK_KIND_TEXT, type PickSelection } from '../viewer/watermark-pick-layer';

export interface WatermarkPickPanelProps {
  selection: PickSelection | null;
  /** Counts for the selection; null while they are being worked out. */
  matches: MarkMatches | null;
  scope: MarkScope;
  onScope(scope: MarkScope): void;
  reach: FormReach;
  onReach(reach: FormReach): void;
  preview: boolean;
  onPreview(on: boolean): void;
  /** Where the preview is drawn: in the panel, never over the page. */
  previewRef: RefObject<HTMLCanvasElement | null>;
  /** Why the chosen removal cannot be done (worked out by trying it for the preview). */
  problem: string | null;
  /** The view is turned, so the page cannot be pointed at. */
  rotated: boolean;
  busy: boolean;
  onRemove(): void;
  onClear(): void;
  onFindAutomatically(): void;
  onDone(): void;
}

/** Opaque, upright and not marked by the file: ordinary page content, as far as can be told. */
const looksOrdinary = (m: MarkInfo): boolean => !m.marked && m.opacity >= 0.95 && Math.abs(m.angle) < 1 && m.kind !== 'annotation' && m.kind !== 'form';

const REMOVE_LABEL: Record<MarkScope, string> = { selected: 'Remove selected', page: 'Remove matching on this page', document: 'Remove matching in document' };

export function WatermarkPickPanel(p: WatermarkPickPanelProps) {
  const sel = p.selection;
  const marks = sel?.marks ?? [];
  const blocked = marks.filter((m) => !m.removable);
  const insideOrGroup = marks.some((m) => m.depth > 0 || m.kind === 'form');
  const shared = insideOrGroup && (p.matches?.instances ?? 0) > 1;
  const count = (n: number | undefined): string => (n === undefined ? '…' : String(n));
  return (
    <section className="pw-wm-panel" role="region" aria-label="Remove watermark" data-testid="wm-pick-panel">
      <div className="pw-wm-panel-head">
        <strong>Remove watermark</strong>
        <span className="pw-hint">
          {p.rotated
            ? 'Turn the view back upright to point at objects on the page.'
            : sel
              ? 'Shift+click to add or take away objects. Esc clears the selection.'
              : 'Point at the watermark on the page and click it. Its outline shows what will be selected.'}
        </span>
        <span className="pw-wm-panel-spacer" />
        <button type="button" onClick={p.onFindAutomatically} disabled={p.busy}>
          Find watermarks automatically…
        </button>
        <button type="button" onClick={p.onDone}>
          Done
        </button>
      </div>
      {sel && (
        <div className="pw-wm-panel-body">
          <ul className="pw-wm-selected-list" aria-label="Selected objects">
            {marks.map((m) => (
              <li key={m.id} data-mark-id={m.id}>
                <strong>{MARK_KIND_TEXT[m.kind]}</strong> “{m.label.length > 60 ? `${m.label.slice(0, 60)}…` : m.label}”
                <span className="pw-hint">
                  {' '}
                  page {sel.page}
                  {m.opacity < 1 ? `, ${Math.round(m.opacity * 100)}% opaque` : ''}
                  {Math.abs(m.angle) >= 1 ? `, turned ${Math.round(m.angle)}°` : ''}
                  {m.depth > 0 ? ', inside a drawing group' : ''}
                  {m.marked ? ', marked as a watermark in the file' : ''}
                </span>
                {!m.removable && <p className="pw-error">Cannot be removed: {m.reason}.</p>}
                {m.removable && m.note && <p className="pw-hint">{m.note}</p>}
                {m.removable && looksOrdinary(m) && (
                  <p className="pw-hint" data-testid="wm-ordinary">
                    This does not look like a watermark (opaque, upright {m.kind === 'text' ? 'text' : m.kind === 'shape' ? 'shape' : 'picture'}). It is only selected; nothing changes unless you press Remove.
                  </p>
                )}
              </li>
            ))}
          </ul>
          <fieldset className="pw-wm-scope" disabled={p.busy}>
            <legend>Remove</legend>
            <label>
              <input type="radio" name="wm-scope" checked={p.scope === 'selected'} onChange={() => p.onScope('selected')} /> Selected ({marks.length})
            </label>
            <label>
              <input type="radio" name="wm-scope" checked={p.scope === 'page'} onChange={() => p.onScope('page')} /> Matching on this page ({count(p.matches?.onPage)})
            </label>
            <label>
              <input type="radio" name="wm-scope" checked={p.scope === 'document'} onChange={() => p.onScope('document')} /> Matching in the whole document ({count(p.matches?.inDocument)}
              {p.matches ? ` on ${p.matches.documentPages} page${p.matches.documentPages === 1 ? '' : 's'}` : ''})
            </label>
            {p.matches && p.matches.unremovable > 0 && p.scope !== 'selected' && <span className="pw-hint"> {p.matches.unremovable} match{p.matches.unremovable === 1 ? '' : 'es'} cannot be removed safely and will be left.</span>}
          </fieldset>
          {shared && p.scope !== 'document' && (
            <fieldset className="pw-wm-scope" disabled={p.busy}>
              <legend>This drawing group is drawn in {p.matches?.instances} places</legend>
              <label>
                <input type="radio" name="wm-reach" checked={p.reach === 'instance'} onChange={() => p.onReach('instance')} /> Only where I clicked
              </label>
              <label>
                <input type="radio" name="wm-reach" checked={p.reach === 'all'} onChange={() => p.onReach('all')} /> Everywhere it is drawn
              </label>
            </fieldset>
          )}
          <div className="pw-wm-panel-actions">
            <label>
              <input type="checkbox" checked={p.preview} onChange={(e) => p.onPreview(e.target.checked)} /> Show preview of the result
            </label>
            <button type="button" onClick={p.onClear} disabled={p.busy}>
              Clear selection
            </button>
            <button type="button" className="pw-primary" onClick={p.onRemove} disabled={p.busy || blocked.length > 0 || p.problem !== null}>
              {REMOVE_LABEL[p.scope]}
            </button>
          </div>
          {p.problem && <p className="pw-error" role="status">{p.problem}</p>}
          {p.preview && !p.problem && (
            <figure className="pw-wm-preview-box">
              <canvas ref={p.previewRef} data-testid="wm-live-preview" aria-label={`Preview of page ${sel.page} after the removal`} />
              <figcaption className="pw-hint">Preview of page {sel.page} after the removal. The document is not changed until you press {REMOVE_LABEL[p.scope]}.</figcaption>
            </figure>
          )}
        </div>
      )}
    </section>
  );
}
