/**
 * PDF to Word, Excel, PowerPoint and text. The files are opened by independent readers (python-docx, openpyxl, python-pptx), turned
 * back into PDF by LibreOffice and compared with the original by text extraction. Tests that need those tools skip when absent.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, describe, it } from 'node:test';
import sharp from 'sharp';
import { exportPdf } from '../../src/engine/convert';
import { readModel } from '../../src/engine/convert/model';
import { numberOf } from '../../src/engine/convert/xlsx';
import { crc32, zip } from '../../src/engine/convert/zip';
import type { PictureSet } from '../../src/engine/convert/office-common';
import { have, rasterize } from '../support/ocr-fixtures';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-conv-t-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
let pdfPath = '';
let pdf: Uint8Array;
const tools = have('soffice') && have('pdftotext');
const py = (code: string, ...args: string[]): string => {
  const r = spawnSync('python3', ['-I', '-c', code, ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`python failed: ${r.stderr}`);
  return r.stdout;
};
const hasPy = (mod: string): boolean => spawnSync('python3', ['-I', '-c', `import ${mod}`]).status === 0;
const words = (s: string): string[] => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** The original PDF's text as poppler reads it, and the converted file's text after LibreOffice makes a PDF of it. */
function roundTrip(file: string): string {
  const out = fs.mkdtempSync(path.join(dir, 'lo-'));
  const r = spawnSync('soffice', ['--headless', `-env:UserInstallation=${pathToFileURL(path.join(out, 'profile')).href}`, '--convert-to', 'pdf', '--outdir', out, file], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(r.status, 0, r.stderr);
  const made = path.join(out, `${path.basename(file).replace(/\.[^.]+$/, '')}.pdf`);
  assert.ok(fs.existsSync(made), `LibreOffice made no PDF: ${r.stdout}${r.stderr}`);
  return spawnSync('pdftotext', ['-layout', made, '-'], { encoding: 'utf8' }).stdout;
}
const original = (): string => spawnSync('pdftotext', ['-layout', pdfPath, '-'], { encoding: 'utf8' }).stdout;

before(() => {
  pdfPath = path.join(dir, 'review.pdf');
  const r = spawnSync('python3', ['-I', path.join(import.meta.dirname, '..', 'support', 'convert-fixtures.py'), pdfPath, path.join(dir, 'red.png')], { encoding: 'utf8' });
  if (r.status !== 0) return;
  pdf = new Uint8Array(fs.readFileSync(pdfPath));
});

async function pictures(): Promise<PictureSet> {
  const model = await readModel(pdf);
  const set: PictureSet = new Map();
  const scale = 150 / 72;
  const png = rasterize(pdfPath, 150, path.join(dir, 'pg'));
  void png;
  for (const page of model.pages) {
    if (page.pictures.length === 0) continue;
    const m = new Map();
    const raster = rasterize(pdfPath, 150, path.join(dir, `pg${page.index}`));
    void raster;
    const one = spawnSync('pdftoppm', ['-r', '150', '-f', String(page.index + 1), '-l', String(page.index + 1), '-png', '-singlefile', pdfPath, path.join(dir, `p${page.index}`)]);
    assert.equal(one.status, 0);
    for (const p of page.pictures) {
      const buf = await sharp(path.join(dir, `p${page.index}.png`)).extract({ left: Math.round(p.rect.x * scale), top: Math.round(p.rect.y * scale), width: Math.round(p.rect.width * scale), height: Math.round(p.rect.height * scale) }).png().toBuffer();
      m.set(p.id, { id: p.id, kind: 'png', data: new Uint8Array(buf), width: Math.round(p.rect.width * scale), height: Math.round(p.rect.height * scale) });
    }
    set.set(page.index, m);
  }
  return set;
}

describe('conversion: packages and numbers', () => {
  it('writes a valid ZIP (checked by Python zipfile and unzip) with exact CRCs', async () => {
    const a = new Uint8Array(5000).map((_, i) => i % 7);
    const b = new TextEncoder().encode('hello');
    const z = await zip([{ name: 'a/b.bin', data: a }, { name: 'c.txt', data: b }]);
    const f = path.join(dir, 't.zip');
    fs.writeFileSync(f, z);
    assert.equal(py('import zipfile,sys\nz=zipfile.ZipFile(sys.argv[1])\nprint(z.testzip(), sorted(z.namelist()), len(z.read("a/b.bin")), z.read("c.txt").decode())', f).trim(), "None ['a/b.bin', 'c.txt'] 5000 hello");
    assert.equal(crc32(b), 0x3610a686);
    await assert.rejects(zip([{ name: '../x', data: b }]));
    await assert.rejects(zip([{ name: 'a', data: b }, { name: 'a', data: b }]));
  });
  it('reads numbers only when they are plainly numbers', () => {
    assert.equal(numberOf('1,250'), 1250);
    assert.equal(numberOf('48000.50'), 48000.5);
    assert.equal(numberOf('-3'), -3);
    assert.equal(numberOf('007'), null);
    assert.equal(numberOf('12 apples'), null);
    assert.equal(numberOf('1,25'), null);
  });
});

describe('conversion: PDF to Word, Excel, PowerPoint and text', () => {
  it('Word: paragraphs, headings, styles and the picture, checked by python-docx and by LibreOffice', async (t) => {
    if (!pdf || !tools || !hasPy('docx')) return t.skip('LibreOffice, poppler, reportlab or python-docx missing');
    const r = await exportPdf(pdf, 'docx', { pictures: await pictures() });
    const f = path.join(dir, 'review.docx');
    fs.writeFileSync(f, r.bytes);
    const info = JSON.parse(py(`import docx,sys,json
d=docx.Document(sys.argv[1])
ps=[(p.text,p.style.name,[ (r.bold,r.italic,r.font.size.pt if r.font.size else None) for r in p.runs][:1],str(p.alignment)) for p in d.paragraphs if p.text.strip()]
print(json.dumps({"ps":ps,"sections":len(d.sections),"w":[s.page_width.pt for s in d.sections],"pics":len(d.inline_shapes),"tables":[[c.text for c in r.cells] for r in d.tables[0].rows] if d.tables else [],"bold":[r.text for p in d.paragraphs for r in p.runs if r.bold]}))`, f)) as { tables: string[][]; bold: string[]; ps: Array<[string, string, Array<[boolean | null, boolean | null, number | null]>, string]>; sections: number; w: number[]; pics: number };
    assert.deepEqual(info.tables, [['Region', 'Units', 'Revenue'], ['North', '1,250', '48000.50'], ['South', '980', '31250.00'], ['East', '1,100', '40100.25']], 'a real Word table');
    assert.ok(info.bold.some((b) => b.startsWith('Key figures')), `bold runs: ${info.bold.join('|')}`);
    assert.equal(info.sections, 2);
    assert.ok(info.w.every((w) => Math.abs(w - 612) < 1));
    assert.equal(info.pics, 1);
    const title = info.ps.find((p) => p[0] === 'Quarterly review');
    assert.ok(title && /Heading 1/.test(title[1]), JSON.stringify(title));
    assert.ok(Math.abs((title[2][0]?.[2] ?? 0) - 26) < 1, 'title size 26');
    assert.ok(info.ps.some((p) => /^Appendix$/.test(p[0]) && /Heading/.test(p[1])));
    const closing = info.ps.find((p) => /Centered closing/.test(p[0]));
    assert.ok(closing && /CENTER/.test(closing[3]) && closing[2][0]?.[1] === true, JSON.stringify(closing));
    assert.ok(info.ps.some((p) => p[0].includes('café, naïve, Zürich')));
    // the words of the original are all in the Word file, as LibreOffice reads it
    const back = new Set(words(roundTrip(f)));
    const missing = [...new Set(words(original()))].filter((w) => !back.has(w));
    assert.deepEqual(missing, [], `words lost: ${missing.join(' ')}`);
    assert.equal(r.pagesWithoutText.length, 0);
  });

  it('Excel: the table becomes numbers in cells, other lines stay as text, checked by openpyxl and LibreOffice', async (t) => {
    if (!pdf || !tools || !hasPy('openpyxl')) return t.skip('tools missing');
    const r = await exportPdf(pdf, 'xlsx');
    assert.match(r.summary, /1 table found/);
    const f = path.join(dir, 'review.xlsx');
    fs.writeFileSync(f, r.bytes);
    const sheets = JSON.parse(py('import openpyxl,sys,json\nwb=openpyxl.load_workbook(sys.argv[1])\nprint(json.dumps({ws.title:[[c.value for c in row] for row in ws.iter_rows()] for ws in wb}))', f)) as Record<string, Array<Array<string | number | null>>>;
    assert.deepEqual(Object.keys(sheets), ['Page 1', 'Page 2']);
    const rows = sheets['Page 1'] as Array<Array<string | number | null>>;
    const header = rows.findIndex((x) => x[0] === 'Region');
    assert.ok(header >= 0, JSON.stringify(rows));
    assert.deepEqual(rows[header], ['Region', 'Units', 'Revenue']);
    assert.deepEqual(rows[header + 1], ['North', 1250, 48000.5]);
    assert.deepEqual(rows[header + 2], ['South', 980, 31250]);
    assert.deepEqual(rows[header + 3], ['East', 1100, 40100.25]);
    assert.ok(rows.some((x) => String(x[0]).startsWith('Quarterly review')));
    assert.ok(JSON.stringify(sheets['Page 2']).includes('Zürich'));
    const back = new Set(words(roundTrip(f)));
    const missing = [...new Set(words(original()))].filter((w) => !back.has(w) && !/^\d+$/.test(w));
    assert.deepEqual(missing, [], `words lost: ${missing.join(' ')}`);
  });

  it('PowerPoint: one slide per page at the page size with text boxes where the text was, checked by python-pptx and LibreOffice', async (t) => {
    if (!pdf || !tools || !hasPy('pptx')) return t.skip('tools missing');
    const r = await exportPdf(pdf, 'pptx', { pictures: await pictures() });
    const f = path.join(dir, 'review.pptx');
    fs.writeFileSync(f, r.bytes);
    const info = JSON.parse(py(`import pptx,sys,json
p=pptx.Presentation(sys.argv[1])
sl=[]
for s in p.slides:
    sl.append([(sh.shape_type is not None and int(sh.shape_type), sh.left/12700, sh.top/12700, sh.width/12700, sh.text_frame.text if sh.has_text_frame else None) for sh in s.shapes])
print(json.dumps({"w":p.slide_width/12700,"h":p.slide_height/12700,"slides":sl}))`, f)) as { w: number; h: number; slides: Array<Array<[number, number, number, number, string | null]>> };
    assert.equal(info.slides.length, 2);
    assert.ok(Math.abs(info.w - 612) < 0.5 && Math.abs(info.h - 792) < 0.5);
    const titleBox = info.slides[0]?.find((s) => s[4] === 'Quarterly review');
    // poppler's own box of the same title in the original
    const bb = spawnSync('pdftotext', ['-bbox', '-f', '1', '-l', '1', pdfPath, '-'], { encoding: 'utf8' }).stdout;
    const m = /<word xMin="([\d.]+)" yMin="([\d.]+)"[^>]*>Quarterly<\/word>/.exec(bb);
    assert.ok(titleBox && m, 'title found');
    assert.ok(Math.abs(titleBox[1] - Number(m[1])) < 3, `x ${titleBox[1]} vs ${m[1]}`);
    assert.ok(Math.abs(titleBox[2] - Number(m[2])) < 8, `y ${titleBox[2]} vs ${m[2]}`);
    assert.ok(info.slides[0]?.some((s) => s[0] === 13), 'the picture is a picture shape');
    const back = new Set(words(roundTrip(f)));
    const missing = [...new Set(words(original()))].filter((w) => !back.has(w));
    assert.deepEqual(missing, [], `words lost: ${missing.join(' ')}`);
  });

  it('text: UTF-8 paragraphs in reading order with a form feed between pages', async (t) => {
    if (!pdf) return t.skip('fixture missing');
    const r = await exportPdf(pdf, 'txt');
    const text = new TextDecoder().decode(r.bytes);
    assert.ok(text.startsWith('Quarterly review'));
    assert.equal(text.split('\f').length, 2);
    assert.ok(text.includes('café, naïve, Zürich'));
    assert.ok(text.indexOf('Quarterly review') < text.indexOf('Key figures'));
  });

  it('a scanned page converts to nothing but says so, and a chosen page range converts only those pages', async (t) => {
    if (!pdf || !have('pdftoppm')) return t.skip('tools missing');
    const { PDFDocument } = await import('pdf-lib');
    const doc = await PDFDocument.load(pdf);
    doc.addPage([300, 300]);
    const withBlank = new Uint8Array(await doc.save());
    const r = await exportPdf(withBlank, 'docx');
    assert.deepEqual(r.pagesWithoutText, [2]);
    assert.ok(r.warnings.some((w) => /Pages 3 have no text[\s\S]*OCR/.test(w)), r.warnings.join('|'));
    const second = await exportPdf(withBlank, 'txt', { pages: [1] });
    assert.ok(new TextDecoder().decode(second.bytes).startsWith('Appendix'));
    await assert.rejects(exportPdf(withBlank, 'txt', { pages: [9] }));
  });
});
