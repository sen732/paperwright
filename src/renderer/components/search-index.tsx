/** Keeps the search index up to date (the text is read here, where PDFs are opened) and offers its files to a search. */

import type { PdfEngine } from '../../engine/pdf/engine';
import type { SearchSource } from '../../engine/search/multi-search';
import type { SourceFacts } from '../../engine/search/filters';
import { isEncrypted } from '../../engine/security/document';
import type { PaperwrightApi } from '../../shared/ipc';

export interface IndexProgress {
  done: number;
  total: number;
  name: string;
}

/** Reads the text of the files that are new or changed. Returns what the reader should know. */
export async function updateIndex(api: PaperwrightApi, engine: PdfEngine, signal: AbortSignal, onProgress: (p: IndexProgress) => void): Promise<string[]> {
  const { work, unreachable } = await api.searchIndex('scan', null);
  const notes = unreachable.map((n) => `The folder “${n}” could not be reached. What was indexed before is still searched.`);
  let failed = 0;
  for (const [done, file] of work.entries()) {
    if (signal.aborted) return [...notes, `Indexing was stopped after ${done} of ${work.length} files. The rest is read next time.`];
    onProgress({ done, total: work.length, name: file.name });
    let pages: string[] = [];
    let reason: string | null = null;
    try {
      const bytes = await api.searchIndex('read', file.id);
      if (!bytes) reason = 'The file could not be read.';
      else if (await isEncrypted(bytes)) reason = 'The file is encrypted.';
      else {
        const session = await engine.open(bytes);
        try {
          for (let p = 1; p <= session.numPages && !signal.aborted; p++) pages.push(await session.getText(p));
        } finally {
          await session.destroy();
        }
      }
    } catch {
      reason = 'The file is damaged.';
    }
    if (signal.aborted) continue;
    if (reason !== null) ((pages = []), failed++);
    await api.searchIndex('store', { id: file.id, pages, reason });
  }
  if (failed > 0) notes.push(`${failed} file${failed === 1 ? '' : 's'} could not be indexed (encrypted or damaged). Open ${failed === 1 ? 'it' : 'them'} to search ${failed === 1 ? 'it' : 'them'}.`);
  return notes;
}

/** The files of the index as sources for a search. Only filters about a document's details or comments open the files themselves. */
export async function indexSources(api: PaperwrightApi, engine: PdfEngine, isOpen: (fileId: string) => boolean, factsOf: (info: Awaited<ReturnType<Awaited<ReturnType<PdfEngine['open']>>['getInfo']>>) => SourceFacts, annotationPages: (bytes: Uint8Array | null, types: string[]) => Promise<Set<number>>): Promise<SearchSource[]> {
  const list = await api.searchIndex('list', null);
  return list
    .filter((d) => d.openAs === null || !isOpen(d.openAs))
    .map((d) => {
      let text: string[] | null = null;
      return {
        id: `index:${d.id}`,
        name: d.name,
        pageCount: d.pageCount,
        prepare: async () => {
          text = await api.searchIndex('text', d.id);
          if (!text) throw new Error('Its text is missing from the index. Update the index.');
          return text.length;
        },
        getPageText: (p) => Promise.resolve(text?.[p - 1] ?? ''),
        facts: async () => {
          const bytes = await api.searchIndex('read', d.id);
          if (!bytes) throw new Error('The file could not be read.');
          const session = await engine.open(bytes);
          try {
            return factsOf(await session.getInfo());
          } finally {
            await session.destroy();
          }
        },
        annotationPages: async (types) => annotationPages(await api.searchIndex('read', d.id), types),
        close: () => {
          text = null;
        },
      } satisfies SearchSource;
    });
}
