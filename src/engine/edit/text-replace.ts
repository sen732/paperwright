/**
 * Find and replace over the text of a document: every paragraph (or line, where the paragraph cannot be re-wrapped) that holds
 * the text is rewritten with the same checked, read-back edit the inline editor uses, so characters keep their fonts and colours
 * and nothing else on the page moves. A paragraph that cannot be changed safely (a font without the letters, no room for a longer
 * text, protected text) is left alone and reported; the rest are replaced.
 */

import { type PDFDocument } from 'pdf-lib';
import { PaperwrightError } from '../../shared/errors';
import { editBlockText } from './text-block';
import { editLineText, listPageText } from './text-edit';
import type { EditWarning } from './types';

export interface ReplaceRequest {
  find: string;
  replace: string;
  matchCase: boolean;
  wholeWord: boolean;
}

export interface ReplaceOutcome {
  /** 0-based indices of the pages that were changed. */
  pages: number[];
  replaced: number;
  skipped: Array<{ page: number; text: string; reason: string }>;
  warnings: EditWarning[];
}

const fail = (detail: string): PaperwrightError => new PaperwrightError('edit-invalid-selection', detail);
const MAX_EDITS = 2000;

export type FindOptions = Pick<ReplaceRequest, 'find' | 'matchCase' | 'wholeWord'>;

export function validateFind(r: FindOptions): void {
  if (typeof r.find !== 'string' || r.find.length === 0) throw fail('Type the text to find.');
  if (r.find.length > 200) throw fail('The text to find is longer than 200 characters.');
  if (/[\u0000-\u001f\u007f]/.test(r.find)) throw fail('The text contains a line break or control character.');
}

export function validateReplace(r: ReplaceRequest): void {
  validateFind(r);
  if (typeof r.replace !== 'string' || r.replace.length > 2000) throw fail('The replacement is longer than 2000 characters.');
  if (/[\u0000-\u001f\u007f]/.test(r.find + r.replace)) throw fail('The text contains a line break or control character.');
}

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export function matcher(r: FindOptions): RegExp {
  const word = /^[\p{L}\p{N}_]/u.test(r.find) || /[\p{L}\p{N}_]$/u.test(r.find);
  const start = r.wholeWord && /^[\p{L}\p{N}_]/u.test(r.find) ? '(?<![\\p{L}\\p{N}_])' : '';
  const end = r.wholeWord && /[\p{L}\p{N}_]$/u.test(r.find) ? '(?![\\p{L}\\p{N}_])' : '';
  void word;
  return new RegExp(`${start}${escape(r.find)}${end}`, r.matchCase ? 'gu' : 'giu');
}

/** Counts the matches in a text. */
export function countMatches(text: string, r: FindOptions): number {
  return Array.from(text.matchAll(matcher(r))).length;
}

export function replaceText(doc: PDFDocument, rotations: number[], request: ReplaceRequest, onlyPages?: number[]): ReplaceOutcome {
  validateReplace(request);
  const total = doc.getPageCount();
  const pageList = onlyPages ?? Array.from({ length: total }, (_, i) => i);
  const outcome: ReplaceOutcome = { pages: [], replaced: 0, skipped: [], warnings: [] };
  const re = matcher(request);
  const swap = (text: string): string => text.replace(re, () => request.replace);
  let edits = 0;
  for (const i of pageList) {
    const leaf = doc.getPages()[i]?.node;
    if (!leaf) continue;
    const rotation = rotations[i] ?? 0;
    // A paragraph that has been handled (or refused) is not looked at again, so a replacement that contains the text it
    // replaces cannot be applied over and over. Paragraphs are told apart by where their first line starts.
    const done = new Set<string>();
    const keyOf = (rect: { x: number; y: number }): string => `${Math.round(rect.x)},${Math.round(rect.y)}`;
    for (let guard = 0; guard < 600; guard++) {
      const listing = listPageText(doc, i, rotation);
      if (listing.problem) break;
      let progressed = false;
      for (const block of listing.blocks) {
        const key = keyOf(block.lines[0]?.rect ?? block.rect);
        if (done.has(key)) continue;
        const hits = block.reflowable ? countMatches(block.text, request) : 0;
        if (block.reflowable && hits === 0) continue;
        if (!block.reflowable && !block.lines.some((l) => countMatches(l.text, request) > 0)) continue;
        done.add(key);
        if (++edits > MAX_EDITS) throw fail('Too many places to change in one go. Replace in fewer pages at a time.');
        try {
          if (block.reflowable) {
            editBlockText(doc, leaf, { page: i, lines: block.lines.map((l) => ({ runs: l.runs, texts: l.texts })), text: swap(block.text) });
            outcome.replaced += hits;
          } else {
            // The paragraph cannot be re-wrapped: replace within each line on its own (the line keeps its length limits).
            for (const line of block.lines) {
              const n = countMatches(line.text, request);
              if (n === 0) continue;
              editLineText(doc, leaf, rotation, { page: i, runs: line.runs, expected: line.texts, text: swap(line.text) });
              outcome.replaced += n;
              // Lines of one paragraph are rewritten one at a time; read the page again before the next.
              progressed = true;
              break;
            }
          }
          if (!outcome.pages.includes(i)) outcome.pages.push(i);
        } catch (error) {
          if (!(error instanceof PaperwrightError)) throw error;
          outcome.skipped.push({ page: i, text: block.text.slice(0, 60), reason: error.message.replace(/^This text cannot be edited: /, '').replace(/\.$/, '') });
        }
        progressed = true;
        break;
      }
      if (!progressed) break;
    }
  }
  if (outcome.replaced === 0) {
    const why = outcome.skipped[0];
    throw fail(why ? `Nothing was replaced: the text found could not be changed safely (${why.reason}).` : 'No editable text matches.');
  }
  outcome.warnings.push({ code: 'text-replaced', message: `Replaced ${outcome.replaced} ${outcome.replaced === 1 ? 'place' : 'places'} on ${outcome.pages.length} ${outcome.pages.length === 1 ? 'page' : 'pages'}.` });
  if (outcome.skipped.length > 0) outcome.warnings.push({ code: 'text-replace-skipped', message: `${outcome.skipped.length} ${outcome.skipped.length === 1 ? 'place was' : 'places were'} left as they were: ${outcome.skipped.slice(0, 3).map((s) => `page ${s.page + 1} “${s.text}” (${s.reason})`).join('; ')}${outcome.skipped.length > 3 ? '; …' : ''}.` });
  return outcome;
}
