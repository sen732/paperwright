/**
 * Finding text in the text of a page. The text is compared after Unicode compatibility folding (ligatures such as "ﬁ" match "fi",
 * full-width letters match plain ones), all kinds of white space (including line ends and no-break spaces) count as one space, and
 * soft hyphens and zero-width characters are ignored. Matches are returned as positions in the ORIGINAL text, so the caller can show
 * the real characters and find the same place again.
 */

export interface MatchOptions {
  matchCase: boolean;
  wholeWord: boolean;
  /** The query is a regular expression (JavaScript syntax, matched against the text of the page as it is). */
  regex?: boolean;
}

export interface TextMatch {
  /** Start and end (exclusive) in the original string, in UTF-16 units. */
  start: number;
  end: number;
}

export const MAX_QUERY_LENGTH = 200;

const IGNORED = /[­​‌‍⁠﻿]/u;
const SPACE = /\s/u;
const WORD = /[\p{L}\p{N}_]/u;

interface Folded {
  text: string;
  /** For each UTF-16 unit of `text`, the index in the original where its character starts and ends. */
  from: number[];
  to: number[];
}

function fold(original: string, matchCase: boolean): Folded {
  let text = '';
  const from: number[] = [];
  const to: number[] = [];
  let pendingSpace = false;
  let spaceFrom = 0;
  let spaceTo = 0;
  let i = 0;
  for (const ch of original) {
    const start = i;
    i += ch.length;
    if (IGNORED.test(ch)) continue;
    let n = ch.normalize('NFKC');
    if (!matchCase) n = n.toLowerCase();
    for (const c of n) {
      if (SPACE.test(c)) {
        if (!pendingSpace) spaceFrom = start;
        pendingSpace = true;
        spaceTo = i;
        continue;
      }
      if (pendingSpace) {
        if (text.length > 0) {
          text += ' ';
          from.push(spaceFrom);
          to.push(spaceTo);
        }
        pendingSpace = false;
      }
      for (let k = 0; k < c.length; k++) {
        from.push(start);
        to.push(i);
      }
      text += c;
    }
  }
  return { text, from, to };
}

/** The query as it is compared: folded, trimmed, white space collapsed. Empty when there is nothing to look for. */
export function foldQuery(query: string, matchCase: boolean): string {
  return fold(query.slice(0, MAX_QUERY_LENGTH), matchCase).text;
}

/**
 * Why a regular expression is refused, or null when it is accepted. Patterns that can take exponential time on some text (a
 * repeated group that itself repeats, or a back-reference) are refused, because a search cannot be interrupted in the middle of
 * one page's match.
 */
export function regexProblem(query: string): string | null {
  if (query.length === 0 || query.length > MAX_QUERY_LENGTH) return `The pattern must be 1 to ${MAX_QUERY_LENGTH} characters.`;
  try {
    new RegExp(query, 'u');
  } catch (e) {
    return `The pattern is not valid: ${e instanceof Error ? e.message.replace(/^Invalid regular expression: /, '') : 'syntax error'}`;
  }
  if (/\\[1-9]|\\k</.test(query)) return 'Back-references are not allowed in searches.';
  // a group whose body repeats and which is itself repeated: (a+)+ (a*)* (a|b+)* (.*a){2,}
  if (/\((?:[^()\\]|\\.)*(?:[+*]|\{\d*,\d*\})(?:[^()\\]|\\.)*\)(?:[+*]|\{\d+,\d*\})/.test(query)) return 'A repeated group that repeats inside itself can take far too long; simplify the pattern.';
  return null;
}

export function findMatches(original: string, query: string, options: MatchOptions, limit = Number.POSITIVE_INFINITY): TextMatch[] {
  if (options.regex) {
    if (regexProblem(query) !== null) return [];
    const body = options.wholeWord ? `(?<![\\p{L}\\p{N}_])(?:${query})(?![\\p{L}\\p{N}_])` : query;
    const re = new RegExp(body, `gu${options.matchCase ? '' : 'i'}`);
    const out: TextMatch[] = [];
    for (const m of original.matchAll(re)) {
      if (m[0].length === 0) continue;
      out.push({ start: m.index, end: m.index + m[0].length });
      if (out.length >= limit) break;
    }
    return out;
  }
  const q = foldQuery(query, options.matchCase);
  if (q.length === 0) return [];
  const f = fold(original, options.matchCase);
  const out: TextMatch[] = [];
  let at = 0;
  while (out.length < limit) {
    const i = f.text.indexOf(q, at);
    if (i < 0) break;
    const end = i + q.length;
    at = end; // matches do not overlap
    if (options.wholeWord) {
      const before = i > 0 ? f.text.slice(i - 1, i) : '';
      const after = end < f.text.length ? f.text.slice(end, end + 1) : '';
      const startsWord = WORD.test(q.charAt(0));
      const endsWord = WORD.test(q.charAt(q.length - 1));
      if ((startsWord && before !== '' && WORD.test(before)) || (endsWord && after !== '' && WORD.test(after))) continue;
    }
    out.push({ start: f.from[i] as number, end: f.to[end - 1] as number });
  }
  return out;
}

/** A line of context around a match, on one line, with the match marked off from what comes before and after. */
export function snippet(original: string, match: TextMatch, around = 40): { before: string; match: string; after: string } {
  const flat = (s: string): string => s.replace(/[\s­​]+/gu, ' ');
  const before = flat(original.slice(Math.max(0, match.start - around), match.start)).trimStart();
  const after = flat(original.slice(match.end, match.end + around)).trimEnd();
  return {
    before: (match.start - around > 0 ? '…' : '') + before,
    match: flat(original.slice(match.start, match.end)),
    after: after + (match.end + around < original.length ? '…' : ''),
  };
}
