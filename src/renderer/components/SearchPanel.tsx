import { useRef, useState } from 'react';
import { regexProblem } from '../../engine/search/text-match';
import type { DocumentResult, SearchRun, SearchSource } from '../../engine/search/multi-search';

export interface SearchSourceSet {
  /** The open documents (searched as they are now, with unsaved edits) followed by the added files. */
  sources(): SearchSource[];
  /** Names of the added files that are not open (for the list). */
  extras: Array<{ key: string; name: string; size: number }>;
}

export interface SearchRequest {
  query: string;
  matchCase: boolean;
  wholeWord: boolean;
  regex: boolean;
}

export interface SearchPanelProps {
  hidden: boolean;
  sources: SearchSourceSet;
  inputRef: React.RefObject<HTMLInputElement>;
  run(request: SearchRequest, signal: AbortSignal, onDocument: (r: DocumentResult, done: number, total: number) => void): Promise<SearchRun>;
  addFiles(): Promise<string[]>;
  removeExtra(key: string): void;
  clearExtras(): void;
  /** Goes to a match; opens the document first when it is a file that was only added to the search. */
  onOpenHit(result: DocumentResult, page: number, occurrence: number, request: SearchRequest): void;
  /** Clears the marks in the page. */
  onClear(): void;
}

/**
 * Search across all open documents and any PDFs added to the search. Results are grouped by document and page; a click goes to the
 * match and marks it in the page. Pages without any text (scans that were never OCR'd) are counted and shown, so a search that
 * finds nothing never hides that part of the collection could not be searched.
 */
export function SearchPanel(props: SearchPanelProps) {
  const [query, setQuery] = useState('');
  const [matchCase, setMatchCase] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [regex, setRegex] = useState(false);
  const regexError = regex && query.trim() !== '' ? regexProblem(query) : null;
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState('');
  const [run, setRun] = useState<{ result: SearchRun; request: SearchRequest } | null>(null);
  const [partial, setPartial] = useState<DocumentResult[]>([]);
  const [notes, setNotes] = useState<string[]>([]);
  const abort = useRef<AbortController | null>(null);

  const start = async (): Promise<void> => {
    if (busy || query.trim() === '' || regexError) return;
    const request: SearchRequest = { query, matchCase, wholeWord, regex };
    const ac = new AbortController();
    abort.current = ac;
    setBusy(true);
    setRun(null);
    setPartial([]);
    setNotes([]);
    props.onClear();
    try {
      const result = await props.run(request, ac.signal, (r, done, total) => {
        setProgress(`${r.name} (${done} of ${total})`);
        setPartial((p) => [...p, r]);
      });
      setRun({ result, request });
    } catch (e) {
      setNotes([e instanceof Error ? e.message : 'The search could not run.']);
    } finally {
      setBusy(false);
      setProgress('');
      abort.current = null;
    }
  };

  const shown = run ? run.result.documents : partial;
  const total = shown.reduce((s, d) => s + d.hits.length, 0);
  return (
    <div className="pw-search" hidden={props.hidden} data-testid="search-panel">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void start();
        }}
        style={{ display: 'grid', gap: 4 }}
      >
        <input ref={props.inputRef} data-testid="search-input" aria-label="Search for" placeholder="Search all open PDFs" value={query} onChange={(e) => setQuery(e.target.value)} maxLength={200} />
        <label>
          <input type="checkbox" data-testid="search-case" checked={matchCase} onChange={(e) => setMatchCase(e.target.checked)} /> Match case
        </label>
        <label>
          <input type="checkbox" data-testid="search-word" checked={wholeWord} onChange={(e) => setWholeWord(e.target.checked)} /> Whole words
        </label>
        <label>
          <input type="checkbox" data-testid="search-regex" checked={regex} onChange={(e) => setRegex(e.target.checked)} /> Regular expression
        </label>
        {regexError && <div role="alert" data-testid="search-regex-error" style={{ fontSize: 12 }}>{regexError}</div>}
        <div>
          {busy ? (
            <button type="button" data-testid="search-cancel" onClick={() => abort.current?.abort()}>
              Cancel
            </button>
          ) : (
            <button type="submit" data-testid="search-run" disabled={query.trim() === '' || regexError !== null}>
              Search
            </button>
          )}{' '}
          <button
            type="button"
            data-testid="search-add"
            disabled={busy}
            title="Add PDF files from disk to this search without opening them. Encrypted files must be opened first."
            onClick={() => {
              void props.addFiles().then((n) => setNotes(n), (e: unknown) => setNotes([e instanceof Error ? e.message : 'The files could not be added.']));
            }}
          >
            Add files…
          </button>
        </div>
      </form>
      {props.sources.extras.length > 0 && (
        <div data-testid="search-extras" style={{ fontSize: 12 }}>
          Added files:{' '}
          <button type="button" disabled={busy} onClick={props.clearExtras} data-testid="search-extras-clear">
            Clear
          </button>
          {props.sources.extras.map((x) => (
            <div key={x.key} data-testid="search-extra">
              {x.name}{' '}
              <button type="button" aria-label={`Remove ${x.name} from the search`} disabled={busy} onClick={() => props.removeExtra(x.key)}>
                ✕
              </button>
            </div>
          ))}
        </div>
      )}
      <div aria-live="polite" data-testid="search-status">
        {busy && `Searching ${progress}…`}
        {!busy && run && `${total} match${total === 1 ? '' : 'es'} in ${run.result.documents.filter((d) => d.hits.length > 0).length} of ${run.result.documents.length} document${run.result.documents.length === 1 ? '' : 's'}${run.result.cancelled ? ' (cancelled)' : ''}`}
      </div>
      {notes.map((n) => (
        <div key={n} role="status" data-testid="search-note" style={{ fontSize: 12 }}>
          {n}
        </div>
      ))}
      <div className="pw-search-results" data-testid="search-results">
        {shown.map((d) => (
          <div key={d.sourceId} data-testid="search-doc">
            <div className="pw-search-doc">
              {d.name} <span className="pw-search-note">— {d.hits.length}{d.truncated ? '+' : ''} match{d.hits.length === 1 ? '' : 'es'}</span>
            </div>
            {d.error && <div className="pw-search-note" data-testid="search-doc-error">Not searched: {d.error}</div>}
            {d.cancelled && !d.error && <div className="pw-search-note">Not searched (cancelled)</div>}
            {d.pagesWithoutText > 0 && (
              <div className="pw-search-note" data-testid="search-no-text">
                {d.pagesWithoutText} of {d.pageCount} page{d.pageCount === 1 ? ' has' : 's have'} no text to search (scanned pages without OCR).
              </div>
            )}
            {d.truncated && <div className="pw-search-note">Showing the first {d.hits.length} matches.</div>}
            {d.textHidden && d.hits.length > 0 && <div className="pw-search-note">Text is not shown: this document does not allow copying its text.</div>}
            {d.hits.map((h) => (
              <button
                key={`${h.page}.${h.occurrence}`}
                type="button"
                className="pw-search-hit-row"
                data-testid="search-hit"
                onClick={() => run && props.onOpenHit(d, h.page, h.occurrence, run.request)}
              >
                <span className="pw-search-note">p. {h.page}</span>{' '}
                {d.textHidden ? <em>match</em> : (<>{h.before}<mark>{h.match}</mark>{h.after}</>)}
              </button>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}
