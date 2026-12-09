/**
 * A paragraph with mixed typefaces and colours at one size, laid out the way a word processor writes it: every word is its own
 * text operation placed by position (the spaces are only gaps), bold words use a second font, a coloured word sets a fill colour.
 */

import { PDFDocument, StandardFonts } from 'pdf-lib';
import { buildPdf, helvetica, type BuiltFont } from './text-edit-fixtures';

export interface Word {
  text: string;
  bold?: boolean;
  red?: boolean;
  size?: number;
}
export type Kind = 'left' | 'center' | 'justify';

export const SIZE = 12;
export const LEADING = 14.4;
export const LEFT = 90;
export const RIGHT = 522;

const bold = (): BuiltFont => ({ name: 'F2', build: (doc) => doc.context.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica-Bold', Encoding: 'WinAnsiEncoding' }) as never });

/** Words from a string where *bold* words are starred and ^red^ words are circumflexed. */
export function words(markup: string): Word[] {
  return markup.split(' ').map((w) => (w.startsWith('*') && w.endsWith('*') ? { text: w.slice(1, -1), bold: true } : w.startsWith('^') && w.endsWith('^') ? { text: w.slice(1, -1), red: true } : { text: w }));
}

export async function mixedPdf(markup: string, kind: Kind = 'left', top = 700, extraContent = ''): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const regular = await doc.embedFont(StandardFonts.Helvetica);
  const strong = await doc.embedFont(StandardFonts.HelveticaBold);
  // Per character, without kerning: the widths the font's own width table gives, as the application measures them.
  const w = (word: Word, s: string): number => Array.from(s).reduce((n, c) => n + (word.bold ? strong : regular).widthOfTextAtSize(c, word.size ?? SIZE), 0);
  const space = regular.widthOfTextAtSize(' ', SIZE);
  const all = words(markup);
  const lines: Word[][] = [];
  let line: Word[] = [];
  let width = 0;
  for (const word of all) {
    const add = w(word, word.text) + (line.length > 0 ? space : 0);
    if (line.length > 0 && width + add > RIGHT - LEFT) {
      lines.push(line);
      line = [];
      width = 0;
    }
    width += w(word, word.text) + (line.length > 0 ? space : 0);
    line.push(word);
  }
  lines.push(line);
  const esc = (s: string): string => s.replace(/[\\()]/g, '\\$&');
  const ops: string[] = [];
  lines.forEach((l, i) => {
    const natural = l.reduce((n, x, k) => n + w(x, x.text) + (k > 0 ? space : 0), 0);
    const gap = kind === 'justify' && i < lines.length - 1 && l.length > 1 ? space + (RIGHT - LEFT - natural) / (l.length - 1) : space;
    const total = l.reduce((n, x) => n + w(x, x.text), 0) + gap * (l.length - 1);
    let x = kind === 'center' ? (LEFT + RIGHT) / 2 - total / 2 : LEFT;
    for (const word of l) {
      ops.push(`${word.red ? '1 0 0 rg' : '0 g'} /${word.bold ? 'F2' : 'F1'} ${word.size ?? SIZE} Tf 1 0 0 1 ${x.toFixed(3)} ${(top - i * LEADING).toFixed(2)} Tm (${esc(word.text)}) Tj`);
      x += w(word, word.text) + gap;
    }
  });
  return buildPdf([{ content: `BT\n${ops.join('\n')}\nET\n${extraContent}`, fonts: [helvetica('F1'), bold()] }]);
}

export const MARKUP = 'The committee reviewed every clause of the *agreement* carefully, and nobody objected to the ^final^ wording of the *second* section, so the chair closed the meeting early and thanked everyone for the time they gave to it.';
export const PLAIN = MARKUP.replace(/[*^]/g, '');
