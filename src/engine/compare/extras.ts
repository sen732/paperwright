/**
 * What two documents carry besides the content of their pages: comments, form fields, bookmarks, attached files and the document
 * properties. Read once from each document and compared after its pages were paired, so that a comment on a page that moved is
 * looked for on the page it moved to.
 *
 * These findings are kept apart from the differences of the pages: two documents whose pages are the same stay "the same" there.
 */

import type { PDFDocument } from 'pdf-lib';
import { listAnnotations } from '../edit/annotations';
import { extractAttachment, listAttachments } from '../edit/attachments';
import { readBookmarks, type BookmarkNode } from '../edit/bookmarks';
import { listFormFields, type FormValue } from '../edit/forms';
import type { Box, DocumentExtras, ExtraChange, ExtraGroup } from './types';

const MAX_COMMENTS = 20_000;
const MAX_HASHED = 100 * 1024 * 1024;

const COMMENT_NAMES: Record<string, string> = { Text: 'Note', FreeText: 'Text box', Highlight: 'Highlight', Underline: 'Underline', StrikeOut: 'Strikeout', Squiggly: 'Squiggly underline', Ink: 'Drawing', Line: 'Line', Square: 'Rectangle', Circle: 'Ellipse', Polygon: 'Polygon', PolyLine: 'Line of several parts', Stamp: 'Stamp', Caret: 'Insertion mark', FileAttachment: 'Attached file note', Redact: 'Redaction mark' };

async function digest(bytes: Uint8Array): Promise<string> {
  const hash = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes.slice()));
  return Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('');
}

export const valueText = (v: FormValue): string => (typeof v === 'boolean' ? (v ? 'ticked' : 'not ticked') : Array.isArray(v) ? v.join(', ') : v);

export async function readExtras(doc: PDFDocument): Promise<DocumentExtras> {
  const problems: string[] = [];
  const attempt = <T>(what: string, empty: T, read: () => T): T => {
    try {
      return read();
    } catch {
      problems.push(`the ${what} could not be read`);
      return empty;
    }
  };
  const rotations = doc.getPages().map((p) => ((p.getRotation().angle % 360) + 360) % 360);
  const comments = attempt('comments', [], () => listAnnotations(doc, rotations));
  if (comments.length > MAX_COMMENTS) problems.push(`only the first ${MAX_COMMENTS} comments are compared`);
  const bookmarks: DocumentExtras['bookmarks'] = [];
  const visit = (nodes: BookmarkNode[], path: string[]): void => {
    for (const n of nodes) {
      bookmarks.push({ title: n.title, path, page: n.page });
      visit(n.children, [...path, n.title]);
    }
  };
  attempt('bookmarks', undefined, () => visit(readBookmarks(doc).nodes, []));
  const files: DocumentExtras['files'] = [];
  for (const a of attempt('attached files', [], () => listAttachments(doc))) {
    let hash: string | null = null;
    if (!a.external && !a.problem && (a.actualSize ?? 0) <= MAX_HASHED) {
      const bytes = attempt(`attached file ${a.fileName}`, null, () => extractAttachment(doc, a.id).bytes);
      if (bytes) hash = await digest(bytes);
    }
    files.push({ name: a.fileName, size: a.actualSize ?? a.declaredSize, hash, description: a.description });
  }
  return {
    comments: comments.slice(0, MAX_COMMENTS).map((c) => ({ page: c.page, type: c.subtype, text: c.contents.trim(), author: c.author, colour: c.color ? [c.color.r, c.color.g, c.color.b].map((v) => Math.round(v * 255)).join(',') : '', opacity: c.opacity, rect: c.rect })),
    fields: attempt('form fields', [], () => listFormFields(doc)).map((f) => ({ name: f.name, type: f.type, value: valueText(f.value), hidden: f.password, options: f.options, required: f.required, readOnly: f.readOnly, page: f.widgets[0]?.page ?? null, rect: f.widgets[0]?.rect ?? null })),
    bookmarks,
    files,
    properties: attempt<Record<string, string>>('document properties', {}, () => ({ Title: doc.getTitle() ?? '', Author: doc.getAuthor() ?? '', Subject: doc.getSubject() ?? '', Keywords: doc.getKeywords() ?? '' })),
    problems,
  };
}

const near = (a: Box, b: Box, by: number): boolean => Math.abs(a.x - b.x) <= by && Math.abs(a.y - b.y) <= by && Math.abs(a.width - b.width) <= by && Math.abs(a.height - b.height) <= by;
const quote = (s: string): string => (s ? `“${s.length > 200 ? `${s.slice(0, 200)}…` : s}”` : 'no text');

/** Pairs the items of two lists: each test in turn is tried on what the tests before it left over. */
function pairUp<T>(a: readonly T[], b: readonly T[], tests: Array<(x: T, y: T) => boolean>): { pairs: Array<[T, T]>; onlyA: T[]; onlyB: T[] } {
  const pairs: Array<[T, T]> = [];
  let left = [...a];
  const right = [...b];
  for (const test of tests) {
    left = left.filter((x) => {
      const at = right.findIndex((y) => test(x, y));
      if (at < 0) return true;
      pairs.push([x, right[at] as T]);
      right.splice(at, 1);
      return false;
    });
  }
  return { pairs, onlyA: left, onlyB: right };
}

/** `pageInB`: for each page of the first document its counterpart in the second, or null. */
export function compareExtras(A: DocumentExtras, B: DocumentExtras, pageInB: ReadonlyMap<number, number | null>): ExtraChange[] {
  const out: ExtraChange[] = [];
  const add = (group: ExtraGroup, change: ExtraChange['change'], detail: string, pageA: number | null = null, pageB: number | null = null, before = '', after = ''): void => {
    out.push({ id: out.length, group, change, detail, pageA: pageA === null ? null : pageA + 1, pageB: pageB === null ? null : pageB + 1, before, after });
  };

  // comments: the same place and words, then the same place, then the same words elsewhere on the page
  type Comment = DocumentExtras['comments'][number];
  const byPage = (list: Comment[]): Map<number, Comment[]> => {
    const m = new Map<number, Comment[]>();
    for (const c of list) m.set(c.page, [...(m.get(c.page) ?? []), c]);
    return m;
  };
  const commentsA = byPage(A.comments);
  const commentsB = byPage(B.comments);
  const name = (c: Comment): string => COMMENT_NAMES[c.type] ?? c.type;
  const by = (c: Comment): string => (c.author ? ` by ${c.author}` : '');
  const seenB = new Set<number>();
  for (const [page, list] of commentsA) {
    const pb = pageInB.get(page) ?? null;
    const others = pb === null ? [] : (commentsB.get(pb) ?? []);
    if (pb !== null) seenB.add(pb);
    const same = (x: Comment, y: Comment): boolean => x.type === y.type;
    const { pairs, onlyA, onlyB } = pairUp(list, others, [
      (x, y) => same(x, y) && x.text === y.text && near(x.rect, y.rect, 1),
      (x, y) => same(x, y) && near(x.rect, y.rect, 3),
      (x, y) => same(x, y) && x.text !== '' && x.text === y.text && x.author === y.author,
    ]);
    for (const [x, y] of pairs) {
      const what: string[] = [];
      if (x.text !== y.text) what.push(`the words changed from ${quote(x.text)} to ${quote(y.text)}`);
      if (x.author !== y.author) what.push(`the author changed from ${x.author || 'nobody'} to ${y.author || 'nobody'}`);
      if (x.colour !== y.colour || Math.abs(x.opacity - y.opacity) > 0.01) what.push('the colour or opacity changed');
      if (!near(x.rect, y.rect, 3)) what.push('it was moved or resized');
      if (what.length > 0) add('comment', 'changed', `${name(x)}${by(x)}${x.text === y.text && x.text ? ` ${quote(x.text)}` : ''}: ${what.join('; ')}`, page, pb, x.text, y.text);
    }
    for (const x of onlyA) add('comment', 'removed', `${name(x)}${by(x)}: ${quote(x.text)}`, page, null, x.text, '');
    for (const y of onlyB) add('comment', 'added', `${name(y)}${by(y)}: ${quote(y.text)}`, null, pb, '', y.text);
  }
  for (const [page, list] of commentsB) if (!seenB.has(page)) for (const y of list) add('comment', 'added', `${name(y)}${by(y)}: ${quote(y.text)}`, null, page, '', y.text);

  // form fields go by their names
  const fieldsB = new Map(B.fields.map((f) => [f.name, f] as const));
  const fieldsA = new Set(A.fields.map((f) => f.name));
  for (const x of A.fields) {
    const y = fieldsB.get(x.name);
    if (!y) {
      add('field', 'removed', `Field “${x.name}” (${x.type})`, x.page, null, x.hidden ? '' : x.value);
      continue;
    }
    const what: string[] = [];
    const hidden = x.hidden || y.hidden;
    if (x.type !== y.type) what.push(`it changed from ${x.type} to ${y.type}`);
    if (x.value !== y.value) what.push(hidden ? 'its value changed (a password field, so it is not shown)' : `its value changed from ${x.value ? quote(x.value) : 'empty'} to ${y.value ? quote(y.value) : 'empty'}`);
    if (x.options.join('\n') !== y.options.join('\n')) what.push('its choices changed');
    if (x.required !== y.required) what.push(y.required ? 'it is now required' : 'it is no longer required');
    if (x.readOnly !== y.readOnly) what.push(y.readOnly ? 'it is now read-only' : 'it is no longer read-only');
    if (x.rect && y.rect && x.page !== null && (pageInB.get(x.page) !== y.page || !near(x.rect, y.rect, 1.5))) what.push('it was moved or resized');
    if (what.length > 0) add('field', 'changed', `Field “${x.name}”: ${what.join('; ')}`, x.page, y.page, hidden ? '' : x.value, hidden ? '' : y.value);
  }
  for (const y of B.fields) if (!fieldsA.has(y.name)) add('field', 'added', `Field “${y.name}” (${y.type})`, null, y.page, '', y.hidden ? '' : y.value);

  // bookmarks: the same place in the tree and title, then the same place in the tree and page (renamed)
  type Mark = DocumentExtras['bookmarks'][number];
  const at = (m: Mark): string => m.path.join('\u0000');
  const target = (p: number | null): number | null => (p === null ? null : (pageInB.get(p) ?? null));
  const marks = pairUp<Mark & { side: 'a' | 'b' }>(A.bookmarks.map((m) => ({ ...m, side: 'a' as const })), B.bookmarks.map((m) => ({ ...m, side: 'b' as const })), [
    (x, y) => x.title === y.title && at(x) === at(y) && target(x.page) === y.page,
    (x, y) => x.title === y.title && at(x) === at(y),
    (x, y) => x.title === y.title && target(x.page) === y.page,
    (x, y) => at(x) === at(y) && x.page !== null && target(x.page) === y.page,
  ]);
  const opens = (p: number | null): string => (p === null ? 'no page' : `page ${p + 1}`);
  for (const [x, y] of marks.pairs) {
    if (x.title !== y.title) add('bookmark', 'changed', `Bookmark renamed from ${quote(x.title)} to ${quote(y.title)}`, x.page, y.page, x.title, y.title);
    else if (at(x) !== at(y) && x.path.length !== y.path.length) add('bookmark', 'changed', `Bookmark ${quote(x.title)} is at another level`, x.page, y.page, x.title, y.title);
    else if (target(x.page) !== y.page) add('bookmark', 'changed', `Bookmark ${quote(x.title)} opened ${opens(x.page)} and now opens ${opens(y.page)}`, x.page, y.page, x.title, y.title);
  }
  for (const x of marks.onlyA) add('bookmark', 'removed', `Bookmark ${quote(x.title)}`, x.page, null, x.title, '');
  for (const y of marks.onlyB) add('bookmark', 'added', `Bookmark ${quote(y.title)}`, null, y.page, '', y.title);

  // attached files
  const files = pairUp(A.files, B.files, [
    (x, y) => x.name === y.name && x.hash !== null && x.hash === y.hash,
    (x, y) => x.name === y.name,
    (x, y) => x.hash !== null && x.hash === y.hash,
  ]);
  for (const [x, y] of files.pairs) {
    if (x.name !== y.name) add('file', 'changed', `Attached file renamed from ${quote(x.name)} to ${quote(y.name)}; its content is the same`, null, null, x.name, y.name);
    else if (x.hash !== null && y.hash !== null ? x.hash !== y.hash : x.size !== y.size) add('file', 'changed', `Attached file ${quote(x.name)} has other content (${x.size ?? '?'} and ${y.size ?? '?'} bytes)`, null, null, x.name, y.name);
    else if (x.description !== y.description) add('file', 'changed', `The description of the attached file ${quote(x.name)} changed from ${quote(x.description)} to ${quote(y.description)}`, null, null, x.description, y.description);
  }
  for (const x of files.onlyA) add('file', 'removed', `Attached file ${quote(x.name)}`, null, null, x.name, '');
  for (const y of files.onlyB) add('file', 'added', `Attached file ${quote(y.name)}`, null, null, '', y.name);

  for (const key of Object.keys({ ...A.properties, ...B.properties })) {
    const x = A.properties[key] ?? '';
    const y = B.properties[key] ?? '';
    if (x !== y) add('property', x === '' ? 'added' : y === '' ? 'removed' : 'changed', `${key}: ${x ? quote(x) : 'empty'} in the first, ${y ? quote(y) : 'empty'} in the second`, null, null, x, y);
  }
  return out;
}
