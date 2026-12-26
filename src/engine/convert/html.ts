/**
 * One web page from the page model: a section for each PDF page, with real headings, paragraphs and tables and the pictures inside the
 * file, so it reads well on any screen width and needs nothing else. No scripts, and nothing is loaded from anywhere.
 */

import type { DocumentModel, Para } from './model';
import { cssColorHex, firstFamily, pictureFor, type PictureSet } from './office-common';
import { blocksOf, type TableBlock } from './tables';
import { numberOf } from './xlsx';
import { esc } from './zip';

const num = (n: number): string => String(Math.round(n * 10) / 10);
/** A typeface name that cannot end the style it is written in, and a common family to fall back on. */
const family = (stack: string): string => {
  const name = firstFamily(stack).replace(/[^\p{L}\p{N} _-]/gu, '');
  return `'${name}', ${/courier|mono|consol/i.test(name) ? 'monospace' : /times|serif|roman|georgia|garamond|book|cambria/i.test(name) && !/sans/i.test(name) ? 'serif' : 'sans-serif'}`;
};
const styled = (text: string, bold: boolean, italic: boolean): string => {
  let s = esc(text);
  if (italic) s = `<em>${s}</em>`;
  if (bold) s = `<strong>${s}</strong>`;
  return s;
};

function paraHtml(p: Para): string {
  const tag = p.heading ? `h${p.heading}` : 'p';
  const color = cssColorHex(p.color);
  // a paragraph in one style carries it itself; one that mixes styles has them on its pieces
  const css = [`font: ${!p.segments && p.italic ? 'italic ' : ''}${!p.segments && p.bold ? 'bold ' : ''}${num(p.fontSize)}pt ${family(p.fontFamily)}`];
  if (p.align !== 'left') css.push(`text-align: ${p.align}`);
  if (color && color !== '000000') css.push(`color: #${color.toLowerCase()}`);
  const indent = p.firstLeft - p.bodyLeft;
  if (Math.abs(indent) > 1 && p.align !== 'center' && p.align !== 'right') css.push(`text-indent: ${num(indent)}pt`);
  return `<${tag} style="${css.join('; ')}">${p.segments ? p.segments.map((s) => styled(s.text, s.bold, s.italic)).join('') : esc(p.text)}</${tag}>`;
}

function tableHtml(t: TableBlock, stack: string): string {
  const size = t.rows[0]?.row.cells[0]?.fontSize ?? 11;
  const rows = t.rows.map(({ cols, row }, i) => {
    // a first row in bold is the table's heading
    const head = i === 0 && row.cells.length > 0 && row.cells.every((c) => c.bold);
    const cells = cols.map((text) => {
      if (text === null) return head ? '<th></th>' : '<td></td>';
      const cell = row.cells.find((c) => c.text === text || text.startsWith(c.text));
      if (head) return `<th scope="col">${styled(text, false, cell?.italic ?? false)}</th>`;
      return `<td${numberOf(text) !== null ? ' class="n"' : ''}>${styled(text, cell?.bold ?? false, cell?.italic ?? false)}</td>`;
    });
    return `<tr>${cells.join('')}</tr>`;
  });
  return `<table style="font: ${num(size)}pt ${family(stack)}">\n${rows.join('\n')}\n</table>`;
}

function base64(d: Uint8Array): string {
  let s = '';
  for (let i = 0; i < d.length; i += 0x8000) s += String.fromCharCode(...d.subarray(i, i + 0x8000));
  return btoa(s);
}

export function htmlFromModel(model: DocumentModel, pictures?: PictureSet): { bytes: Uint8Array; warnings: string[] } {
  const warnings = [...model.warnings];
  const sections = model.pages.map((page) => {
    const tables = blocksOf(page).filter((b): b is TableBlock => b.kind === 'table');
    const inTable = (p: Para): boolean => {
      const x = p.rect.x + p.rect.width / 2;
      const y = p.rect.y + p.rect.height / 2;
      return tables.some((t) => x >= t.box.x - 2 && x <= t.box.x + t.box.width + 2 && y >= t.box.y - 2 && y <= t.box.y + t.box.height + 2);
    };
    const items: Array<{ x: number; y: number; html: string }> = [];
    for (const t of tables) items.push({ x: t.box.x, y: t.box.y, html: tableHtml(t, page.paras[0]?.fontFamily ?? 'Arial') });
    for (const p of page.paras) if (!inTable(p)) items.push({ x: p.rect.x, y: p.rect.y, html: paraHtml(p) });
    let skipped = 0;
    for (const pic of page.pictures) {
      const data = pictureFor(pictures, page.index, pic);
      if (!data) skipped++;
      else items.push({ x: pic.rect.x, y: pic.rect.y, html: `<p><img src="data:image/${data.kind};base64,${base64(data.data)}" alt="Picture on page ${page.index + 1}" style="width: ${num(pic.rect.width)}pt"></p>` });
    }
    if (skipped > 0) warnings.push(`Page ${page.index + 1}: ${skipped} picture${skipped === 1 ? ' was' : 's were'} not carried over.`);
    for (const n of page.notes) warnings.push(`Page ${page.index + 1}: ${n}.`);
    items.sort((a, b) => a.y - b.y || a.x - b.x);
    return `<section id="page-${page.index + 1}" aria-label="Page ${page.index + 1}" style="max-width: ${num(page.width)}pt">\n${items.map((i) => i.html).join('\n')}\n</section>`;
  });
  const html = `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(model.title.trim() || 'Document')}</title>
<style>
body { margin: 0; background: #fff; color: #000; }
section { margin: 0 auto; padding: 24pt; border-bottom: 1px solid #ccc; }
h1, h2, h3, p { margin: 0 0 0.7em; }
img { max-width: 100%; height: auto; }
table { border-collapse: collapse; margin: 0 0 1em; }
th, td { border: 1px solid #999; padding: 2pt 5pt; text-align: left; vertical-align: top; }
td.n { text-align: right; }
@media print { section { border: 0; break-after: page; } }
</style>
</head>
<body>
${sections.join('\n')}
</body>
</html>
`;
  return { bytes: new TextEncoder().encode(html), warnings };
}
