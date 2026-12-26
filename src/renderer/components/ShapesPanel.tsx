import { useState } from 'react';
import { normalizeUri, type LinkInput } from '../../engine/edit';
import type { ShapeTool } from '../viewer/annotation-layer';
import { Dialog } from './Dialog';

export interface ShapeStyle {
  /** Colours as #rrggbb. */
  line: string;
  fill: string | null;
  width: number;
  opacity: number;
}

export function colourOf(hex: string): { r: number; g: number; b: number } {
  const n = parseInt(hex.slice(1), 16);
  return { r: ((n >> 16) & 255) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255 };
}

const TOOLS: Array<{ tool: ShapeTool; label: string }> = [
  { tool: 'shape-square', label: 'Rectangle' },
  { tool: 'shape-circle', label: 'Ellipse' },
  { tool: 'shape-line', label: 'Line' },
  { tool: 'shape-arrow', label: 'Arrow' },
  { tool: 'shape-ink', label: 'Freehand' },
];

/** What the shape tools draw into the page. A drawn shape is part of the page: Edit objects moves, resizes, turns and deletes it. */
export function ShapesPanel(props: { tool: ShapeTool; onTool(tool: ShapeTool): void; style: ShapeStyle; onStyle(style: ShapeStyle): void; onDone(): void }) {
  const { style, onStyle } = props;
  const closed = props.tool === 'shape-square' || props.tool === 'shape-circle';
  return (
    <div className="pw-shapesbar" role="group" aria-label="Shapes" data-testid="shapes-panel">
      {TOOLS.map((t) => (
        <button key={t.tool} type="button" aria-pressed={props.tool === t.tool} onClick={() => props.onTool(t.tool)}>
          {t.label}
        </button>
      ))}
      <label>
        Line <input type="color" aria-label="Line colour" value={style.line} onChange={(e) => onStyle({ ...style, line: e.target.value })} />
      </label>
      <label>
        Width{' '}
        <select aria-label="Line width" value={String(style.width)} onChange={(e) => onStyle({ ...style, width: Number(e.target.value) })}>
          {[0.5, 1, 2, 3, 5, 8, 12].map((w) => (
            <option key={w} value={String(w)}>
              {w} pt
            </option>
          ))}
        </select>
      </label>
      {closed && (
        <label>
          <input type="checkbox" checked={style.fill !== null} onChange={(e) => onStyle({ ...style, fill: e.target.checked ? '#fff2a8' : null })} /> Fill
        </label>
      )}
      {closed && style.fill !== null && <input type="color" aria-label="Fill colour" value={style.fill} onChange={(e) => onStyle({ ...style, fill: e.target.value })} />}
      <label>
        Opacity{' '}
        <select aria-label="Shape opacity" value={String(style.opacity)} onChange={(e) => onStyle({ ...style, opacity: Number(e.target.value) })}>
          {[1, 0.75, 0.5, 0.25].map((o) => (
            <option key={o} value={String(o)}>
              {Math.round(o * 100)}%
            </option>
          ))}
        </select>
      </label>
      <span className="pw-hint">Drag on the page to draw. To move, resize or delete a shape, use Edit objects.</span>
      <button type="button" onClick={props.onDone}>
        Done
      </button>
    </div>
  );
}

/** Asks what the marked text or area should open. */
export function AddLinkDialog(props: { pageCount: number; onConfirm(target: NonNullable<LinkInput['target']>): void; onCancel(): void }) {
  const [type, setType] = useState<'uri' | 'page'>('uri');
  const [uri, setUri] = useState('');
  const [page, setPage] = useState('1');
  const [problem, setProblem] = useState<string | null>(null);
  const confirm = (): void => {
    if (type === 'page') {
      const n = Number(page);
      if (!Number.isInteger(n) || n < 1 || n > props.pageCount) setProblem(`The page must be a number from 1 to ${props.pageCount}.`);
      else props.onConfirm({ type: 'page', page: n - 1 });
      return;
    }
    const typed = uri.trim();
    if (typed === '') return setProblem('Type the address it opens.');
    // "example.com" and "name@example.com" are what people type
    const full = /^[a-z][a-z0-9+.-]*:/i.test(typed) ? typed : /^[^\s@/]+@[^\s@/]+$/.test(typed) ? `mailto:${typed}` : `https://${typed}`;
    try {
      props.onConfirm({ type: 'uri', uri: normalizeUri(full) });
    } catch (e) {
      setProblem(e instanceof Error ? e.message.replace(/^The links cannot be changed: /, '') : 'The address is not valid.');
    }
  };
  return (
    <Dialog
      title="Add link"
      testId="add-link-dialog"
      onCancel={props.onCancel}
      actions={
        <>
          <button type="button" onClick={props.onCancel}>
            Cancel
          </button>
          <button type="button" onClick={confirm}>
            Add link
          </button>
        </>
      }
    >
      <form
        className="pw-modal-body"
        onSubmit={(e) => {
          e.preventDefault();
          confirm();
        }}
      >
        <div>
          <label>
            <input type="radio" name="al-type" checked={type === 'uri'} onChange={() => setType('uri')} /> Web or mail address
          </label>{' '}
          <input type="text" aria-label="Address" data-autofocus value={uri} placeholder="https://example.com" onFocus={() => setType('uri')} onChange={(e) => (setUri(e.target.value), setProblem(null))} />
        </div>
        <div>
          <label>
            <input type="radio" name="al-type" checked={type === 'page'} onChange={() => setType('page')} /> Page of this document
          </label>{' '}
          <input type="text" inputMode="numeric" aria-label="Page" value={page} onFocus={() => setType('page')} onChange={(e) => (setPage(e.target.value), setProblem(null))} />
        </div>
        <p className="pw-hint">To change or remove links later, use Links….</p>
        {problem && <p role="alert">{problem}</p>}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}
