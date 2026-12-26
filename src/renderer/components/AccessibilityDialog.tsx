import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import type { AccessibilityAction, AccessibilityReport, AccessIssue, TagNode } from '../../engine/edit';
import { Dialog } from './Dialog';

const HEADINGS = ['H1', 'H2', 'H3', 'H4', 'H5', 'H6'];
/** Content tags that can stand for each other (the engine refuses anything else). */
const LEAF_ROLES = ['P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'Span', 'Figure', 'Caption', 'Code', 'Quote', 'Note', 'Reference', 'Lbl', 'LBody', 'TH', 'TD'];
const CONTAINER = new Set(['Document', 'Part', 'Art', 'Sect', 'Div', 'BlockQuote', 'NonStruct', 'Table', 'TR', 'THead', 'TBody', 'TFoot', 'L', 'LI', 'TOC', 'TOCI', 'Index']);
const LANGUAGES = ['en', 'en-US', 'en-GB', 'fil', 'es', 'fr', 'de', 'it', 'pt', 'nl', 'ja', 'zh', 'ko', 'ar', 'hi'];

const label = (s: AccessIssue['severity']): string => (s === 'error' ? 'Error' : s === 'warning' ? 'Warning' : 'Note');

export function reportAsText(r: AccessibilityReport): string {
  const lines = [
    'Paperwright accessibility report (automated checks only)',
    '',
    `Tagged: ${r.tagged ? 'yes' : 'no'}   Language: ${r.language ?? 'not set'}   Title: ${r.title ?? 'not set'}`,
    `Pages: ${r.pageCount}   Headings: ${r.counts.headings}   Figures: ${r.counts.figures}   Tables: ${r.counts.tables}   Lists: ${r.counts.lists}   Form fields: ${r.counts.formFields}`,
    '',
    ...(r.issues.length === 0 ? ['No problems were found by the automated checks.'] : r.issues.map((i) => `${label(i.severity)}${i.page !== undefined ? ` (page ${i.page + 1})` : ''}: ${i.message}`)),
    '',
    'Needs a person to check:',
    ...r.review.map((x) => `- ${x}`),
    ...(r.notes.length > 0 ? ['', 'Not checked:', ...r.notes.map((x) => `- ${x}`)] : []),
    '',
    r.statement,
  ];
  return lines.join('\n');
}

function siblingsOf(nodes: TagNode[], id: string): TagNode[] | null {
  for (const n of nodes) {
    if (n.children.some((c) => c.id === id)) return n.children;
    const deeper = siblingsOf(n.children, id);
    if (deeper) return deeper;
  }
  return nodes.some((n) => n.id === id) ? nodes : null;
}

export type DialogAction = AccessibilityAction | { type: 'field-label'; field: string; label: string };

export function AccessibilityDialog(props: {
  inspect(): Promise<AccessibilityReport>;
  /** Applies one change as an undoable edit; true when it was made. */
  apply(action: DialogAction): Promise<boolean>;
  onClose(): void;
}) {
  const [report, setReport] = useState<AccessibilityReport | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [title, setTitle] = useState('');
  const [language, setLanguage] = useState('');
  const [showTitle, setShowTitle] = useState(true);
  const [guessHeadings, setGuessHeadings] = useState(false);
  const [alts, setAlts] = useState<Record<string, string>>({});
  const loaded = useRef(false);

  const refresh = useCallback(async () => {
    try {
      const r = await props.inspect();
      setReport(r);
      setFailed(null);
      if (!loaded.current) {
        loaded.current = true;
        setTitle(r.title ?? '');
        setLanguage(r.language ?? '');
        setShowTitle(r.displayDocTitle || r.title === null);
      }
    } catch (e) {
      setFailed(e instanceof Error ? e.message : 'The document could not be checked.');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const run = async (action: DialogAction, done: string): Promise<void> => {
    setBusy(true);
    setMessage('');
    try {
      const ok = await props.apply(action);
      setMessage(ok ? done : 'That change could not be made. The document was left as it was.');
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  const issueControls = (issue: AccessIssue): JSX.Element | null => {
    if (issue.code === 'not-tagged') {
      const lang = report?.language ?? (language.trim() !== '' ? language.trim() : undefined);
      return (
        <span className="pw-inline">
          <label>
            <input type="checkbox" aria-label="Guess headings from type size" checked={guessHeadings} onChange={(e) => setGuessHeadings(e.target.checked)} /> Guess headings from type size
          </label>
          <button type="button" disabled={busy} onClick={() => void run({ type: 'tag-untagged', headings: guessHeadings, ...(lang && /^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8})*$/.test(lang) ? { language: lang } : {}) }, 'The document is tagged. Check the reading order and add alternative text.')}>
            Tag the document
          </button>
        </span>
      );
    }
    if (issue.fix === 'tag') {
      return (
        <button type="button" disabled={busy} onClick={() => void run({ type: 'tag-annotations' }, 'Links and form fields are tagged.')}>
          Tag links and form fields
        </button>
      );
    }
    if (issue.fix === 'table-headers' && issue.element) {
      const id = issue.element;
      return (
        <button type="button" disabled={busy} onClick={() => void run({ type: 'table-headers', element: id }, 'Cells are linked to their header cells.')}>
          Link cells to headers
        </button>
      );
    }
    if (issue.fix === 'language' && issue.element) {
      const id = issue.element;
      const key = `lang:${id}`;
      return (
        <span className="pw-inline">
          <input aria-label="Language of this passage" list="pw-a11y-langs" placeholder="ru" value={alts[key] ?? ''} onChange={(e) => setAlts({ ...alts, [key]: e.target.value })} />
          <button type="button" disabled={busy || (alts[key] ?? '').trim() === ''} onClick={() => void run({ type: 'set-language', element: id, language: (alts[key] ?? '').trim() }, 'Language of the passage saved.')}>
            Set language
          </button>
        </span>
      );
    }
    if (issue.code === 'field-no-label' && issue.field) {
      const name = issue.field;
      const key = `field:${name}`;
      return (
        <span className="pw-inline">
          <input aria-label="Field label" placeholder="What should be entered here?" value={alts[key] ?? ''} onChange={(e) => setAlts({ ...alts, [key]: e.target.value })} />
          <button type="button" disabled={busy || (alts[key] ?? '').trim() === ''} onClick={() => void run({ type: 'field-label', field: name, label: (alts[key] ?? '').trim() }, 'Field label saved.')}>
            Set label
          </button>
        </span>
      );
    }
    if (issue.fix === 'alt' && issue.element) {
      const id = issue.element;
      return (
        <span className="pw-inline">
          <input aria-label="Alternative text" placeholder="Describe the picture" value={alts[id] ?? ''} onChange={(e) => setAlts({ ...alts, [id]: e.target.value })} />
          <button type="button" disabled={busy || (alts[id] ?? '').trim() === ''} onClick={() => void run({ type: 'set-alt', element: id, alt: (alts[id] ?? '').trim() }, 'Alternative text saved.')}>
            Set text
          </button>
          {issue.code === 'figure-no-alt' && (
            <button type="button" disabled={busy} title="The picture is only decoration: screen readers will skip it" onClick={() => void run({ type: 'mark-decorative', element: id }, 'The picture is marked as decoration.')}>
              Mark as decoration
            </button>
          )}
        </span>
      );
    }
    if ((issue.code === 'heading-skip' || issue.code === 'heading-first') && issue.element) {
      const id = issue.element;
      return (
        <span className="pw-inline">
          {HEADINGS.map((h) => (
            <button key={h} type="button" disabled={busy} title={`Make this a ${h}`} onClick={() => void run({ type: 'retag', element: id, role: h }, `Heading changed to ${h}.`)}>
              {h}
            </button>
          ))}
        </span>
      );
    }
    if (issue.fix === 'repair') {
      const action: AccessibilityAction =
        issue.code === 'mark-info-missing' ? { type: 'repair', markInfo: true } : issue.code === 'tab-order' ? { type: 'repair', tabOrder: true } : { type: 'repair', parentTree: true };
      return (
        <button type="button" disabled={busy} onClick={() => void run(action, 'Repaired.')}>
          Repair
        </button>
      );
    }
    return null;
  };

  const nodeRows = (nodes: TagNode[], top: TagNode[], depth: number): JSX.Element[] =>
    nodes.flatMap((n) => {
      const sib = n.id ? (siblingsOf(top, n.id) ?? []) : [];
      const index = n.id ? sib.findIndex((s) => s.id === n.id) : -1;
      const leaf = n.children.length === 0 && n.standard !== null && !CONTAINER.has(n.standard);
      const rows: JSX.Element[] = [
        <div key={`${n.id ?? 'x'}-${depth}-${n.role}-${n.text}`} className="pw-tag-row" data-testid="a11y-tag" data-role={n.role} style={{ paddingLeft: 8 + depth * 14 }}>
          <strong>{n.role || '(no type)'}</strong>
          {n.page !== undefined && <span className="pw-hint"> p.{n.page + 1}</span>}
          {n.text && <span> “{n.text}”</span>}
          {n.alt && <span className="pw-hint"> alt: {n.alt}</span>}
          {n.id && sib.length > 1 && (
            <span className="pw-inline">
              <button type="button" aria-label={`Move ${n.role} up`} disabled={busy || index <= 0} onClick={() => void run({ type: 'reorder', element: n.id as string, to: 'up' }, 'Moved up.')}>↑</button>
              <button type="button" aria-label={`Move ${n.role} down`} disabled={busy || index >= sib.length - 1} onClick={() => void run({ type: 'reorder', element: n.id as string, to: 'down' }, 'Moved down.')}>↓</button>
            </span>
          )}
          {n.id && leaf && (
            <select aria-label={`Tag type of ${n.role}`} value={LEAF_ROLES.includes(n.role) ? n.role : ''} disabled={busy} onChange={(e) => e.target.value && void run({ type: 'retag', element: n.id as string, role: e.target.value }, `Tag changed to ${e.target.value}.`)}>
              {!LEAF_ROLES.includes(n.role) && <option value="">{n.role || '—'}</option>}
              {LEAF_ROLES.map((r) => (
                <option key={r} value={r}>{r}</option>
              ))}
            </select>
          )}
          {n.id && n.standard === 'TH' && (
            <select aria-label="Header scope" value="" disabled={busy} onChange={(e) => e.target.value && void run({ type: 'retag', element: n.id as string, scope: e.target.value as 'Row' | 'Column' | 'Both' }, 'Header scope set.')}>
              <option value="">Scope…</option>
              <option value="Column">Column</option>
              <option value="Row">Row</option>
              <option value="Both">Both</option>
            </select>
          )}
        </div>,
      ];
      return [...rows, ...nodeRows(n.children, top, depth + 1)];
    });

  const errors = report?.issues.filter((i) => i.severity === 'error').length ?? 0;
  const warnings = report?.issues.filter((i) => i.severity === 'warning').length ?? 0;

  return (
    <Dialog
      title="Accessibility"
      testId="accessibility-dialog"
      onCancel={props.onClose}
      actions={
        <>
          <button type="button" disabled={!report} onClick={() => report && void navigator.clipboard?.writeText(reportAsText(report)).then(() => setMessage('Report copied.'), () => setMessage('The report could not be copied.'))}>
            Copy report
          </button>
          <button type="button" data-autofocus onClick={props.onClose}>Close</button>
        </>
      }
    >
      {failed && <p className="pw-hint">{failed}</p>}
      {!report && !failed && <p className="pw-hint">Checking the document…</p>}
      {report && (
        <div className="pw-a11y" style={{ maxHeight: '65vh', overflow: 'auto' }}>
          <p data-testid="a11y-summary">
            {report.tagged ? 'Tagged' : 'Not tagged'} · {errors} error{errors === 1 ? '' : 's'} · {warnings} warning{warnings === 1 ? '' : 's'} · {report.pageCount} page{report.pageCount === 1 ? '' : 's'}
          </p>
          <p className="pw-hint" data-testid="a11y-statement">{report.statement}</p>
          <div aria-live="polite" data-testid="a11y-message" className="pw-hint">{message}</div>

          <h3>Document settings</h3>
          <div className="pw-grid2">
            <label>
              Title
              <input aria-label="Document title" value={title} onChange={(e) => setTitle(e.target.value)} />
            </label>
            <label>
              Language
              <input aria-label="Document language" list="pw-a11y-langs" placeholder="en-US" value={language} onChange={(e) => setLanguage(e.target.value)} />
              <datalist id="pw-a11y-langs">{LANGUAGES.map((l) => <option key={l} value={l} />)}</datalist>
            </label>
            <label>
              <input type="checkbox" checked={showTitle} onChange={(e) => setShowTitle(e.target.checked)} /> Show the title in the window title bar
            </label>
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void run(
                  { type: 'metadata', ...(title.trim() !== '' && title.trim() !== (report.title ?? '') ? { title } : {}), ...(language.trim() !== '' && language.trim() !== (report.language ?? '') ? { language } : {}), ...(showTitle !== report.displayDocTitle ? { displayDocTitle: showTitle } : {}) },
                  'Settings saved.',
                )
              }
            >
              Save settings
            </button>
          </div>

          <h3>Problems found</h3>
          {report.issues.length === 0 && <p className="pw-hint">The automated checks found nothing. That does not mean the document is accessible: see “Needs a person to check”.</p>}
          <ul className="pw-a11y-issues" style={{ listStyle: 'none', padding: 0 }}>
            {report.issues.map((issue) => (
              <li key={issue.id} data-testid="a11y-issue" data-code={issue.code} data-severity={issue.severity}>
                <strong>{label(issue.severity)}</strong>
                {issue.page !== undefined && <span className="pw-hint"> · page {issue.page + 1}</span>}
                <div>{issue.message}</div>
                {issueControls(issue)}
              </li>
            ))}
          </ul>

          {report.tagged && report.outline && (
            <>
              <h3>Tags and reading order</h3>
              <p className="pw-hint">The order here is the order a screen reader reads. Move a tag with the arrows; the page itself does not change.</p>
              <div data-testid="a11y-tree">{nodeRows(report.outline, report.outline, 0)}</div>
              {report.outlineTruncated && <p className="pw-hint">Only the first part of a large tag tree is shown.</p>}
            </>
          )}

          <h3>Needs a person to check</h3>
          <ul>{report.review.map((r) => <li key={r}>{r}</li>)}</ul>
          {report.notes.length > 0 && (
            <>
              <h3>Not checked</h3>
              <ul>{report.notes.map((r) => <li key={r}>{r}</li>)}</ul>
            </>
          )}
        </div>
      )}
    </Dialog>
  );
}
