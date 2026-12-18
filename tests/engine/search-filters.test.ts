import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { filterProblem, parseFilterPages, type SearchFilters, type SourceFacts } from '../../src/engine/search/filters';
import { searchSources, type SearchSource } from '../../src/engine/search/multi-search';

function source(name: string, pages: string[], facts?: Partial<SourceFacts>, annotated: Record<string, number[]> = {}): SearchSource & { opened: number } {
  const s = {
    id: name,
    name,
    pageCount: pages.length,
    opened: 0,
    getPageText: async (p: number) => pages[p - 1] ?? '',
    prepare: async () => (s.opened++, pages.length),
    facts: async (): Promise<SourceFacts> => ({ title: null, author: null, subject: null, keywords: null, creationDate: null, modificationDate: null, ...facts }),
    annotationPages: async (types: string[]) => new Set(types.flatMap((t) => annotated[t] ?? [])),
  };
  return s;
}

const run = (sources: SearchSource[], filters?: SearchFilters) => searchSources(sources, 'apple', { matchCase: false, wholeWord: false, ...(filters ? { filters } : {}) });
const counts = (r: Awaited<ReturnType<typeof run>>) => r.documents.map((d) => [d.name, d.hits.map((h) => h.page), d.filteredOut ? 'out' : 'in']);

describe('search filters', () => {
  const a = () => source('report-2024.pdf', ['apple', 'pear', 'apple pie'], { title: 'Fruit report', author: 'Ana', modificationDate: '2024-03-10T09:00:00Z' }, { Highlight: [3], Text: [1] });
  const b = () => source('notes.pdf', ['apple', 'apple'], { title: 'Meeting notes', author: 'Ben', keywords: 'fruit, minutes', modificationDate: '2025-06-01T00:00:00Z' });

  it('without filters everything is searched as before', async () => {
    assert.deepEqual(counts(await run([a(), b()])), [['report-2024.pdf', [1, 3], 'in'], ['notes.pdf', [1, 2], 'in']]);
    assert.deepEqual(counts(await run([a(), b()], {})), [['report-2024.pdf', [1, 3], 'in'], ['notes.pdf', [1, 2], 'in']]);
  });

  it('filters by file name without opening the files that are left out', async () => {
    const sources = [a(), b()];
    const r = await run(sources, { name: 'REPORT' });
    assert.deepEqual(counts(r), [['report-2024.pdf', [1, 3], 'in'], ['notes.pdf', [], 'out']]);
    assert.match(r.documents[1]!.filteredOut!, /name does not contain “REPORT”/);
    assert.equal(sources[1]!.opened, 0, 'a file the name rules out is never opened');
    assert.equal(r.documents[1]!.pagesSearched, 0);
  });

  it('filters by page range, clipped to each document, and rules out a document with none of the pages', async () => {
    const r = await run([a(), b()], { pages: '2-' });
    assert.deepEqual(counts(r), [['report-2024.pdf', [3], 'in'], ['notes.pdf', [2], 'in']]);
    const none = await run([a(), b()], { pages: '3' });
    assert.deepEqual(counts(none), [['report-2024.pdf', [3], 'in'], ['notes.pdf', [], 'out']]);
    assert.match(none.documents[1]!.filteredOut!, /none of the chosen pages/);
  });

  it('filters by what the document says about itself', async () => {
    assert.deepEqual(counts(await run([a(), b()], { metadata: { field: 'author', text: 'ben' } })), [['report-2024.pdf', [], 'out'], ['notes.pdf', [1, 2], 'in']]);
    assert.deepEqual(counts(await run([a(), b()], { metadata: { field: 'any', text: 'fruit' } })), [['report-2024.pdf', [1, 3], 'in'], ['notes.pdf', [1, 2], 'in']]);
    assert.deepEqual(counts(await run([a(), b()], { metadata: { field: 'title', text: 'fruit' } })), [['report-2024.pdf', [1, 3], 'in'], ['notes.pdf', [], 'out']]);
  });

  it('filters by the date a document was last changed, inclusive, and says so for one with no date', async () => {
    assert.deepEqual(counts(await run([a(), b()], { modifiedFrom: '2025-01-01' })), [['report-2024.pdf', [], 'out'], ['notes.pdf', [1, 2], 'in']]);
    assert.deepEqual(counts(await run([a(), b()], { modifiedTo: '2024-03-10' })), [['report-2024.pdf', [1, 3], 'in'], ['notes.pdf', [], 'out']]);
    assert.deepEqual(counts(await run([a(), b()], { modifiedFrom: '2024-03-10', modifiedTo: '2024-03-10' })).map((x) => x[2]), ['in', 'out']);
    const undated = await run([source('x.pdf', ['apple'])], { modifiedFrom: '2000-01-01' });
    assert.match(undated.documents[0]!.filteredOut!, /does not say when it was changed/);
  });

  it('searches only pages that carry the chosen kinds of annotation, alone or with a page range', async () => {
    assert.deepEqual(counts(await run([a(), b()], { annotationTypes: ['Highlight'] })), [['report-2024.pdf', [3], 'in'], ['notes.pdf', [], 'out']]);
    assert.deepEqual(counts(await run([a()], { annotationTypes: ['Highlight', 'Text'] })), [['report-2024.pdf', [1, 3], 'in']]);
    const both = await run([a()], { annotationTypes: ['Highlight', 'Text'], pages: '2-3' });
    assert.deepEqual(counts(both), [['report-2024.pdf', [3], 'in']]);
    assert.equal(both.documents[0]!.pagesSearched, 1, 'only the page that matches both filters was read');
  });

  it('combines filters, and a source that cannot answer a question is left out with that reason', async () => {
    const r = await run([a(), b()], { name: '.pdf', metadata: { field: 'author', text: 'ana' }, pages: '1' });
    assert.deepEqual(counts(r), [['report-2024.pdf', [1], 'in'], ['notes.pdf', [], 'out']]);
    const blind: SearchSource = { id: 'z', name: 'z.pdf', pageCount: 1, getPageText: async () => 'apple' };
    assert.match((await run([blind], { metadata: { field: 'any', text: 'x' } })).documents[0]!.filteredOut!, /information cannot be read/);
    assert.match((await run([blind], { annotationTypes: ['Ink'] })).documents[0]!.filteredOut!, /annotations cannot be read/);
  });

  it('reads page ranges leniently but rejects nonsense, and checks the filters before a search starts', () => {
    assert.deepEqual(parseFilterPages('1-3, 7, 10-', 12), [1, 2, 3, 7, 10, 11, 12]);
    assert.deepEqual(parseFilterPages('5-9', 6), [5, 6]);
    assert.deepEqual(parseFilterPages('-3', 10), [1, 2, 3]);
    assert.deepEqual(parseFilterPages(' ', 10), []);
    for (const bad of ['abc', '3-1', '0', '1..3', '2-x']) assert.throws(() => parseFilterPages(bad, 10), /page/, bad);
    assert.equal(filterProblem({ pages: '1-2' }), null);
    assert.match(filterProblem({ pages: 'x' })!, /not a page/);
    assert.match(filterProblem({ modifiedFrom: '10/12/2024' })!, /yyyy-mm-dd/);
    assert.match(filterProblem({ modifiedFrom: '2025-01-02', modifiedTo: '2025-01-01' })!, /after/);
  });
});
