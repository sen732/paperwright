/**
 * Marks search matches in the text layer of a page that is on screen. The text layer is made of one element per piece of text and a
 * line-break element at line ends; their text, joined, is the same text the search read from the document, so the same matcher finds
 * the same places. The matched characters themselves are wrapped in a marking element inside the piece of text (it inherits the
 * piece's position and scale), so the mark covers the word and not the whole line the piece holds (Windows acceptance: searching
 * "Contoso" marked a whole 320 pt line). Nothing in the page is changed; clearing takes the marking elements out again.
 */

import { findMatches, type MatchOptions } from '../../engine/search/text-match';

export const HIT_CLASS = 'pw-search-hit';
export const CURRENT_CLASS = 'pw-search-current';
const MARK_CLASS = 'pw-search-mark';

/** Takes the marking elements out of `root`, leaving the text as it was. */
function unwrapMarks(root: ParentNode): void {
  const parents = new Set<Node>();
  for (const el of Array.from(root.querySelectorAll(`.${MARK_CLASS}`))) {
    const parent = el.parentNode;
    if (!parent) continue;
    while (el.firstChild) parent.insertBefore(el.firstChild, el);
    parent.removeChild(el);
    parents.add(parent);
  }
  for (const p of parents) p.normalize();
}

export function clearHighlights(root: ParentNode): void {
  unwrapMarks(root);
  for (const el of root.querySelectorAll(`.${HIT_CLASS}`)) el.classList.remove(HIT_CLASS, CURRENT_CLASS);
}

/** Wraps the characters [from, to) of `el`'s text in a marking element. */
function wrapRange(el: Element, from: number, to: number, current: boolean): void {
  const doc = el.ownerDocument;
  const walker = doc.createTreeWalker(el, 4 /* NodeFilter.SHOW_TEXT */);
  let offset = 0;
  const pieces: Array<{ node: Text; a: number; b: number }> = [];
  for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
    const len = n.data.length;
    const a = Math.max(from, offset);
    const b = Math.min(to, offset + len);
    if (b > a) pieces.push({ node: n, a: a - offset, b: b - offset });
    offset += len;
  }
  for (const { node, a, b } of pieces) {
    const range = doc.createRange();
    range.setStart(node, a);
    range.setEnd(node, b);
    const mark = doc.createElement('span');
    mark.className = current ? `${MARK_CLASS} ${HIT_CLASS} ${CURRENT_CLASS}` : `${MARK_CLASS} ${HIT_CLASS}`;
    range.surroundContents(mark);
  }
}

/** Marks every match on the page; the `occurrence`-th is the current one. Returns how many matches were found there. */
export function highlightPage(root: ParentNode, page: number, query: string, options: MatchOptions, occurrence: number | null): number {
  const layer = root.querySelector(`.pw-page[data-page="${page}"] .textLayer`);
  if (!layer) return 0;
  clearHighlights(layer);
  const parts: Array<{ el: Element; from: number; to: number }> = [];
  let text = '';
  for (const child of Array.from(layer.children)) {
    if (child.tagName === 'BR') {
      text += '\n';
      continue;
    }
    if (child.classList.contains('endOfContent') || child.tagName !== 'SPAN') continue;
    const t = child.textContent ?? '';
    parts.push({ el: child, from: text.length, to: text.length + t.length });
    text += t;
  }
  const matches = findMatches(text, query, options);
  // per element, the stretches to mark; marked from the last to the first so earlier offsets stay valid
  const todo = new Map<Element, Array<{ a: number; b: number; current: boolean }>>();
  matches.forEach((m, n) => {
    for (const p of parts) {
      if (p.to > m.start && p.from < m.end && p.to > p.from) {
        const list = todo.get(p.el) ?? [];
        list.push({ a: Math.max(m.start, p.from) - p.from, b: Math.min(m.end, p.to) - p.from, current: n === occurrence });
        todo.set(p.el, list);
      }
    }
  });
  for (const [el, list] of todo) for (const r of list.sort((x, y) => y.a - x.a)) wrapRange(el, r.a, r.b, r.current);
  return matches.length;
}

/** Brings the current match into view. */
export function scrollToCurrent(root: ParentNode): boolean {
  const el = root.querySelector(`.${CURRENT_CLASS}`);
  if (!el) return false;
  (el as HTMLElement).scrollIntoView({ block: 'center', inline: 'nearest' });
  return true;
}
