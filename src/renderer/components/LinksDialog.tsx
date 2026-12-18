import { useEffect, useState } from 'react';
import { defaultEditRunner, normalizeUri, type LinkInfo, type LinkInput } from '../../engine/edit';
import { Dialog } from './Dialog';

interface Row {
  key: string;
  /** Present for a link that is already in the file. */
  id?: string;
  type: 'uri' | 'page';
  uri: string;
  /** 1-based, as typed. */
  page: string;
  x: string;
  y: string;
  width: string;
  height: string;
  border: boolean;
  /** True until the person changes the row, so untouched links are written back exactly as they were. */
  touched: boolean;
}

let counter = 0;
const fmt = (n: number): string => String(Math.round(n * 100) / 100);

function fromInfo(link: LinkInfo): Row {
  return {
    key: link.id,
    id: link.id,
    type: link.kind === 'page' ? 'page' : 'uri',
    uri: link.uri ?? '',
    page: link.page !== undefined ? String(link.page + 1) : '1',
    x: fmt(link.rect.x0),
    y: fmt(link.rect.y0),
    width: fmt(link.rect.x1 - link.rect.x0),
    height: fmt(link.rect.y1 - link.rect.y0),
    border: link.border,
    touched: false,
  };
}

/** Turns the rows into the edit, or says what is wrong with them. */
export function rowsToLinks(rows: readonly Row[], pageCount: number): { links: LinkInput[] } | { error: string } {
  const links: LinkInput[] = [];
  for (const [i, row] of rows.entries()) {
    const label = `Link ${i + 1}`;
    const [x, y, w, h] = [row.x, row.y, row.width, row.height].map((t) => Number(t.trim() === '' ? NaN : t));
    if (![x, y, w, h].every((n) => Number.isFinite(n))) return { error: `${label}: the position and size must be numbers.` };
    if (w! < 1 || h! < 1) return { error: `${label}: the width and height must be at least 1 point.` };
    const rect = { x0: x!, y0: y!, x1: x! + w!, y1: y! + h! };
    if (row.type === 'uri') {
      if (row.uri.trim() === '') return { error: `${label}: type the address it opens.` };
      let uri: string;
      try {
        uri = normalizeUri(row.uri);
      } catch (e) {
        return { error: `${label}: ${e instanceof Error ? e.message.replace(/^The links cannot be changed: /, '') : 'the address is not valid.'}` };
      }
      links.push({ ...(row.id ? { id: row.id } : {}), rect, target: { type: 'uri', uri }, border: row.border });
    } else {
      const page = Number(row.page);
      if (!Number.isInteger(page) || page < 1 || page > pageCount) return { error: `${label}: the page must be a number from 1 to ${pageCount}.` };
      links.push({ ...(row.id ? { id: row.id } : {}), rect, target: { type: 'page', page: page - 1 }, border: row.border });
    }
  }
  return { links };
}

export function LinksDialog(props: {
  getBytes(): Uint8Array | null;
  /** 1-based page the links belong to. */
  page: number;
  pageCount: number;
  /** Size of the page in points, used to place a new link. */
  pageSize: { width: number; height: number } | null;
  editable: boolean;
  readOnlyReason: string | null;
  onGoTo(page: number): void;
  onConfirm(page: number, links: LinkInput[]): void;
  onCancel(): void;
}) {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [others, setOthers] = useState<LinkInfo[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [loadedCount, setLoadedCount] = useState(0);

  useEffect(() => {
    const bytes = props.getBytes();
    if (!bytes) {
      setError('The document is not loaded.');
      return undefined;
    }
    let live = true;
    defaultEditRunner()
      .listLinks(bytes, props.page - 1)
      .then(
        (found) => {
          if (!live) return;
          const editable = found.filter((l) => l.kind !== 'other');
          setLoadedCount(editable.length);
          setRows(editable.map(fromInfo));
          setOthers(found.filter((l) => l.kind === 'other'));
        },
        (e: unknown) => live && setError(e instanceof Error ? e.message : 'The links could not be read.'),
      );
    return () => {
      live = false;
    };
  }, [props.page]); // eslint-disable-line react-hooks/exhaustive-deps

  const change = (key: string, patch: Partial<Row>): void => {
    setProblem(null);
    setRows((current) => (current ?? []).map((r) => (r.key === key ? { ...r, ...patch, touched: true } : r)));
  };
  const add = (): void => {
    const w = props.pageSize ? Math.min(150, props.pageSize.width / 2) : 150;
    const h = 20;
    const top = props.pageSize ? props.pageSize.height - 100 : 700;
    setProblem(null);
    setRows((current) => [...(current ?? []), { key: `new-${++counter}`, type: 'uri', uri: 'https://', page: '1', x: fmt(72), y: fmt(top), width: fmt(w), height: String(h), border: true, touched: true }]);
  };
  const remove = (key: string): void => {
    setProblem(null);
    setRows((current) => (current ?? []).filter((r) => r.key !== key));
  };
  const dirty = rows !== null && (rows.some((r) => r.touched) || rows.length !== loadedCount);

  const confirm = (): void => {
    if (!rows) return;
    const result = rowsToLinks(rows, props.pageCount);
    if ('error' in result) {
      setProblem(result.error);
      return;
    }
    props.onConfirm(props.page - 1, result.links);
  };

  return (
    <Dialog
      title={`Links on page ${props.page}`}
      testId="links-dialog"
      wide
      onCancel={props.onCancel}
      actions={
        <>
          <button type="button" onClick={props.onCancel}>Cancel</button>
          <button type="button" onClick={confirm} disabled={!props.editable || rows === null || !dirty} data-autofocus>
            Apply
          </button>
        </>
      }
    >
      {error && <p className="pw-error" role="alert">{error}</p>}
      {!props.editable && props.readOnlyReason && <p className="pw-hint">{props.readOnlyReason}</p>}
      {rows === null && !error && <p className="pw-hint">Reading the links…</p>}
      {rows !== null && (
        <>
          <p className="pw-hint">
            Position is measured in points from the bottom-left corner of the page{props.pageSize ? ` (this page is ${fmt(props.pageSize.width)} × ${fmt(props.pageSize.height)})` : ''}. Web addresses may start with https://, http://, mailto:, tel:, ftp:// or sftp://.
          </p>
          {rows.length === 0 && <p className="pw-hint" data-testid="links-empty">This page has no web or page links.</p>}
          <ul className="pw-links-list" aria-label="Links on this page">
            {rows.map((row, i) => (
              <li key={row.key} className="pw-links-row" data-testid="link-row">
                <fieldset>
                  <legend>Link {i + 1}</legend>
                  <label>
                    Opens
                    <select aria-label={`Link ${i + 1} opens`} value={row.type} onChange={(e) => change(row.key, { type: e.target.value as Row['type'] })}>
                      <option value="uri">A web or mail address</option>
                      <option value="page">A page of this document</option>
                    </select>
                  </label>
                  {row.type === 'uri' ? (
                    <label>
                      Address
                      <input aria-label={`Link ${i + 1} address`} value={row.uri} onChange={(e) => change(row.key, { uri: e.target.value })} />
                    </label>
                  ) : (
                    <label>
                      Page (1–{props.pageCount})
                      <input aria-label={`Link ${i + 1} page`} inputMode="numeric" value={row.page} onChange={(e) => change(row.key, { page: e.target.value })} />
                    </label>
                  )}
                  {(['x', 'y', 'width', 'height'] as const).map((field) => (
                    <label key={field}>
                      {field === 'x' ? 'Left' : field === 'y' ? 'Bottom' : field === 'width' ? 'Width' : 'Height'}
                      <input aria-label={`Link ${i + 1} ${field === 'x' ? 'left' : field === 'y' ? 'bottom' : field}`} inputMode="decimal" value={row[field]} onChange={(e) => change(row.key, { [field]: e.target.value })} />
                    </label>
                  ))}
                  <label>
                    <input type="checkbox" aria-label={`Link ${i + 1} border`} checked={row.border} onChange={(e) => change(row.key, { border: e.target.checked })} /> Draw a border
                  </label>
                  <button type="button" onClick={() => remove(row.key)} aria-label={`Remove link ${i + 1}`}>Remove</button>
                  {row.type === 'page' && Number.isInteger(Number(row.page)) && Number(row.page) >= 1 && Number(row.page) <= props.pageCount && (
                    <button type="button" onClick={() => props.onGoTo(Number(row.page))}>Show that page</button>
                  )}
                </fieldset>
              </li>
            ))}
          </ul>
          <button type="button" onClick={add} disabled={!props.editable}>Add a link</button>
          {others.length > 0 && (
            <p className="pw-hint" data-testid="links-other">
              {others.length} other link{others.length === 1 ? '' : 's'} on this page {others.length === 1 ? 'does' : 'do'} something that cannot be edited here ({Array.from(new Set(others.map((o) => o.description))).join('; ')}). {others.length === 1 ? 'It is' : 'They are'} left as {others.length === 1 ? 'it is' : 'they are'}.
            </p>
          )}
          {problem && <p className="pw-error" role="alert">{problem}</p>}
        </>
      )}
    </Dialog>
  );
}
