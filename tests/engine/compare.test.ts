/**
 * Document comparison, checked against independent tools: poppler (text, word boxes, fonts, renderings), Python's difflib for the
 * expected word differences, qpdf for the saved report, and real OCR for scanned pages. Fixtures are multi-page agreements written
 * by reportlab (see tests/support/compare-fixtures.py).
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import sharp from 'sharp';
import { compareDocuments, compareExtracts } from '../../src/engine/compare/compare';
import { extractDocument } from '../../src/engine/compare/extract';
import { reportHtml, reportJson, reportPdf, type ReportVisual } from '../../src/engine/compare/report';
import type { CompareResult } from '../../src/engine/compare/types';
import { composeOverlay, diffPixels, signatureOf, type Pixels } from '../../src/engine/compare/visual';
import { applyOperation } from '../../src/engine/edit/operations';
import { DEFAULT_PAGE_OCR, ocrPageImage } from '../../src/engine/ocr/pipeline';
import { detectOrientation, recognizePicture } from '../../src/main/ocr/tesseract';
import { have, grayOf, haveTesseract, pngOfGray, rasterize, scanPdf, textPage } from '../support/ocr-fixtures';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-cmp-t-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const tools = have('pdftotext') && have('pdftoppm') && have('qpdf') && spawnSync('python3', ['-I', '-c', 'import reportlab, PIL']).status === 0;
const f = (name: string): string => path.join(dir, name);
const bytes = (name: string): Uint8Array => new Uint8Array(fs.readFileSync(f(name)));
const py = (code: string, ...args: string[]): string => {
  const r = spawnSync('python3', ['-I', '-c', code, ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`python failed: ${r.stderr}`);
  return r.stdout;
};
const pageWords = (file: string, p: number): string[] => (spawnSync('pdftotext', ['-f', String(p), '-l', String(p), '-raw', file, '-'], { encoding: 'utf8' }).stdout.match(/\S+/g) ?? []) as string[];
/** The words that difflib (independent of the code under test) says were removed and added between two lists of words. */
function difflibWords(a: string[], b: string[]): { removed: string[]; added: string[] } {
  const out = py('import sys,json,difflib\na,b=json.load(open(sys.argv[1]))\nsm=difflib.SequenceMatcher(None,a,b,autojunk=False)\nr=[];ad=[]\nfor t,i1,i2,j1,j2 in sm.get_opcodes():\n  if t in("replace","delete"): r+=a[i1:i2]\n  if t in("replace","insert"): ad+=b[j1:j2]\nprint(json.dumps({"removed":r,"added":ad}))', (() => {
    const p = f(`dl${Math.random().toString(36).slice(2)}.json`);
    fs.writeFileSync(p, JSON.stringify([a, b]));
    return p;
  })());
  return JSON.parse(out) as { removed: string[]; added: string[] };
}
async function render(file: string, page: number, dpi = 150): Promise<Pixels> {
  const out = f(`r${Math.random().toString(36).slice(2)}`);
  const r = spawnSync('pdftoppm', ['-r', String(dpi), '-f', String(page), '-l', String(page), '-png', '-singlefile', file, out]);
  assert.equal(r.status, 0);
  const { data, info } = await sharp(`${out}.png`).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data: new Uint8ClampedArray(data), width: info.width, height: info.height };
}
const changesOf = (r: CompareResult, kind: string) => r.changes.filter((c) => c.kind === kind);

before(() => {
  if (!tools) return;
  const r = spawnSync('python3', ['-I', path.join(import.meta.dirname, '..', 'support', 'compare-fixtures.py'), dir], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
});

describe('comparison: structure', () => {
  it('finds no differences between two files with the same content', async (t) => {
    if (!tools) return t.skip('poppler, qpdf or reportlab is not installed here');
    const r = await compareDocuments(bytes('base.pdf'), bytes('same.pdf'));
    assert.equal(r.summary.total, 0);
    assert.ok(r.pairs.every((p) => p.kind === 'same' && p.identical));
    assert.equal(r.pairs.length, 6);
  });

  it('reports the edits of a revision, and the words agree with difflib on poppler\'s text', async (t) => {
    if (!tools) return t.skip('poppler, qpdf or reportlab is not installed here');
    const r = await compareDocuments(bytes('base.pdf'), bytes('edited.pdf'));
    // independent expectation: per page, the words difflib removes and adds
    for (let p = 1; p <= 6; p++) {
      const expect = difflibWords(pageWords(f('base.pdf'), p), pageWords(f('edited.pdf'), p));
      const ours = r.changes.filter((c) => c.pageA === p && (c.kind === 'text-added' || c.kind === 'text-removed' || c.kind === 'text-modified'));
      const removed = ours.flatMap((c) => c.before.split(' ').filter(Boolean)).sort();
      const added = ours.flatMap((c) => c.after.split(' ').filter(Boolean)).sort();
      assert.deepEqual(removed, [...expect.removed].sort(), `page ${p}: removed words`);
      assert.deepEqual(added, [...expect.added].sort(), `page ${p}: added words`);
    }
    const mod = changesOf(r, 'text-modified');
    assert.equal(mod.length, 1);
    assert.equal(mod[0]?.before, 'fourteen');
    assert.equal(mod[0]?.after, 'thirty');
    assert.equal(mod[0]?.pageA, 2);
    // where the changed word is, by poppler's word boxes
    const bb = spawnSync('pdftotext', ['-f', '2', '-l', '2', '-bbox', f('edited.pdf'), '-'], { encoding: 'utf8' }).stdout;
    const m = /<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">thirty<\/word>/.exec(bb);
    assert.ok(m);
    const rect = mod[0]?.rectsB[0];
    assert.ok(rect);
    assert.ok(Math.abs(rect.x - Number(m[1])) < 3 && Math.abs(rect.y - Number(m[2])) < 3 && Math.abs(rect.x + rect.width - Number(m[3])) < 4, `${JSON.stringify(rect)} vs ${m.slice(1, 5)}`);
    // the text that followed the edit on its line, and the lines below an edit, are not reported as moved by themselves
    assert.equal(changesOf(r, 'position-changed').length, 0, JSON.stringify(changesOf(r, 'position-changed').map((c) => c.detail)));
    // typeface and size: pdffonts says the heading of page 5 is Times-Bold in the revision
    assert.match(spawnSync('pdffonts', ['-f', '5', '-l', '5', f('edited.pdf')], { encoding: 'utf8' }).stdout, /Times-Bold/);
    const font = changesOf(r, 'font-changed');
    assert.equal(font.length, 1);
    assert.equal(font[0]?.pageA, 5);
    assert.match(font[0]?.detail ?? '', /Helvetica-Bold to Times-Bold/);
    const size = changesOf(r, 'size-changed');
    assert.equal(size.length, 1);
    assert.equal(size[0]?.pageA, 6);
    assert.match(size[0]?.detail ?? '', /18\.0 to 24\.0/);
    // pictures and shapes
    assert.equal(changesOf(r, 'picture-replaced').length, 1);
    assert.equal(changesOf(r, 'shape-moved').length, 1);
    assert.equal(changesOf(r, 'text-removed').length, 1);
    assert.equal(changesOf(r, 'text-added').length, 1);
    assert.equal(r.summary.identicalPages, 0);
  });

  it('pairs pages by content when pages are inserted, removed and moved', async (t) => {
    if (!tools) return t.skip('poppler, qpdf or reportlab is not installed here');
    const r = await compareDocuments(bytes('base.pdf'), bytes('reordered.pdf'));
    const map = r.pairs.map((p) => `${p.a === null ? '-' : p.a + 1}>${p.b === null ? '-' : p.b + 1}:${p.kind}`);
    assert.deepEqual(map, ['6>1:moved', '1>2:same', '2>3:same', '3>4:same', '->5:added', '4>6:same', '5>-:removed']);
    // the body text of every paired page is unchanged: only the footers (page numbers) differ
    for (const p of r.pairs.filter((x) => x.a !== null && x.b !== null)) {
      const kinds = p.changes.map((id) => r.changes[id]?.kind);
      assert.deepEqual([...new Set(kinds)], ['text-modified'], `${p.a}>${p.b}: ${kinds}`);
    }
    // by page number the same two files are different on every page after the first
    const byNumber = await compareDocuments(bytes('base.pdf'), bytes('reordered.pdf'), { pairing: 'number' });
    assert.ok(byNumber.summary.total > r.summary.total * 3);
  });

  it('sees a page whose text moved as one change, and ignores sub-point differences', async (t) => {
    if (!tools) return t.skip('poppler, qpdf or reportlab is not installed here');
    const r = await compareDocuments(bytes('base.pdf'), bytes('shifted.pdf'));
    const whole = r.changes.filter((c) => /whole page moved by 6\.0 pt across and 4\.0 pt down/.test(c.detail));
    assert.equal(whole.length, 6);
    const tolerant = await compareDocuments(bytes('base.pdf'), bytes('shifted.pdf'), { positionTolerance: 8 });
    assert.equal(tolerant.summary.total, 0);
    const none = await compareDocuments(bytes('base.pdf'), bytes('shifted.pdf'), { formatting: false });
    assert.equal(none.summary.total, 0);
  });

  it('can ignore case and punctuation', async () => {
    const mk = async (s: string): Promise<Uint8Array> => textPage([s]);
    const a = await mk('Total: Payable, in full.');
    const b = await mk('total payable in full');
    assert.equal((await compareDocuments(a, b)).summary.counts['text-modified'], 2);
    assert.equal((await compareDocuments(a, b, { ignoreCase: true, ignorePunctuation: true })).summary.total, 0);
  });

  it('treats a paragraph moved elsewhere on the page as a move, not an addition and a removal', async () => {
    const L = ['The Supplier shall deliver the goods within thirty days of the order.', 'Payment is due within fourteen days of receipt of a valid invoice.', 'Either party may terminate this agreement on ninety days written notice.', 'Notices must be in writing and delivered by hand or registered post.'];
    const a = await textPage(L);
    const b = await textPage([L[0] as string, L[2] as string, L[1] as string, L[3] as string]);
    const r = await compareDocuments(a, b);
    assert.equal(r.summary.counts['text-moved'], 1, JSON.stringify(r.summary.counts));
    assert.equal(r.summary.counts['text-added'] + r.summary.counts['text-removed'], 0);
    assert.match(changesOf(r, 'text-moved')[0]?.before ?? '', /Payment is due|Either party/);
  });
});

describe('comparison: large documents', () => {
  it('compares 300 pages quickly and finds exactly the pages that were edited', async (t) => {
    if (!tools) return t.skip('poppler, qpdf or reportlab is not installed here');
    const started = Date.now();
    const r = await compareDocuments(bytes('big.pdf'), bytes('big2.pdf'));
    const took = Date.now() - started;
    assert.ok(took < 60_000, `took ${took} ms`);
    assert.equal(r.pairs.length, 300);
    const edited = r.pairs.filter((p) => !p.identical).map((p) => (p.a as number) + 1);
    const expected = Array.from({ length: 300 }, (_, i) => i).filter((i) => i % 40 === 7).map((i) => i + 1);
    assert.deepEqual(edited, expected);
    assert.equal(r.summary.counts['text-added'], expected.length);
    // the same, an independent way
    const a = spawnSync('pdftotext', ['-raw', f('big.pdf'), '-'], { encoding: 'utf8' }).stdout.split('\f');
    const b = spawnSync('pdftotext', ['-raw', f('big2.pdf'), '-'], { encoding: 'utf8' }).stdout.split('\f');
    const different = a.map((x, i) => (x !== b[i] ? i + 1 : 0)).filter(Boolean);
    assert.deepEqual(different, expected);
  });
});

describe('comparison: visual', () => {
  it('finds where the pictures of two pages differ, and nothing else', async (t) => {
    if (!tools) return t.skip('poppler, qpdf or reportlab is not installed here');
    const a = await render(f('base.pdf'), 2);
    const b = await render(f('edited.pdf'), 2);
    const v = diffPixels(a, b);
    assert.equal(v.identical, false);
    const real = v.regions.filter((x) => x.kind === 'change');
    // the changed word sits where poppler's word box says; every real region is on that line
    const bb = spawnSync('pdftotext', ['-f', '2', '-l', '2', '-bbox', f('edited.pdf'), '-'], { encoding: 'utf8' }).stdout;
    const m = /<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">thirty<\/word>/.exec(bb);
    assert.ok(m);
    const k = 150 / 72;
    const top = Number(m[2]) * k;
    const bottom = Number(m[4]) * k;
    assert.ok(real.length >= 1);
    for (const r of real) assert.ok(r.y >= top - 6 && r.y + r.height <= bottom + 6, `region ${JSON.stringify(r)} outside the line ${top}-${bottom}`);
    assert.ok(real.some((r) => r.x <= Number(m[3]) * k && r.x + r.width >= Number(m[1]) * k));
    const overlay = composeOverlay(a, b, v);
    assert.equal(overlay.width, a.width);
  });

  it('does not count a sub-pixel shift or the same page drawn twice as a difference', async (t) => {
    if (!tools) return t.skip('poppler, qpdf or reportlab is not installed here');
    py('from reportlab.pdfgen import canvas\nfrom reportlab.lib.pagesizes import A4\nimport sys\nfor n,dx,dy in (("s0",0,0),("s1",0.3,0.2),("s2",1.0,0)):\n  c=canvas.Canvas(sys.argv[1]+"/"+n+".pdf",pagesize=A4,invariant=1);c.setFont("Times-Roman",11)\n  [c.drawString(60+dx,780-k*14+dy,"Payment is due within fourteen days of receipt of a valid invoice %d."%k) for k in range(30)]\n  c.save()', dir);
    const s0 = await render(f('s0.pdf'), 1);
    assert.equal(diffPixels(s0, await render(f('s0.pdf'), 1)).identical, true);
    const sub = diffPixels(s0, await render(f('s1.pdf'), 1));
    assert.equal(sub.identical, true, `${sub.regions.filter((r) => r.kind === 'change').length} regions`);
    // a whole point (two pixels at this resolution) is a real movement
    assert.equal(diffPixels(s0, await render(f('s2.pdf'), 1)).identical, false);
  });

  it('does not hide a changed digit', async (t) => {
    if (!tools) return t.skip('poppler, qpdf or reportlab is not installed here');
    py('from reportlab.pdfgen import canvas\nfrom reportlab.lib.pagesizes import A4\nimport sys\nfor n,a in (("t1","1,830.00"),("t2","1,880.00")):\n  c=canvas.Canvas(sys.argv[1]+"/"+n+".pdf",pagesize=A4,invariant=1);c.setFont("Times-Roman",11)\n  c.drawString(60,700,"Total amount payable is USD "+a+" including all taxes.");c.save()', dir);
    const v = diffPixels(await render(f('t1.pdf'), 1), await render(f('t2.pdf'), 1));
    assert.equal(v.identical, false);
    const r = await compareDocuments(bytes('t1.pdf'), bytes('t2.pdf'));
    assert.equal(r.changes[0]?.before, '1,830.00');
    assert.equal(r.changes[0]?.after, '1,880.00');
  });

  it('gives a small picture of a page that stays the same for the same page', async (t) => {
    if (!tools) return t.skip('poppler, qpdf or reportlab is not installed here');
    const a = signatureOf(await render(f('base.pdf'), 1, 60));
    const b = signatureOf(await render(f('same.pdf'), 1, 60));
    const c = signatureOf(await render(f('base.pdf'), 4, 60));
    assert.deepEqual([...a], [...b]);
    assert.notDeepEqual([...a], [...c]);
  });
});

describe('comparison: reports', () => {
  it('saves a PDF, an HTML and a JSON report that other tools read', async (t) => {
    if (!tools) return t.skip('poppler, qpdf or reportlab is not installed here');
    const result = await compareDocuments(bytes('base.pdf'), bytes('edited.pdf'));
    const a = await render(f('base.pdf'), 2);
    const b = await render(f('edited.pdf'), 2);
    const v = diffPixels(a, b);
    const png = async (p: Pixels): Promise<Uint8Array> => new Uint8Array(await sharp(Buffer.from(p.data), { raw: { width: p.width, height: p.height, channels: 4 } }).png().toBuffer());
    const visual: ReportVisual = { a: await png(a), b: await png(b), overlay: await png(composeOverlay(a, b, v)), regions: v.regions, changedPixels: v.changedPixels, ratio: v.ratio };
    const visuals = new Map([[1, visual]]);
    const input = { result, nameA: 'base.pdf', nameB: 'edited.pdf', when: '2026-12-14 21:30', visuals };
    const pdf = await reportPdf(input);
    fs.writeFileSync(f('report.pdf'), pdf.bytes);
    assert.equal(spawnSync('qpdf', ['--check', f('report.pdf')]).status, 0);
    const text = spawnSync('pdftotext', ['-layout', f('report.pdf'), '-'], { encoding: 'utf8' }).stdout;
    assert.match(text, /Document comparison/);
    assert.match(text, /base\.pdf/);
    assert.match(text, /fourteen/);
    assert.match(text, /thirty/);
    assert.match(text, new RegExp(`${result.summary.total} differences? found`));
    assert.match(text, /Typeface changed/);
    assert.match(text, /Visual comparison/);
    assert.ok(Number(spawnSync('pdfimages', ['-list', f('report.pdf')], { encoding: 'utf8' }).stdout.split('\n').filter((l) => /image/.test(l)).length) >= 3, 'the three page pictures are in the report');
    const html = reportHtml(input);
    fs.writeFileSync(f('report.html'), html);
    assert.ok(!/<script/i.test(html));
    const checked = py('import sys\nfrom html.parser import HTMLParser\nclass P(HTMLParser):\n  def __init__(s): super().__init__(); s.imgs=0; s.tables=0; s.err=None\n  def handle_starttag(s,t,a):\n    if t=="img": s.imgs+=1\n    if t=="table": s.tables+=1\np=P(); p.feed(open(sys.argv[1],encoding="utf8").read()); print(p.imgs, p.tables)', f('report.html')).trim().split(' ').map(Number);
    assert.equal(checked[0], 3);
    assert.ok((checked[1] as number) >= 3);
    assert.match(html, /<del>fourteen<\/del> → <ins>thirty<\/ins>/);
    const json = JSON.parse(reportJson(input)) as { summary: { total: number }; changes: unknown[]; pages: Array<{ visual: unknown }> };
    assert.equal(json.summary.total, result.summary.total);
    assert.equal(json.changes.length, result.changes.length);
    assert.ok(json.pages[1]?.visual);
  });

  it('says how many characters the PDF report could not write, and the HTML report keeps them', async () => {
    const a = await textPage(['Price list']);
    const b = await textPage(['Price list', 'Café olé']);
    const result = await compareDocuments(a, b);
    const A = await extractDocument(a);
    const B = await extractDocument(b);
    B.pages[0]!.words.push({ ...B.pages[0]!.words[0]!, text: '価格表', order: 99 });
    const withCjk = compareExtracts(A, B);
    const pdf = await reportPdf({ result: withCjk, nameA: '価格.pdf', nameB: 'b.pdf', when: 'now' });
    assert.ok(pdf.replacedCharacters >= 3);
    assert.match(reportHtml({ result: withCjk, nameA: '価格.pdf', nameB: 'b.pdf', when: 'now' }), /価格表/);
    assert.ok(result.summary.total >= 1);
  });
});

describe('comparison: scanned documents', () => {
  it('compares the recognized text of two scans, and says so', async (t) => {
    if (!tools || !(await haveTesseract) || !have('tesseract')) return t.skip('Tesseract or poppler is not installed here');
    const deps = { encodePng: pngOfGray, recognize: (p: Uint8Array, o: { languages: string[]; psm: number; dpi: number }) => recognizePicture(p, o), orientation: (p: Uint8Array) => detectOrientation(p, {}) };
    const scan = async (lines: string[], name: string): Promise<Uint8Array> => {
      const src = f(`${name}-src.pdf`);
      fs.writeFileSync(src, await textPage(lines));
      const png = rasterize(src, 200, f(`${name}-png`));
      const pdf = await scanPdf(new Uint8Array(fs.readFileSync(png)), 612, 792);
      const r = await ocrPageImage(await grayOf(png), { width: 612, height: 792 }, { ...DEFAULT_PAGE_OCR, dpi: 200 }, deps);
      return (await applyOperation(pdf, { kind: 'ocr-apply', pages: [{ page: 0, words: r.words }] })).bytes;
    };
    const A = await scan(['Settlement agreement between Northwind and Wingtip', 'Payment is due on delivery of the goods.', 'Reference number 48151623 applies to all parties.'], 'sa');
    const B = await scan(['Settlement agreement between Northwind and Wingtip', 'Payment is due within thirty days of the goods.', 'Reference number 48151623 applies to all parties.'], 'sb');
    const ex = await extractDocument(A);
    assert.equal(ex.pages[0]?.textKind, 'ocr');
    const r = await compareDocuments(A, B);
    const text = r.changes.filter((c) => c.kind.startsWith('text-'));
    assert.ok(text.length >= 1);
    assert.ok(text.every((c) => c.fromOcr));
    assert.match(text.map((c) => c.before + ' ' + c.after).join(' '), /delivery/);
    assert.match(text.map((c) => c.after).join(' '), /thirty/);
    assert.equal(r.changes.filter((c) => /font|size|style|position/.test(c.kind)).length, 0);
    assert.ok(r.warnings.some((w) => /recognized text/.test(w)));
    // a scan without recognized text says that its words cannot be compared
    const bare = await scanPdf(new Uint8Array(fs.readFileSync(f('sa-png.png'))), 612, 792);
    const r2 = await compareDocuments(bare, B);
    assert.ok(r2.warnings.some((w) => /has no text/.test(w)));
  });
});
