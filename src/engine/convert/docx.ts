/**
 * Word (.docx) from the page model. Each PDF page becomes a section of its own size; paragraphs keep their text, typeface, size,
 * weight, italics, colour, alignment, indents and the gap above them; clear headings use the Heading styles; pictures are placed in
 * reading order. Text is reflowable, so line breaks and the exact position of items are the document's, not the PDF's.
 */

import type { DocumentModel, PageModel, Para } from './model';
import { blocksOf, type TableBlock } from './tables';
import { numberOf } from './xlsx';
import { cssColorHex, contentTypesFor, emu, firstFamily, pictureExt, pictureFor, type PictureSet } from './office-common';
import { esc, zip } from './zip';

const tw = (pt: number): number => Math.round(pt * 20);
const NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"';

function rPr(p: { fontFamily: string; fontSize: number; color: string | null }, bold: boolean, italic: boolean): string {
  const f = esc(firstFamily(p.fontFamily));
  const color = cssColorHex(p.color);
  const sz = Math.max(2, Math.round(p.fontSize * 2));
  return `<w:rPr><w:rFonts w:ascii="${f}" w:hAnsi="${f}" w:cs="${f}" w:eastAsia="${f}"/>${bold ? '<w:b/>' : ''}${italic ? '<w:i/>' : ''}${color && color !== '000000' ? `<w:color w:val="${color}"/>` : ''}<w:sz w:val="${sz}"/><w:szCs w:val="${sz}"/></w:rPr>`;
}

function runXml(p: Para): string {
  const parts = p.segments ?? [{ text: p.text, bold: p.bold, italic: p.italic }];
  return parts.map((seg) => `<w:r>${rPr(p, seg.bold, seg.italic)}<w:t xml:space="preserve">${esc(seg.text)}</w:t></w:r>`).join('');
}

function tableXml(t: TableBlock, family: string, left: number): string {
  const widths = t.spans.map((sp, i) => Math.max(20, (t.spans[i + 1]?.[0] ?? sp[1] + 6) - sp[0]));
  const grid = widths.map((w) => `<w:gridCol w:w="${tw(w)}"/>`).join('');
  const rows = t.rows
    .map(({ cols, row }, ri) => {
      const pitch = ((t.rows[ri + 1]?.row.y ?? row.y + row.height * 1.5) - row.y);
      const cells = cols
        .map((text, i) => {
          const cell = row.cells.find((c) => c.text === text || (text !== null && text.startsWith(c.text)));
          const num = text !== null && numberOf(text) !== null;
          const run = text === null ? '' : `<w:r>${rPr({ fontFamily: family, fontSize: cell?.fontSize ?? 11, color: null }, cell?.bold ?? false, cell?.italic ?? false)}<w:t xml:space="preserve">${esc(text)}</w:t></w:r>`;
          return `<w:tc><w:tcPr><w:tcW w:w="${tw(widths[i] as number)}" w:type="dxa"/></w:tcPr><w:p><w:pPr><w:spacing w:before="0" w:after="0"/><w:jc w:val="${num ? 'right' : 'left'}"/></w:pPr>${run}</w:p></w:tc>`;
        })
        .join('');
      return `<w:tr><w:trPr><w:cantSplit/><w:trHeight w:val="${tw(Math.max(8, Math.min(60, pitch)))}" w:hRule="atLeast"/></w:trPr>${cells}</w:tr>`;
    })
    .join('');
  return `<w:tbl><w:tblPr><w:tblW w:w="${tw(widths.reduce((a, b) => a + b, 0))}" w:type="dxa"/><w:tblInd w:w="${tw(Math.max(0, left))}" w:type="dxa"/><w:tblLayout w:type="fixed"/><w:tblCellMar><w:left w:w="0" w:type="dxa"/><w:right w:w="0" w:type="dxa"/></w:tblCellMar></w:tblPr><w:tblGrid>${grid}</w:tblGrid>${rows}</w:tbl>`;
}

function sectPr(page: PageModel, m: { left: number; right: number; top: number; bottom: number }): string {
  return `<w:sectPr><w:type w:val="nextPage"/><w:pgSz w:w="${tw(page.width)}" w:h="${tw(page.height)}"/><w:pgMar w:top="${tw(m.top)}" w:right="${tw(m.right)}" w:bottom="${tw(m.bottom)}" w:left="${tw(m.left)}" w:header="0" w:footer="0" w:gutter="0"/></w:sectPr>`;
}

export async function docxFromModel(model: DocumentModel, pictures?: PictureSet): Promise<{ bytes: Uint8Array; warnings: string[] }> {
  const warnings: string[] = [...model.warnings];
  const media: Array<{ name: string; data: Uint8Array; ext: string }> = [];
  const rels: string[] = [];
  let body = '';
  let picId = 0;
  for (const page of model.pages) {
    const m = {
      left: Math.max(0, Math.min(page.width / 3, page.paras.length ? Math.min(...page.paras.map((p) => p.rect.x)) : 36)),
      right: Math.max(0, Math.min(page.width / 3, page.paras.length ? page.width - Math.max(...page.paras.map((p) => p.rect.x + p.rect.width)) : 36)),
      top: Math.max(0, Math.min(page.height / 3, Math.min(...[...page.paras.map((p) => p.rect.y), ...page.pictures.map((p) => p.rect.y)], 36))),
      bottom: 24,
    };
    type Item = { y: number; xml: string };
    const items: Item[] = [];
    let prevBottom = m.top;
    const tables = blocksOf(page).filter((b): b is TableBlock => b.kind === 'table');
    const inTable = (p: Para): boolean => tables.some((t) => p.rect.x + p.rect.width / 2 >= t.box.x - 2 && p.rect.x + p.rect.width / 2 <= t.box.x + t.box.width + 2 && p.rect.y + p.rect.height / 2 >= t.box.y - 2 && p.rect.y + p.rect.height / 2 <= t.box.y + t.box.height + 2);
    const paras = [...page.paras].filter((p) => !inTable(p)).sort((a, b) => a.rect.y - b.rect.y || a.rect.x - b.rect.x);
    const family = page.paras[0]?.fontFamily ?? 'Arial';
    for (const t of tables) items.push({ y: t.box.y, xml: tableXml(t, family, t.box.x - m.left) });
    for (const p of paras) {
      const before = Math.max(0, Math.min(200, p.rect.y - prevBottom));
      prevBottom = p.rect.y + p.rect.height;
      const jc = p.align === 'center' ? 'center' : p.align === 'right' ? 'right' : p.align === 'justify' ? 'both' : 'left';
      const left = Math.max(0, p.bodyLeft - m.left);
      const first = p.firstLeft - p.bodyLeft;
      const pPr = `<w:pPr>${p.heading ? `<w:pStyle w:val="Heading${p.heading}"/>` : ''}<w:spacing w:before="${tw(before)}" w:after="0" w:line="${tw(Math.max(p.leading, p.fontSize))}" w:lineRule="atLeast"/><w:ind w:left="${tw(left)}"${first >= 0 ? ` w:firstLine="${tw(first)}"` : ` w:hanging="${tw(-first)}"`}/><w:jc w:val="${jc}"/></w:pPr>`;
      items.push({ y: p.rect.y, xml: `<w:p>${pPr}${runXml(p)}</w:p>` });
    }
    let skipped = 0;
    for (const pic of page.pictures) {
      const data = pictureFor(pictures, page.index, pic);
      if (!data) {
        skipped++;
        continue;
      }
      picId++;
      const name = `image${picId}.${pictureExt(data.kind)}`;
      media.push({ name: `word/media/${name}`, data: data.data, ext: pictureExt(data.kind) });
      rels.push(`<Relationship Id="rIdImg${picId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${name}"/>`);
      const cx = emu(Math.min(pic.rect.width, page.width));
      const cy = emu(pic.rect.height);
      const left = Math.max(0, pic.rect.x - m.left);
      items.push({
        y: pic.rect.y,
        xml: `<w:p><w:pPr><w:spacing w:before="${tw(Math.max(0, Math.min(200, pic.rect.y - m.top)))}" w:after="0"/><w:ind w:left="${tw(left)}"/></w:pPr><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${picId}" name="Picture ${picId}" descr="Picture from the PDF"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="${picId}" name="${name}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rIdImg${picId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`,
      });
    }
    if (skipped > 0) warnings.push(`Page ${page.index + 1}: ${skipped} picture${skipped === 1 ? ' was' : 's were'} not carried over.`);
    for (const n of page.notes) warnings.push(`Page ${page.index + 1}: ${n}.`);
    items.sort((a, b) => a.y - b.y);
    if (items.length === 0) items.push({ y: 0, xml: '<w:p/>' });
    // the section's properties go in the last paragraph of the page (a table cannot end a section: an empty paragraph follows it)
    if ((items[items.length - 1] as Item).xml.startsWith('<w:tbl>')) items.push({ y: Infinity, xml: '<w:p/>' });
    const last = items[items.length - 1] as Item;
    const lastXml = last.xml === '<w:p/>' ? `<w:p><w:pPr>${sectPr(page, m)}</w:pPr></w:p>` : last.xml.replace(/<\/w:pPr>/, `${sectPr(page, m)}</w:pPr>`);
    body += items.slice(0, -1).map((i) => i.xml).join('') + lastXml;
  }
  const font = 'Arial';
  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="${font}" w:hAnsi="${font}" w:cs="${font}"/><w:sz w:val="22"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>${[1, 2, 3].map((n) => `<w:style w:type="paragraph" w:styleId="Heading${n}"><w:name w:val="heading ${n}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:outlineLvl w:val="${n - 1}"/></w:pPr></w:style>`).join('')}</w:styles>`;
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${NS}><w:body>${body}</w:body></w:document>`;
  const enc = new TextEncoder();
  const exts = new Set(media.map((m) => m.ext));
  const parts = [
    { name: 'word/document.xml', type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml' },
    { name: 'word/styles.xml', type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml' },
    { name: 'docProps/core.xml', type: 'application/vnd.openxmlformats-package.core-properties+xml' },
  ];
  const bytes = await zip([
    { name: '[Content_Types].xml', data: enc.encode(contentTypesFor(parts, [['rels', 'application/vnd.openxmlformats-package.relationships+xml'], ['xml', 'application/xml'], ...[...exts].map((e): [string, string] => [e, `image/${e}`])])) },
    { name: '_rels/.rels', data: enc.encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>') },
    { name: 'word/document.xml', data: enc.encode(documentXml) },
    { name: 'word/styles.xml', data: enc.encode(styles) },
    { name: 'word/_rels/document.xml.rels', data: enc.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>${rels.join('')}</Relationships>`) },
    { name: 'docProps/core.xml', data: enc.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${esc(model.title)}</dc:title><dc:creator>Paperwright</dc:creator></cp:coreProperties>`) },
    ...media.map((m) => ({ name: m.name, data: m.data })),
  ]);
  return { bytes, warnings };
}
