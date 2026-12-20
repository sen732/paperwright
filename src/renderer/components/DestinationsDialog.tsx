import { useEffect, useState } from 'react';
import { defaultEditRunner, type DestinationInfo, type DestinationInput } from '../../engine/edit';
import { Dialog } from './Dialog';

interface Row {
  key: number;
  name: string;
  page: string; // 1-based, as typed
  left: string;
  top: string;
  /** How the file stores it (shown when it is not a plain position or whole-page destination). */
  fit: string;
}

let counter = 0;
const toRow = (d: DestinationInfo): Row => ({ key: ++counter, name: d.name, page: d.page === null ? '' : String(d.page + 1), left: d.left === undefined ? '' : String(d.left), top: d.top === undefined ? '' : String(d.top), fit: d.fit });

/** Turns the rows into destinations, or says what is wrong. */
export function rowsToDestinations(rows: readonly Row[], pageCount: number): { destinations: DestinationInput[] } | { error: string } {
  const out: DestinationInput[] = [];
  const seen = new Set<string>();
  for (const [i, row] of rows.entries()) {
    const label = `Destination ${i + 1}`;
    const name = row.name.trim();
    if (name.length === 0) return { error: `${label}: type a name.` };
    if (name.length > 255) return { error: `${label}: the name is longer than 255 characters.` };
    if (seen.has(name)) return { error: `${label}: the name “${name}” is used twice.` };
    seen.add(name);
    const page = Number(row.page);
    if (!Number.isInteger(page) || page < 1 || page > pageCount) return { error: `${label}: the page must be a number from 1 to ${pageCount}.` };
    const item: DestinationInput = { name, page: page - 1 };
    for (const [field, text] of [['left', row.left], ['top', row.top]] as const) {
      if (text.trim() === '') continue;
      const v = Number(text);
      if (!Number.isFinite(v) || Math.abs(v) > 1e7) return { error: `${label}: “${text}” is not a sensible ${field} position.` };
      item[field] = v;
    }
    out.push(item);
  }
  return { destinations: out };
}

/** Named destinations: names that links and bookmarks (also from other documents) can jump to. */
export function DestinationsDialog(props: {
  getBytes(): Uint8Array | null;
  pageCount: number;
  currentPage: number;
  editable: boolean;
  readOnlyReason: string | null;
  onConfirm(destinations: DestinationInput[]): void;
  onCancel(): void;
}) {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [initial, setInitial] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    const bytes = props.getBytes();
    if (!bytes) {
      setError('The document is not loaded.');
      return undefined;
    }
    let live = true;
    defaultEditRunner()
      .listDestinations(bytes)
      .then(
        (found) => {
          if (!live) return;
          const next = found.map(toRow);
          setRows(next);
          setInitial(JSON.stringify(next.map(({ key: _key, ...rest }) => rest)));
        },
        (e: unknown) => live && setError(e instanceof Error ? e.message : 'The named destinations could not be read.'),
      );
    return () => {
      live = false;
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const edit = (key: number, patch: Partial<Row>): void => {
    setProblem(null);
    setRows((current) => (current ?? []).map((r) => (r.key === key ? { ...r, ...patch } : r)));
  };
  const add = (): void => {
    setProblem(null);
    setRows((current) => [...(current ?? []), { key: ++counter, name: '', page: String(props.currentPage), left: '', top: '', fit: 'Fit' }]);
  };
  const parsed = rows ? rowsToDestinations(rows, props.pageCount) : null;
  const dirty = rows !== null && JSON.stringify(rows.map(({ key: _key, ...rest }) => rest)) !== initial;

  return (
    <Dialog
      title="Named destinations"
      testId="destinations-dialog"
      wide
      onCancel={props.onCancel}
      actions={
        <>
          <button type="button" onClick={props.onCancel}>Cancel</button>
          <button
            type="button"
            disabled={!props.editable || rows === null || !dirty}
            onClick={() => {
              if (!parsed) return;
              if ('error' in parsed) setProblem(parsed.error);
              else props.onConfirm(parsed.destinations);
            }}
            data-autofocus
          >
            Apply
          </button>
        </>
      }
    >
      {error && <p className="pw-error" role="alert">{error}</p>}
      {!props.editable && props.readOnlyReason && <p className="pw-hint">{props.readOnlyReason}</p>}
      {rows === null && !error && <p className="pw-hint">Reading the named destinations…</p>}
      {rows !== null && (
        <>
          <p className="pw-hint">
            A named destination is a place in this document that links and bookmarks (here or in other files) can open by name. Leave Left and Top empty to open the page as a whole; otherwise they are measured in points from the left and bottom edge of the page as it is stored. Destinations that other programs wrote with another view type are listed as they are and keep their view unless you change them. This document has {props.pageCount} page{props.pageCount === 1 ? '' : 's'}.
          </p>
          {rows.length === 0 && <p className="pw-hint" data-testid="destinations-empty">This document has no named destinations.</p>}
          <ul className="pw-links-list" aria-label="Named destinations">
            {rows.map((row, i) => (
              <li key={row.key} className="pw-links-row" data-testid="destination-row">
                <fieldset>
                  <legend>Destination {i + 1}{row.fit !== 'XYZ' && row.fit !== 'Fit' ? ` (stored as ${row.fit})` : ''}</legend>
                  <label>
                    Name
                    <input aria-label={`Destination ${i + 1} name`} value={row.name} onChange={(e) => edit(row.key, { name: e.target.value })} />
                  </label>
                  <label>
                    Page
                    <input aria-label={`Destination ${i + 1} page`} inputMode="numeric" value={row.page} onChange={(e) => edit(row.key, { page: e.target.value })} />
                  </label>
                  <label>
                    Left
                    <input aria-label={`Destination ${i + 1} left`} inputMode="decimal" value={row.left} onChange={(e) => edit(row.key, { left: e.target.value })} />
                  </label>
                  <label>
                    Top
                    <input aria-label={`Destination ${i + 1} top`} inputMode="decimal" value={row.top} onChange={(e) => edit(row.key, { top: e.target.value })} />
                  </label>
                  <button type="button" disabled={!props.editable} onClick={() => setRows((current) => (current ?? []).filter((r) => r.key !== row.key))} aria-label={`Remove destination ${i + 1}`}>
                    Remove
                  </button>
                </fieldset>
              </li>
            ))}
          </ul>
          <button type="button" onClick={add} disabled={!props.editable}>Add a destination</button>{' '}
          {rows.length > 0 && <button type="button" onClick={() => setRows([])} disabled={!props.editable}>Remove all</button>}
          {problem && <p className="pw-error" role="alert">{problem}</p>}
          {!problem && parsed && 'error' in parsed && <p className="pw-hint">{parsed.error}</p>}
        </>
      )}
    </Dialog>
  );
}
