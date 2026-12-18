/**
 * Filters for a search across documents: which files (by name, by what their information says, by when they were last
 * changed), which pages (a page range, or only pages carrying certain kinds of comments or marks).
 *
 * A document that is left out says why; it is never counted as "searched, nothing found".
 */

export const ANNOTATION_FILTER_TYPES = ['Highlight', 'Underline', 'StrikeOut', 'Squiggly', 'Text', 'FreeText', 'Square', 'Circle', 'Line', 'Ink', 'Stamp', 'Link', 'FileAttachment', 'Widget'] as const;
export type AnnotationFilterType = (typeof ANNOTATION_FILTER_TYPES)[number];

export type MetadataField = 'any' | 'title' | 'author' | 'subject' | 'keywords';

export interface SearchFilters {
  /** Only files whose name contains this (case does not matter). */
  name?: string;
  /** Only these pages of every document, for example `1-3, 7, 10-`. Pages a document does not have are ignored. */
  pages?: string;
  /** Only documents whose information holds this text. */
  metadata?: { field: MetadataField; text: string };
  /** Inclusive, `yyyy-mm-dd`. Uses the date the document says it was last changed, else created. */
  modifiedFrom?: string;
  modifiedTo?: string;
  /** Only pages that carry at least one of these kinds of annotation. */
  annotationTypes?: AnnotationFilterType[];
}

export interface SourceFacts {
  title: string | null;
  author: string | null;
  subject: string | null;
  keywords: string | null;
  creationDate: string | null;
  modificationDate: string | null;
}

export function filtersActive(f: SearchFilters | undefined): boolean {
  return !!f && ((f.name ?? '').trim() !== '' || (f.pages ?? '').trim() !== '' || (f.metadata?.text ?? '').trim() !== '' || !!f.modifiedFrom || !!f.modifiedTo || (f.annotationTypes?.length ?? 0) > 0);
}

/** Parses `1-3, 7, 10-` into 1-based pages (ascending, no repeats), keeping only pages up to `pageCount`. Throws a plain sentence when the text is malformed. */
export function parseFilterPages(text: string, pageCount: number): number[] {
  const out = new Set<number>();
  for (const raw of text.split(',')) {
    const part = raw.trim();
    if (part === '') continue;
    const m = /^(\d+)?\s*(-)?\s*(\d+)?$/.exec(part);
    if (!m || (m[1] === undefined && m[3] === undefined)) throw new Error(`“${part.slice(0, 20)}” is not a page or a range of pages.`);
    const a = m[1] !== undefined ? Number(m[1]) : 1;
    const b = m[2] ? (m[3] !== undefined ? Number(m[3]) : pageCount) : a;
    if (a < 1 || (m[2] && m[3] !== undefined && b < a)) throw new Error(`“${part}” is not a valid range of pages.`);
    for (let p = a; p <= Math.min(b, pageCount); p++) out.add(p);
  }
  return [...out].sort((x, y) => x - y);
}

/** What is wrong with the filters themselves (so the panel can say so before searching), or null. */
export function filterProblem(f: SearchFilters | undefined): string | null {
  if (!f) return null;
  if ((f.pages ?? '').trim() !== '') {
    try {
      parseFilterPages(f.pages!, 1_000_000);
    } catch (e) {
      return e instanceof Error ? e.message : 'The pages are not valid.';
    }
  }
  for (const [label, d] of [['from', f.modifiedFrom], ['to', f.modifiedTo]] as const) {
    if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) return `The “changed ${label}” date must be written yyyy-mm-dd.`;
  }
  if (f.modifiedFrom && f.modifiedTo && f.modifiedFrom > f.modifiedTo) return 'The “changed from” date is after the “changed to” date.';
  return null;
}

/** Whether the file name passes (checked before the file is opened). Returns the reason it does not, or null. */
export function nameVerdict(f: SearchFilters | undefined, name: string): string | null {
  const wanted = (f?.name ?? '').trim().toLowerCase();
  return wanted === '' || name.toLowerCase().includes(wanted) ? null : `its name does not contain “${(f?.name ?? '').trim()}”`;
}

export function needsFacts(f: SearchFilters | undefined): boolean {
  return !!f && ((f.metadata?.text ?? '').trim() !== '' || !!f.modifiedFrom || !!f.modifiedTo);
}

/** Whether the document's own information passes. Returns the reason it does not, or null. */
export function factsVerdict(f: SearchFilters | undefined, facts: SourceFacts): string | null {
  if (!f) return null;
  const wanted = (f.metadata?.text ?? '').trim().toLowerCase();
  if (wanted !== '') {
    const field = f.metadata!.field;
    const values = field === 'any' ? [facts.title, facts.author, facts.subject, facts.keywords] : [facts[field]];
    if (!values.some((v) => (v ?? '').toLowerCase().includes(wanted))) return `its ${field === 'any' ? 'information' : field} does not contain “${f.metadata!.text.trim()}”`;
  }
  if (f.modifiedFrom || f.modifiedTo) {
    const stamp = facts.modificationDate ?? facts.creationDate;
    if (!stamp) return 'it does not say when it was changed';
    const day = stamp.slice(0, 10);
    if (f.modifiedFrom && day < f.modifiedFrom) return `it was last changed on ${day}, before ${f.modifiedFrom}`;
    if (f.modifiedTo && day > f.modifiedTo) return `it was last changed on ${day}, after ${f.modifiedTo}`;
  }
  return null;
}
