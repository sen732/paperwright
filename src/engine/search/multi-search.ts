/**
 * Searching several documents. Each source gives the text of its pages (pdf.js text, which includes the invisible text layer that
 * OCR software adds to scanned pages). Pages that have no text at all are counted and reported, never silently treated as
 * "no match": a scanned page without OCR cannot be searched and the result list says so.
 */

import { factsVerdict, filtersActive, needsFacts, nameVerdict, parseFilterPages, type SearchFilters, type SourceFacts } from './filters';
import { findMatches, snippet, type MatchOptions } from './text-match';

export interface SearchSource {
  id: string;
  name: string;
  pageCount: number;
  /** 1-based page. */
  getPageText(page: number): Promise<string>;
  /** When the document does not allow copying its text, no part of the text is shown in the results. */
  hideText?: boolean;
  /** Opens the document and returns its page count, for a source whose pages are not known beforehand. */
  prepare?(): Promise<number>;
  /** The document's own information, for filters on what a document says about itself. Only asked for when such a filter is on. */
  facts?(): Promise<SourceFacts>;
  /** 1-based pages that carry at least one annotation of these kinds. Only asked for when that filter is on. */
  annotationPages?(types: string[]): Promise<Set<number>>;
  /** Called once the document has been searched (to release what was opened for it). */
  close?(): Promise<void> | void;
}

export interface SearchHit {
  page: number;
  /** Which match on the page (0-based), counting only this search's matches. */
  occurrence: number;
  before: string;
  match: string;
  after: string;
}

export interface DocumentResult {
  sourceId: string;
  name: string;
  pageCount: number;
  pagesSearched: number;
  /** Pages with no text at all (scanned images without OCR, or empty pages). */
  pagesWithoutText: number;
  hits: SearchHit[];
  /** The search of this document stopped at the hit limit. */
  truncated: boolean;
  textHidden: boolean;
  /** The document was left out because of the filters (and why). It was not searched, so it says nothing about matches. */
  filteredOut?: string;
  /** The document could not be searched (and why). */
  error?: string;
  cancelled?: boolean;
}

export interface SearchRun {
  query: string;
  options: MatchOptions;
  documents: DocumentResult[];
  totalHits: number;
  cancelled: boolean;
}

export interface SearchParams extends MatchOptions {
  filters?: SearchFilters;
  maxHitsPerDocument?: number;
  signal?: AbortSignal;
  onDocument?(result: DocumentResult, done: number, total: number): void;
}

export const DEFAULT_MAX_HITS = 500;

export async function searchSources(sources: SearchSource[], query: string, params: SearchParams): Promise<SearchRun> {
  const max = params.maxHitsPerDocument ?? DEFAULT_MAX_HITS;
  const documents: DocumentResult[] = [];
  let cancelled = false;
  for (const [n, source] of sources.entries()) {
    const result: DocumentResult = { sourceId: source.id, name: source.name, pageCount: source.pageCount, pagesSearched: 0, pagesWithoutText: 0, hits: [], truncated: false, textHidden: source.hideText === true };
    try {
      const filters = filtersActive(params.filters) ? params.filters : undefined;
      const byName = nameVerdict(filters, source.name);
      if (byName) result.filteredOut = byName;
      if (!result.filteredOut) {
        if (source.prepare) result.pageCount = await source.prepare();
        if (needsFacts(filters)) {
          if (!source.facts) result.filteredOut = 'its information cannot be read';
          else result.filteredOut = factsVerdict(filters, await source.facts()) ?? undefined;
        }
      }
      let pages: number[] | null = null;
      if (!result.filteredOut && filters) {
        if ((filters.pages ?? '').trim() !== '') pages = parseFilterPages(filters.pages!, result.pageCount);
        if ((filters.annotationTypes?.length ?? 0) > 0) {
          if (!source.annotationPages) result.filteredOut = 'its annotations cannot be read';
          else {
            const carrying = await source.annotationPages(filters.annotationTypes!);
            pages = (pages ?? Array.from({ length: result.pageCount }, (_, i) => i + 1)).filter((p) => carrying.has(p));
          }
        }
        if (!result.filteredOut && pages && pages.length === 0) result.filteredOut = (filters.annotationTypes?.length ?? 0) > 0 ? 'no page of it has those kinds of annotation in the chosen pages' : 'it has none of the chosen pages';
      }
      for (const page of result.filteredOut ? [] : (pages ?? Array.from({ length: result.pageCount }, (_, i) => i + 1))) {
        if (params.signal?.aborted) {
          cancelled = true;
          result.cancelled = true;
          break;
        }
        const text = await source.getPageText(page);
        result.pagesSearched++;
        if (text.trim().length === 0) result.pagesWithoutText++;
        const found = findMatches(text, query, params, max - result.hits.length + 1);
        for (const [occurrence, m] of found.entries()) {
          if (result.hits.length >= max) {
            result.truncated = true;
            break;
          }
          const s = result.textHidden ? { before: '', match: '', after: '' } : snippet(text, m);
          result.hits.push({ page, occurrence, ...s });
        }
        if (result.truncated) break;
      }
    } catch (error) {
      result.error = error instanceof Error ? error.message : 'The document could not be searched.';
    } finally {
      try {
        await source.close?.();
      } catch {
        /* nothing to do */
      }
    }
    documents.push(result);
    params.onDocument?.(result, n + 1, sources.length);
    if (cancelled) {
      // the documents after this one were not searched
      for (const rest of sources.slice(n + 1)) documents.push({ sourceId: rest.id, name: rest.name, pageCount: rest.pageCount, pagesSearched: 0, pagesWithoutText: 0, hits: [], truncated: false, textHidden: false, cancelled: true });
      break;
    }
  }
  return { query, options: { matchCase: params.matchCase, wholeWord: params.wholeWord }, documents, totalHits: documents.reduce((s, d) => s + d.hits.length, 0), cancelled };
}
