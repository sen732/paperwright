import { useEffect, useRef, useState } from 'react';
import type { IndexStatus } from '../../shared/ipc';
import type { IndexProgress } from './search-index';
import { regexProblem } from '../../engine/search/text-match';
import type { DocumentResult, SearchRun, SearchSource } from '../../engine/search/multi-search';
import { ANNOTATION_FILTER_TYPES, filterProblem, filtersActive, type AnnotationFilterType, type MetadataField, type SearchFilters } from '../../engine/search/filters';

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
  filters?: SearchFilters;
  /** Also search the files of the indexed folders. */
  indexed?: boolean;
}

export interface SearchPanelProps {
  index: {
    status(): Promise<IndexStatus | null>;
    addFolder(): Promise<IndexStatus | null>;
    removeFolder(id: string | null): Promise<IndexStatus | null>;
    update(signal: AbortSignal, onProgress: (p: IndexProgress) => void): Promise<string[]>;
  };
  hidden: boolean;
  sources: SearchSourceSet;
  inputRef: React.RefObject<HTMLInputElement | null>;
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
  const [name, setName] = useState('');
  const [pages, setPages] = useState('');
  const [metaField, setMetaField] = useState<MetadataField>('any');
  const [metaText, setMetaText] = useState('');
  const [changedFrom, setChangedFrom] = useState('');
  const [changedTo, setChangedTo] = useState('');
  const [kinds, setKinds] = useState<AnnotationFilterType[]>([]);
  const filters: SearchFilters = {
    ...(name.trim() ? { name } : {}),
    ...(pages.trim() ? { pages } : {}),
    ...(metaText.trim() ? { metadata: { field: metaField, text: metaText } } : {}),
    ...(changedFrom ? { modifiedFrom: changedFrom } : {}),
    ...(changedTo ? { modifiedTo: changedTo } : {}),
    ...(kinds.length > 0 ? { annotationTypes: kinds } : {}),
  };
  const filterError = filterProblem(filters);
  const regexError = regex && query.trim() !== '' ? regexProblem(query) : null;
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState('');
  const [run, setRun] = useState<{ result: SearchRun; request: SearchRequest } | null>(null);
  const [partial, setPartial] = useState<DocumentResult[]>([]);
  const [notes, setNotes] = useState<string[]>([]);
  const abort = useRef<AbortController | null>(null);
  const [index, setIndex] = useState<IndexStatus | null>(null);
  const [indexed, setIndexed] = useState(true);
  useEffect(() => {
    if (!props.hidden && index === null) void props.index.status().then(setIndex, () => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.hidden]);
  const hasIndex = (index?.folders.length ?? 0) > 0;
  const refreshIndex = async (signal: AbortSignal): Promise<void> => {
    const said = await props.index.update(signal, (p) => setProgress(`Indexing ${p.name} (${p.done + 1} of ${p.total})`));
    setIndex(await props.index.status());
    setNotes(said);
  };
  /** Runs one piece of work on the index with the Cancel button at hand. */
  const indexWork = async (task: (signal: AbortSignal) => Promise<void>): Promise<void> => {
    const ac = new AbortController();
    abort.current = ac;
    setBusy(true);
    setNotes([]);
    try {
      await task(ac.signal);
    } catch (e) {
      setNotes([e instanceof Error ? e.message : 'The index could not be changed.']);
    } finally {
      setBusy(false);
      setProgress('');
      abort.current = null;
    }
  };

  const start = async (): Promise<void> => {
    if (busy || query.trim() === '' || regexError || filterError) return;
    const request: SearchRequest = { query, matchCase, wholeWord, regex, ...(filtersActive(filters) ? { filters } : {}), ...(hasIndex && indexed ? { indexed: true } : {}) };
    const ac = new AbortController();
    abort.current = ac;
    setBusy(true);
    setRun(null);
    setPartial([]);
    setNotes([]);
    props.onClear();
    try {
      if (request.indexed) await refreshIndex(ac.signal);
      const result = await props.run(request, ac.signal, (r, done, total) => {
        setProgress(`Searching ${r.name} (${done} of ${total})`);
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
        <details data-testid="search-filters">
          <summary>Filters{filtersActive(filters) ? ' (on)' : ''}</summary>
          <div style={{ display: 'grid', gap: 4 }}>
            <label>File name contains<input data-testid="filter-name" value={name} maxLength={100} onChange={(e) => setName(e.target.value)} /></label>
            <label>Only pages<input data-testid="filter-pages" value={pages} placeholder="for example 1-3, 7, 10-" maxLength={100} onChange={(e) => setPages(e.target.value)} /></label>
            <label>
              Document information
              <select data-testid="filter-meta-field" value={metaField} onChange={(e) => setMetaField(e.target.value as MetadataField)}>
                <option value="any">Any (title, author, subject, keywords)</option>
                <option value="title">Title</option>
                <option value="author">Author</option>
                <option value="subject">Subject</option>
                <option value="keywords">Keywords</option>
              </select>
            </label>
            <input data-testid="filter-meta-text" aria-label="Document information contains" value={metaText} maxLength={100} placeholder="contains…" onChange={(e) => setMetaText(e.target.value)} />
            <label>Changed from<input type="date" data-testid="filter-from" value={changedFrom} onChange={(e) => setChangedFrom(e.target.value)} /></label>
            <label>Changed to<input type="date" data-testid="filter-to" value={changedTo} onChange={(e) => setChangedTo(e.target.value)} /></label>
            <fieldset>
              <legend>Only pages with these annotations</legend>
              {ANNOTATION_FILTER_TYPES.map((t) => (
                <label key={t} style={{ display: 'inline-block', marginRight: 8 }}>
                  <input type="checkbox" aria-label={`Filter pages with ${t === 'Text' ? 'note' : t === 'Widget' ? 'form field' : t} annotations`} data-testid={`filter-annot-${t}`} checked={kinds.includes(t)} onChange={(e) => setKinds((cur) => (e.target.checked ? [...cur, t] : cur.filter((k) => k !== t)))} /> {t === 'Text' ? 'Note' : t === 'Widget' ? 'Form field' : t}
                </label>
              ))}
            </fieldset>
            <button type="button" data-testid="filter-clear" disabled={!filtersActive(filters)} onClick={() => { setName(''); setPages(''); setMetaText(''); setMetaField('any'); setChangedFrom(''); setChangedTo(''); setKinds([]); }}>Clear filters</button>
          </div>
        </details>
        {filterError && <div role="alert" data-testid="filter-error" style={{ fontSize: 12 }}>{filterError}</div>}
        <div>
          {busy ? (
            <button type="button" data-testid="search-cancel" onClick={() => abort.current?.abort()}>
              Cancel
            </button>
          ) : (
            <button type="submit" data-testid="search-run" disabled={query.trim() === '' || regexError !== null || filterError !== null}>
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
      <details data-testid="search-index">
        <summary>Folder index{hasIndex ? ` (${index?.documents} file${index?.documents === 1 ? '' : 's'})` : ''}</summary>
        <div className="pw-search-note">Keeps the text of the PDFs in a folder on this computer, so that all of them are searched at once. Removing a folder deletes the text kept for it. The files are never changed.</div>
        {hasIndex && (
          <label>
            <input type="checkbox" data-testid="search-indexed" checked={indexed} onChange={(e) => setIndexed(e.target.checked)} /> Search the indexed folders too
          </label>
        )}
        {index?.folders.map((f) => (
          <div key={f.id} data-testid="index-folder">
            {f.name}: {f.documents} file{f.documents === 1 ? '' : 's'}{f.skipped > 0 ? `, ${f.skipped} not readable` : ''}{' '}
            <button type="button" aria-label={`Remove the folder ${f.name} from the index`} disabled={busy} onClick={() => void indexWork(async () => setIndex(await props.index.removeFolder(f.id)))}>✕</button>
          </div>
        ))}
        <button type="button" data-testid="index-add" disabled={busy} onClick={() => void indexWork(async (signal) => { const s = await props.index.addFolder(); if (s) (setIndex(s), await refreshIndex(signal)); })}>Add a folder…</button>{' '}
        {hasIndex && <button type="button" data-testid="index-update" disabled={busy} onClick={() => void indexWork(refreshIndex)}>Update now</button>}
      </details>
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
        {busy && `${progress || 'Searching'}…`}
        {!busy && run && `${total} match${total === 1 ? '' : 'es'} in ${run.result.documents.filter((d) => d.hits.length > 0).length} of ${run.result.documents.length} document${run.result.documents.length === 1 ? '' : 's'}${run.result.documents.some((d) => d.filteredOut) ? `, ${run.result.documents.filter((d) => d.filteredOut).length} left out by the filters` : ''}${run.result.cancelled ? ' (cancelled)' : ''}`}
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
            {d.filteredOut && <div className="pw-search-note" data-testid="search-doc-filtered">Left out by the filters: {d.filteredOut}.</div>}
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
