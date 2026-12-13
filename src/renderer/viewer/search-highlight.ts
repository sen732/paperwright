/**
 * Marks search matches in the text layer of a page that is on screen. The text layer is made of one element per piece of text and a
 * line-break element at line ends; their text, joined, is the same text the search read from the document, so the same matcher finds
 * the same places. Only the elements that hold part of a match get a background; nothing in the page is changed.
 */

import { findMatches, type MatchOptions } from '../../engine/search/text-match';

export const HIT_CLASS = 'pw-search-hit';
export const CURRENT_CLASS = 'pw-search-current';

export function clearHighlights(root: ParentNode): void {
  for (const el of root.querySelectorAll(`.${HIT_CLASS}`)) el.classList.remove(HIT_CLASS, CURRENT_CLASS);
}

/** Marks every match on the page; the `occurrence`-th is the current one. Returns how many matches were found there. */
export function highlightPage(root: ParentNode, page: number, query: string, options: MatchOptions, occurrence: number | null): number {
  const layer = root.querySelector(`.pw-page[data-page="${page}"] .textLayer`);
  if (!layer) return 0;
  const parts: Array<{ el: Element | null; from: number; to: number }> = [];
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
  for (const p of parts) p.el?.classList.remove(HIT_CLASS, CURRENT_CLASS);
  const matches = findMatches(text, query, options);
  matches.forEach((m, n) => {
    for (const p of parts) {
      if (p.to > m.start && p.from < m.end && p.to > p.from) {
        p.el?.classList.add(HIT_CLASS);
        if (n === occurrence) p.el?.classList.add(CURRENT_CLASS);
      }
    }
  });
  return matches.length;
}

/** Brings the current match into view. */
export function scrollToCurrent(root: ParentNode): boolean {
  const el = root.querySelector(`.${CURRENT_CLASS}`);
  if (!el) return false;
  (el as HTMLElement).scrollIntoView({ block: 'center', inline: 'nearest' });
  return true;
}
