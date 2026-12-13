/**
 * Small capitals as an e-book converter writes them (Windows report on Merged2.pdf, page 2): capitals at 14.4 pt, the other
 * letters as 10.8 pt capitals, every line centred, and the distance between lines set by each line's own box, so a line that
 * holds a full-size capital is 17.28 pt below the one above and a line of small letters only 13.68 pt (12.96 pt for the last
 * line of a paragraph). Optionally the page is turned with /Rotate 180 while its content stays upright (as in that file), and
 * a translucent diagonal watermark crosses the text. The wording is original to this project.
 */

import { degrees, PDFDocument, rgb, StandardFonts, type PDFFont, type PDFPage } from 'pdf-lib';

export const HTML_BIG = 14.4;
export const HTML_SMALL = 10.8;
export const HTML_CENTRE = 334.8;
const STEP_BIG = 17.28;
const STEP_SMALL = 13.68;
const STEP_LAST = 12.96;
const PARAGRAPH_STEP = 30.96;

/** Each paragraph as typed, already broken into its lines on the page. */
export const HTML_PARAGRAPHS: string[][] = [
  [
    'In the far north the old lighthouse keeper wrote a letter',
    'every winter to Marta, a sister he had not seen in forty',
    'years, and every spring the tide returned the letters to the',
    'rocks below the lamp, unopened and still sealed with wax.',
    'he kept them all.',
  ],
  [
    'The village said he was mad. The fishermen said he was',
    'only patient, which on that coast came to the same thing,',
    'and they left bread at his door.',
  ],
];

export const htmlParagraphText = (i: number): string => (HTML_PARAGRAPHS[i] as string[]).join(' ');

/** Draws one line centred on HTML_CENTRE: upper-case letters at the full size, everything else as small capitals. */
function drawLine(page: PDFPage, font: PDFFont, line: string, baseline: number): void {
  const pieces: Array<{ text: string; size: number }> = [];
  for (const ch of line) {
    const size = /\p{Lu}/u.test(ch) ? HTML_BIG : HTML_SMALL;
    const last = pieces[pieces.length - 1];
    if (last && last.size === size) last.text += ch.toUpperCase();
    else pieces.push({ text: ch.toUpperCase(), size });
  }
  const width = pieces.reduce((w, p) => w + font.widthOfTextAtSize(p.text, p.size), 0);
  let x = HTML_CENTRE - width / 2;
  for (const p of pieces) {
    page.drawText(p.text, { x, y: baseline, size: p.size, font, color: rgb(0, 0, 0) });
    x += font.widthOfTextAtSize(p.text, p.size);
  }
}

export async function htmlSmallCapsPdf(options: { rotate180?: boolean; watermark?: boolean } = {}): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.TimesRoman);
  const page = doc.addPage([612, 792]);
  let baseline = 622.08;
  HTML_PARAGRAPHS.forEach((lines, k) => {
    if (k > 0) baseline -= PARAGRAPH_STEP;
    lines.forEach((line, i) => {
      if (i > 0) baseline -= /\p{Lu}/u.test(line) ? STEP_BIG : i === lines.length - 1 ? STEP_LAST : STEP_SMALL;
      drawLine(page, font, line, baseline);
    });
  });
  if (options.watermark) {
    const bold = await doc.embedFont(StandardFonts.HelveticaBold);
    page.drawText('CONFIDENTIAL', { x: 150, y: 330, size: 60, font: bold, color: rgb(0.8, 0, 0), opacity: 0.3, rotate: degrees(45) });
  }
  if (options.rotate180) page.setRotation(degrees(180));
  return doc.save({ useObjectStreams: false });
}
