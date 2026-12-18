import { useEffect, useState } from 'react';
import { defaultEditRunner, formatPageLabel, type PageLabelRange } from '../../engine/edit';
import { Dialog } from './Dialog';

interface Row {
  key: number;
  from: string; // 1-based, as typed
  style: string; // 'D' | 'R' | 'r' | 'A' | 'a' | 'none'
  prefix: string;
  start: string;
}

let counter = 0;
const STYLES: Array<[string, string]> = [
  ['D', '1, 2, 3'],
  ['r', 'i, ii, iii'],
  ['R', 'I, II, III'],
  ['a', 'a, b, c'],
  ['A', 'A, B, C'],
  ['none', 'Prefix only'],
];

const toRow = (r: PageLabelRange): Row => ({ key: ++counter, from: String(r.from + 1), style: r.style ?? 'none', prefix: r.prefix, start: String(r.start) });

/** Turns the rows into ranges, or says what is wrong. */
export function rowsToRanges(rows: readonly Row[], pageCount: number): { ranges: PageLabelRange[] } | { error: string } {
  const ranges: PageLabelRange[] = [];
  let previous = 0;
  for (const [i, row] of rows.entries()) {
    const label = `Range ${i + 1}`;
    const from = Number(row.from);
    if (!Number.isInteger(from) || from < 1 || from > pageCount) return { error: `${label}: the first page must be a number from 1 to ${pageCount}.` };
    if (i === 0 && from !== 1) return { error: 'The first range must start on page 1.' };
    if (from <= previous) return { error: `${label}: it must start after the page where range ${i} starts.` };
    previous = from;
    const start = Number(row.start);
    if (!Number.isInteger(start) || start < 1 || start > 1_000_000_000) return { error: `${label}: the number to start from must be a whole number of 1 or more.` };
    if (row.style === 'none' && row.prefix === '') return { error: `${label}: choose a numbering style or type a prefix.` };
    if (row.prefix.length > 100) return { error: `${label}: the prefix is longer than 100 characters.` };
    ranges.push({ from: from - 1, style: row.style === 'none' ? null : (row.style as PageLabelRange['style']), prefix: row.prefix, start });
  }
  return { ranges };
}

/** The first few labels a range gives, for the preview line. */
function preview(ranges: readonly PageLabelRange[], index: number, pageCount: number): string {
  const range = ranges[index]!;
  const end = ranges[index + 1]?.from ?? pageCount;
  const count = end - range.from;
  const shown = Array.from({ length: Math.min(count, 4) }, (_, k) => formatPageLabel(range, k));
  return shown.join(', ') + (count > 4 ? `, … ${formatPageLabel(range, count - 1)}` : '');
}

export function PageLabelsDialog(props: {
  getBytes(): Uint8Array | null;
  pageCount: number;
  currentPage: number;
  editable: boolean;
  readOnlyReason: string | null;
  onConfirm(ranges: PageLabelRange[]): void;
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
      .listPageLabels(bytes)
      .then(
        (found) => {
          if (!live) return;
          const next = found.map(toRow);
          setRows(next);
          setInitial(JSON.stringify(next.map(({ key: _key, ...rest }) => rest)));
        },
        (e: unknown) => live && setError(e instanceof Error ? e.message : 'The page labels could not be read.'),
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
    setRows((current) => {
      const list = current ?? [];
      const last = list[list.length - 1];
      const from = list.length === 0 ? 1 : Math.min(props.pageCount, Math.max(Number(last?.from ?? 0) + 1, props.currentPage));
      return [...list, { key: ++counter, from: String(from), style: 'D', prefix: '', start: '1' }];
    });
  };
  const parsed = rows ? rowsToRanges(rows, props.pageCount) : null;
  const dirty = rows !== null && JSON.stringify(rows.map(({ key: _key, ...rest }) => rest)) !== initial;

  return (
    <Dialog
      title="Page labels"
      testId="page-labels-dialog"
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
              else props.onConfirm(parsed.ranges);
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
      {rows === null && !error && <p className="pw-hint">Reading the page labels…</p>}
      {rows !== null && (
        <>
          <p className="pw-hint">
            Page labels are the names a reader shows for pages (for example i, ii, iii for the front matter, then 1, 2, 3). Each range runs until the next one starts. This document has {props.pageCount} page{props.pageCount === 1 ? '' : 's'}.
          </p>
          {rows.length === 0 && <p className="pw-hint" data-testid="labels-empty">No page labels are set, so readers show 1, 2, 3…</p>}
          <ul className="pw-links-list" aria-label="Label ranges">
            {rows.map((row, i) => (
              <li key={row.key} className="pw-links-row" data-testid="label-row">
                <fieldset>
                  <legend>Range {i + 1}</legend>
                  <label>
                    First page
                    <input aria-label={`Range ${i + 1} first page`} inputMode="numeric" value={row.from} disabled={i === 0} onChange={(e) => edit(row.key, { from: e.target.value })} />
                  </label>
                  <label>
                    Style
                    <select aria-label={`Range ${i + 1} style`} value={row.style} onChange={(e) => edit(row.key, { style: e.target.value })}>
                      {STYLES.map(([value, text]) => (
                        <option key={value} value={value}>{text}</option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Prefix
                    <input aria-label={`Range ${i + 1} prefix`} value={row.prefix} onChange={(e) => edit(row.key, { prefix: e.target.value })} />
                  </label>
                  <label>
                    Start at
                    <input aria-label={`Range ${i + 1} start`} inputMode="numeric" value={row.start} disabled={row.style === 'none'} onChange={(e) => edit(row.key, { start: e.target.value })} />
                  </label>
                  {parsed && 'ranges' in parsed && <p className="pw-hint" data-testid="label-preview">Pages show: {preview(parsed.ranges, i, props.pageCount)}</p>}
                  {i > 0 && (
                    <button type="button" onClick={() => setRows((current) => (current ?? []).filter((r) => r.key !== row.key))} aria-label={`Remove range ${i + 1}`}>
                      Remove
                    </button>
                  )}
                </fieldset>
              </li>
            ))}
          </ul>
          <button type="button" onClick={add} disabled={!props.editable}>{rows.length === 0 ? 'Add labels' : 'Add a range'}</button>{' '}
          {rows.length > 0 && <button type="button" onClick={() => setRows([])} disabled={!props.editable}>Remove all labels</button>}
          {problem && <p className="pw-error" role="alert">{problem}</p>}
          {!problem && parsed && 'error' in parsed && <p className="pw-hint">{parsed.error}</p>}
        </>
      )}
    </Dialog>
  );
}
