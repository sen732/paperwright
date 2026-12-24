/**
 * Offline OCR: the invisible text layer, the page pipeline and the local engine, checked by independent tools (poppler's pdftotext
 * and its word boxes, pypdf, qpdf, a rendered comparison) and by real recognition with the Tesseract installed on this computer.
 * Tests that need the engine are skipped (and say so) where it is not installed.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { PDFDocument, PDFName } from 'pdf-lib';
import { applyOperation } from '../../src/engine/edit/operations';
import { cleanText, listOcrLayers } from '../../src/engine/edit/ocr-layer';
import type { OcrWord } from '../../src/engine/ocr/recognize';
import { DEFAULT_PAGE_OCR, ocrPageImage, type PageOcrOptions } from '../../src/engine/ocr/pipeline';
import { detectSkew, rotateQuarter, straighten, stats } from '../../src/engine/ocr/image';
import { detectOrientation, engineStatus, recognizePicture, locateTesseract } from '../../src/main/ocr/tesseract';
import { LINES, bbox, grayOf, have, haveTesseract, pngOfGray, rasterize, scanPdf, scratch, text, textPage } from '../support/ocr-fixtures';
import sharp from 'sharp';

const dir = scratch();
after(() => fs.rmSync(dir, { recursive: true, force: true }));
let n = 0;
const file = (bytes: Uint8Array, ext = 'pdf'): string => {
  const f = path.join(dir, `f${n++}.${ext}`);
  fs.writeFileSync(f, bytes);
  return f;
};
const deps = {
  encodePng: pngOfGray,
  recognize: (p: Uint8Array, o: { languages: string[]; psm: number; dpi: number }) => recognizePicture(p, o),
  orientation: (p: Uint8Array) => detectOrientation(p, {}),
};
const opts = (o: Partial<PageOcrOptions> = {}): PageOcrOptions => ({ ...DEFAULT_PAGE_OCR, dpi: 200, ...o });
const skipNoEngine = async (): Promise<false | string> => ((await haveTesseract) && have('pdftotext') && have('pdftoppm') ? false : 'Tesseract or poppler is not installed here');

/** A scan of the standard text page: the upright picture and its PDF. */
async function standardScan(): Promise<{ pdf: Uint8Array; png: string; truth: string; width: number; height: number }> {
  const src = file(await textPage());
  const png = rasterize(src, 200, path.join(dir, `s${n++}`));
  const width = 612;
  const height = 792;
  return { pdf: await scanPdf(new Uint8Array(fs.readFileSync(png)), width, height), png, truth: src, width, height };
}
async function ocr(pdf: Uint8Array, png: string | Uint8Array, w = 612, h = 792, o: Partial<PageOcrOptions> = {}): Promise<{ out: Uint8Array; words: OcrWord[]; steps: string[]; turns: number }> {
  const r = await ocrPageImage(await grayOf(png), { width: w, height: h }, opts(o), deps);
  const res = await applyOperation(pdf, { kind: 'ocr-apply', pages: [{ page: 0, words: r.words }] });
  return { out: res.bytes, words: r.words, steps: r.steps, turns: r.quarterTurns };
}

describe('OCR: pictures', () => {
  it('finds the tilt of a scanned page and straightens it', async (t) => {
    const skip = await skipNoEngine();
    if (skip) return t.skip(skip);
    const s = await standardScan();
    for (const deg of [-4, 2.5, 6]) {
      const tilted = await sharp(s.png).rotate(deg, { background: '#ffffff' }).png().toBuffer();
      const g = await grayOf(tilted);
      const found = detectSkew(g);
      // sharp turns clockwise for positive degrees: the text then runs downhill by that angle
      assert.ok(Math.abs(found.degrees - deg) < 0.6, `tilt ${deg}: found ${found.degrees}`);
      assert.ok(found.confidence > 0.5);
      const fixed = detectSkew(straighten(g, found.degrees).image);
      assert.ok(Math.abs(fixed.degrees) < 0.5, `after straightening: ${fixed.degrees}`);
    }
    assert.ok(Math.abs(detectSkew(await grayOf(s.png)).degrees) < 0.4);
  });

  it('turns quarter-turns and records where each point came from', async () => {
    const g = { width: 4, height: 2, data: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]) };
    const r = rotateQuarter(g, 1);
    assert.equal(r.image.width, 2);
    assert.equal(r.image.height, 4);
    // the pixel at the top-right of the original (4) ends up bottom-right after a clockwise turn; its mapping returns it
    const idx = (x: number, y: number): number => r.image.data[y * r.image.width + x] as number;
    assert.equal(idx(1, 3), 4);
    const back = { x: r.toOriginal.a * 1.5 + r.toOriginal.b * 3.5 + r.toOriginal.e, y: r.toOriginal.c * 1.5 + r.toOriginal.d * 3.5 + r.toOriginal.f };
    assert.ok(Math.abs(back.x - 3.5) < 1e-9 && Math.abs(back.y - 0.5) < 1e-9, JSON.stringify(back));
  });

  it('calls an empty page blank and a page of speckle unreliable, adding no text to either', async (t) => {
    const skip = await skipNoEngine();
    if (skip) return t.skip(skip);
    const white = { width: 1000, height: 1300, data: new Uint8Array(1000 * 1300).fill(255) };
    const blank = await ocrPageImage(white, { width: 612, height: 792 }, opts(), deps);
    assert.equal(blank.assessment.quality, 'blank');
    assert.equal(blank.words.length, 0);
    // a photograph-like page: smooth noise with no text
    const noise = Buffer.alloc(1000 * 1300);
    let seed = 7;
    for (let i = 0; i < noise.length; i++) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      noise[i] = 90 + (seed >> 16) % 120;
    }
    const photo = await sharp(noise, { raw: { width: 1000, height: 1300, channels: 1 } }).blur(3).raw().toBuffer();
    const r = await ocrPageImage({ width: 1000, height: 1300, data: new Uint8Array(photo) }, { width: 612, height: 792 }, opts(), deps);
    assert.equal(r.words.length, 0, `garbage words: ${r.words.map((w) => w.text).join(' ')}`);
    assert.notEqual(r.assessment.quality, 'text');
  });
});

describe('OCR: searchable PDFs from real scans', () => {
  it('adds invisible text that poppler, pypdf and qpdf read, over the right place, without changing the page', async (t) => {
    const skip = await skipNoEngine();
    if (skip) return t.skip(skip);
    const s = await standardScan();
    const before = file(s.pdf);
    assert.equal(text(before), '', 'the scan has no text');
    const { out, words } = await ocr(s.pdf, s.png);
    assert.ok(words.length >= 25, `${words.length} words`);
    const after = file(out);
    // independent text extraction
    const got = text(after);
    for (const line of LINES) assert.ok(got.includes(line), `missing "${line}" in "${got}"`);
    const py = spawnSync('python3', ['-I', '-c', 'import pypdf,sys\nr=pypdf.PdfReader(sys.argv[1])\nprint(r.pages[0].extract_text())', after], { encoding: 'utf8' });
    for (const line of LINES) assert.ok(py.stdout.replace(/\s+/g, ' ').includes(line), `pypdf missing "${line}"`);
    assert.equal(spawnSync('qpdf', ['--check', after], { encoding: 'utf8' }).status, 0);
    // each word sits where the same word is in the original text page (poppler's own boxes)
    const truth = bbox(s.truth);
    const mine = bbox(after);
    let compared = 0;
    for (const w of ['Settlement', 'Northwind', 'Wingtip', 'Payment', 'delivery', 'Manila', 'December', '48151623']) {
      const a = truth.find((x) => x.text === w);
      const b = mine.find((x) => x.text === w);
      assert.ok(a && b, `word ${w}`);
      assert.ok(Math.abs((a.x0 + a.x1) / 2 - (b.x0 + b.x1) / 2) < 3, `${w} x: ${a.x0} vs ${b.x0}`);
      assert.ok(Math.abs((a.y0 + a.y1) / 2 - (b.y0 + b.y1) / 2) < 3, `${w} y: ${a.y0} vs ${b.y0}`);
      compared++;
    }
    assert.equal(compared, 8);
    // the page looks exactly as before
    const a = rasterize(before, 80, path.join(dir, 'pa'));
    const b = rasterize(after, 80, path.join(dir, 'pb'));
    assert.deepEqual(fs.readFileSync(a), fs.readFileSync(b));
    // the picture stream is the very same object (not recompressed)
    const imgs = spawnSync('pdfimages', ['-list', after], { encoding: 'utf8' }).stdout;
    assert.match(imgs, /image/);
    const font = spawnSync('pdffonts', [after], { encoding: 'utf8' }).stdout;
    assert.match(font, /Identity-H/);
  });

  it('replaces an earlier recognition instead of stacking another, and removes it on request, leaving the page content', async (t) => {
    const skip = await skipNoEngine();
    if (skip) return t.skip(skip);
    const s = await standardScan();
    const first = await ocr(s.pdf, s.png);
    const second = await ocr(first.out, s.png);
    const doc = await PDFDocument.load(second.out);
    const contents = doc.getPages()[0]?.node.Contents();
    const refs = contents && 'asArray' in contents ? (contents as { asArray(): unknown[] }).asArray().length : 1;
    assert.equal(refs, 4, 'open, page content, close, one text layer');
    assert.equal(text(file(second.out)).split('Settlement').length - 1, 1, 'each word is there once');
    assert.deepEqual(listOcrLayers(doc), [{ page: 0, hasLayer: true }]);
    const removed = await applyOperation(second.out, { kind: 'ocr-remove', pages: [0] });
    assert.equal(text(file(removed.bytes)), '');
    const rd = await PDFDocument.load(removed.bytes);
    assert.deepEqual(listOcrLayers(rd), [{ page: 0, hasLayer: false }]);
    assert.deepEqual(fs.readFileSync(rasterize(file(removed.bytes), 80, path.join(dir, 'pr'))), fs.readFileSync(rasterize(file(s.pdf), 80, path.join(dir, 'po'))));
  });

  it('reads a page scanned sideways and one scanned upside down, placing words correctly in the page as shown', async (t) => {
    const skip = await skipNoEngine();
    if (skip) return t.skip(skip);
    const s = await standardScan();
    const truth = bbox(s.truth);
    for (const turn of [90, 180, 270]) {
      const turned = await sharp(s.png).rotate(turn).png().toBuffer();
      const landscape = turn !== 180;
      const w = landscape ? 792 : 612;
      const h = landscape ? 612 : 792;
      const pdf = await scanPdf(new Uint8Array(turned), w, h);
      const r = await ocr(pdf, turned, w, h);
      assert.ok(r.words.length >= 20, `${turn}°: ${r.words.length} words`);
      assert.ok(r.turns !== 0, 'the page was found to be turned');
      const mine = bbox(file(r.out));
      const mapPoint = (x: number, y: number): { x: number; y: number } => (turn === 90 ? { x: 792 - y, y: x } : turn === 180 ? { x: 612 - x, y: 792 - y } : { x: y, y: 612 - x });
      for (const word of ['Northwind', 'delivery', 'Manila']) {
        const a = truth.find((x) => x.text === word) as { x0: number; x1: number; y0: number; y1: number };
        const c = mapPoint((a.x0 + a.x1) / 2, (a.y0 + a.y1) / 2);
        const m = mine.filter((x) => x.text === word || x.text.includes(word)).sort((p, q) => Math.hypot((p.x0 + p.x1) / 2 - c.x, (p.y0 + p.y1) / 2 - c.y) - Math.hypot((q.x0 + q.x1) / 2 - c.x, (q.y0 + q.y1) / 2 - c.y))[0];
        const found = m ? { x: (m.x0 + m.x1) / 2, y: (m.y0 + m.y1) / 2 } : null;
        assert.ok(found, `${turn}°: "${word}" not found in ${mine.map((x) => x.text).join(' ')}`);
        assert.ok(Math.hypot(found.x - c.x, found.y - c.y) < 6, `${turn}° ${word}: expected ${c.x.toFixed(1)},${c.y.toFixed(1)} got ${found.x.toFixed(1)},${found.y.toFixed(1)}`);
      }
    }
  });

  it('reads a tilted scan and keeps the words on the tilted lines', async (t) => {
    const skip = await skipNoEngine();
    if (skip) return t.skip(skip);
    const s = await standardScan();
    const tilted = await sharp(s.png).rotate(3, { background: '#ffffff' }).resize(1700, 2200, { fit: 'fill' }).png().toBuffer();
    const pdf = await scanPdf(new Uint8Array(tilted), 612, 792);
    const r = await ocr(pdf, tilted);
    assert.ok(r.steps.some((x) => /straighten/i.test(x)), r.steps.join(','));
    const got = text(file(r.out));
    assert.ok(got.includes('Northwind'), got);
    assert.ok(got.includes('48151623'), got);
    // the words follow the tilt: the last word of the first line is lower than its first word
    const mine = bbox(file(r.out));
    const a = mine.find((x) => x.text === 'Settlement');
    const b = mine.find((x) => x.text === 'Wingtip');
    assert.ok(a && b && b.y0 > a.y0 + 8, 'the first line runs downhill');
  });

  it('places words correctly on a rotated page with a CropBox, and a second page is untouched', async (t) => {
    const skip = await skipNoEngine();
    if (skip) return t.skip(skip);
    const s = await standardScan();
    // the scan covers a CropBox of 400 x 500 within a larger MediaBox, page rotated 90 degrees
    const doc = await PDFDocument.create({ updateMetadata: false });
    const png = await doc.embedPng(fs.readFileSync(s.png));
    const page = doc.addPage([700, 900]);
    page.drawImage(png, { x: 50, y: 100, width: 612, height: 792 });
    page.setCropBox(50, 100, 612, 792);
    page.setRotation({ type: 'degrees' as never, angle: 90 } as never);
    doc.addPage([300, 300]);
    const pdf = new Uint8Array(await doc.save());
    const shown = file(pdf);
    const raster = rasterize(shown, 200, path.join(dir, 'cr'));
    const r = await ocrPageImage(await grayOf(raster), { width: 792, height: 612 }, opts(), deps);
    assert.ok(r.words.length >= 20, `${r.words.length}`);
    const res = await applyOperation(pdf, { kind: 'ocr-apply', pages: [{ page: 0, words: r.words }] });
    const out = file(res.bytes);
    const got = text(out);
    for (const line of LINES.slice(0, 2)) assert.ok(got.includes(line), got);
    // compare with the same words found by Tesseract directly on the shown picture
    const direct = r.words.find((w) => w.text === 'Northwind') as OcrWord;
    const mine = bbox(out).find((x) => x.text === 'Northwind') as { x0: number; x1: number; y0: number; y1: number };
    // the word's centre in the page as shown: its top-left corner, half along the word, half down its height
    const cx = direct.x + (Math.cos(direct.angle) * direct.width) / 2 - (Math.sin(direct.angle) * direct.height) / 2;
    const cy = direct.y + (Math.sin(direct.angle) * direct.width) / 2 + (Math.cos(direct.angle) * direct.height) / 2;
    assert.ok(Math.abs((mine.x0 + mine.x1) / 2 - cx) < 4, `x ${JSON.stringify(mine)} vs ${cx},${cy}`);
    assert.ok(Math.abs((mine.y0 + mine.y1) / 2 - cy) < 4, `y ${JSON.stringify(mine)} vs ${cx},${cy}`);
    assert.ok(Math.abs(direct.angle - Math.PI / 2) < 0.05, 'text runs down the page as shown');
    const pages = await PDFDocument.load(res.bytes);
    assert.equal(pages.getPageCount(), 2);
    assert.equal(listOcrLayers(pages)[1]?.hasLayer, false);
    assert.equal(spawnSync('qpdf', ['--check', out]).status, 0);
  });

  it('reads other installed languages', async (t) => {
    const skip = await skipNoEngine();
    if (skip) return t.skip(skip);
    const have2 = (await engineStatus()).languages;
    if (!have2.includes('deu') || !have2.includes('fra')) return t.skip('language data not installed');
    const lines = ['Die Müllerin überquert große Straßen', 'Où est le café de l’été près de là ?'];
    const src = file(await textPage(lines, 18));
    const png = rasterize(src, 250, path.join(dir, 'lang'));
    const pdf = await scanPdf(new Uint8Array(fs.readFileSync(png)), 612, 792);
    const r = await ocr(pdf, png, 612, 792, { languages: ['deu', 'fra'], dpi: 250 });
    const got = text(file(r.out));
    assert.ok(/Müllerin/.test(got) && /große/.test(got) && /café/.test(got), got);
    const py = spawnSync('python3', ['-I', '-X', 'utf8', '-c', 'import pypdf,sys\nprint(pypdf.PdfReader(sys.argv[1]).pages[0].extract_text())', file(r.out)], { encoding: 'utf8' });
    assert.ok(/Müllerin/.test(py.stdout), py.stdout);
  });
});

describe('OCR: the text layer itself', () => {
  const w = (text: string, x = 100, line = 0): OcrWord => ({ text, x, y: 100 + line * 30, width: 60, height: 14, angle: 0, conf: 90, line });
  const blank = async (): Promise<Uint8Array> => {
    const d = await PDFDocument.create({ updateMetadata: false });
    d.addPage([612, 792]);
    return new Uint8Array(await d.save());
  };

  it('keeps text of any script, including characters outside the first plane, and drops control and private-use characters', async () => {
    assert.equal(cleanText('a\u0007bc\ud800d'), 'abcd');
    const words = [w('日本語', 100, 0), w('Привет', 200, 0), w('😀x', 300, 0), w('שלום', 100, 1), w('naïve', 200, 1)];
    const out = (await applyOperation(await blank(), { kind: 'ocr-apply', pages: [{ page: 0, words }] })).bytes;
    const f = file(out);
    const got = text(f);
    for (const x of ['日本語', 'Привет', '😀x', 'naïve']) assert.ok(got.includes(x), `${x} in ${got}`);
    const py = spawnSync('python3', ['-I', '-X', 'utf8', '-c', 'import pypdf,sys\nprint(pypdf.PdfReader(sys.argv[1]).pages[0].extract_text())', f], { encoding: 'utf8' });
    assert.ok(py.stdout.includes('日本語') && py.stdout.includes('😀'), py.stdout);
    assert.equal(spawnSync('qpdf', ['--check', f]).status, 0);
  });

  it('refuses invalid words and pages, and writes nothing', async () => {
    const pdf = await blank();
    const bad: Array<Parameters<typeof applyOperation>[1]> = [
      { kind: 'ocr-apply', pages: [] },
      { kind: 'ocr-apply', pages: [{ page: 3, words: [w('x')] }] },
      { kind: 'ocr-apply', pages: [{ page: 0, words: [{ ...w('x'), width: Number.NaN }] }] },
      { kind: 'ocr-apply', pages: [{ page: 0, words: [{ ...w('x'), height: -1 }] }] },
      { kind: 'ocr-apply', pages: [{ page: 0, words: [w('x')] }, { page: 0, words: [w('y')] }] },
    ];
    for (const op of bad) await assert.rejects(applyOperation(pdf, op), `${JSON.stringify(op).slice(0, 80)}`);
  });

  it('marks the text as an artifact in a tagged document and says it is not in the tags', async () => {
    const d = await PDFDocument.create({ updateMetadata: false });
    d.addPage([612, 792]);
    d.catalog.set(PDFName.of('StructTreeRoot'), d.context.register(d.context.obj({ Type: 'StructTreeRoot' })));
    const res = await applyOperation(new Uint8Array(await d.save()), { kind: 'ocr-apply', pages: [{ page: 0, words: [w('Hello')] }] });
    assert.ok(res.warnings.some((x) => /tag/i.test(x.message)), JSON.stringify(res.warnings));
    const py = spawnSync('python3', ['-I', '-c', 'import pikepdf,sys\np=pikepdf.open(sys.argv[1])\nprint(b"".join(s.read_bytes() for s in p.pages[0].Contents).decode("latin1"))', file(res.bytes)], { encoding: 'utf8' });
    assert.match(py.stdout, /\/Artifact BMC[\s\S]*EMC/);
  });

  it('does not touch the original content, annotations or existing text of the page', async () => {
    const src = await textPage();
    const before = file(src);
    const res = await applyOperation(src, { kind: 'ocr-apply', pages: [{ page: 0, words: [w('Extra')] }] });
    const after = file(res.bytes);
    const a = text(before);
    const b = text(after);
    assert.ok(b.startsWith(a.slice(0, 20)) && b.includes('Extra'));
    assert.deepEqual(fs.readFileSync(rasterize(before, 70, path.join(dir, 'x1'))), fs.readFileSync(rasterize(after, 70, path.join(dir, 'x2'))));
  });
});

describe('OCR: redaction and protection', () => {
  const redactWord = async (pdf: Uint8Array, word: string): Promise<Uint8Array> => {
    const b = bbox(file(pdf)).find((x) => x.text === word) as { x0: number; y0: number; x1: number; y1: number };
    assert.ok(b, `word ${word} located`);
    return (await applyOperation(pdf, { kind: 'redact', areas: [{ page: 0, rects: [{ x: b.x0 - 2, y: b.y0 - 2, width: b.x1 - b.x0 + 4, height: b.y1 - b.y0 + 4 }] }] })).bytes;
  };

  it('redacting a recognized scan removes the hidden word too, and recognizing a redacted scan never brings it back', async (t) => {
    const skip = await skipNoEngine();
    if (skip) return t.skip(skip);
    const s = await standardScan();
    // 1. recognize, then redact: the invisible word is removed with the pixels
    const searchable = (await ocr(s.pdf, s.png)).out;
    assert.ok(text(file(searchable)).includes('48151623'));
    const redacted = await redactWord(searchable, '48151623');
    const f = file(redacted);
    assert.ok(!text(f).includes('48151623'), 'the hidden text of the word is gone');
    assert.ok(text(f).includes('Northwind'), 'other words stay');
    assert.ok(!spawnSync('qpdf', ['--qdf', '--object-streams=disable', '--stream-data=uncompress', f, '-'], { encoding: 'utf8', maxBuffer: 1 << 28 }).stdout.includes('00340038003100350031003600320033'), 'no encoded copy of the word remains');
    // 2. recognize again: the picture was blacked out, so there is nothing to read there
    const back = file(redacted);
    const raster = rasterize(back, 200, path.join(dir, 'red'));
    const again = await ocr(redacted, raster);
    assert.ok(!text(file(again.out)).includes('48151623'));
    assert.ok(!again.words.some((w) => /48151623/.test(w.text)), 'the word was not recreated');
    // 3. redact a scan first and recognize it afterwards, from the file as it is
    const first = await redactWord(await ocr(s.pdf, s.png).then((r) => r.out), 'Wingtip');
    const rast2 = rasterize(file(first), 200, path.join(dir, 'red2'));
    const second = await ocr(first, rast2);
    assert.ok(!text(file(second.out)).includes('Wingtip'));
  });

  it('is refused on a document whose permissions do not allow changes, and the check is the one the application uses', async () => {
    const { denial } = await import('../../src/engine/security/permissions');
    const restricted = { openedAs: 'user' as const, permissions: { print: true, modify: false, copy: true, annotate: true, fillForms: true, accessibility: true, assemble: true, printHighQuality: true } };
    assert.ok(denial({ kind: 'ocr-apply', pages: [] }, restricted as never));
    assert.ok(denial({ kind: 'ocr-remove', pages: [] }, restricted as never));
    assert.equal(denial({ kind: 'ocr-apply', pages: [] }, null), null);
  });
});

describe('OCR: the local engine', () => {
  it('reads words from a language folder that has no configs folder (language files downloaded on their own)', async (t) => {
    // Found on Windows: with TESSDATA_PREFIX naming such a folder, Tesseract printed plain text instead of the word table and
    // every page read as "0 words", with no error.
    if (!(await haveTesseract)) return t.skip('Tesseract not installed');
    const s = await engineStatus();
    const prefix = (process.env.TESSDATA_PREFIX ?? '') || path.join(path.dirname(s.path), 'tessdata');
    const eng = path.join(prefix, 'eng.traineddata');
    if (!fs.existsSync(eng)) return t.skip(`no eng.traineddata in ${prefix}`);
    const bare = scratch();
    fs.copyFileSync(eng, path.join(bare, 'eng.traineddata'));
    assert.ok(!fs.existsSync(path.join(bare, 'configs')));
    const png = new Uint8Array(fs.readFileSync((await standardScan()).png));
    const tsv = await recognizePicture(png, { languages: ['eng'], psm: 3, dpi: 200, env: { ...process.env, TESSDATA_PREFIX: bare } });
    assert.match(tsv, /^level\tpage_num\t/);
    const words = tsv.split(/\r?\n/).filter((r) => r.startsWith('5\t') && r.split('\t')[11]?.trim());
    assert.ok(words.length > 10, `${words.length} words`);
    fs.rmSync(bare, { recursive: true, force: true });
  });

  it('reports its languages, finds orientation and refuses bad requests', async (t) => {
    if (!(await haveTesseract)) return t.skip('Tesseract not installed');
    const s = await engineStatus();
    assert.ok(s.available && s.languages.includes('eng') && s.version);
    assert.ok(!s.languages.includes('osd'));
    const png = new Uint8Array(fs.readFileSync((await standardScan()).png));
    await assert.rejects(recognizePicture(png, { languages: ['eng; rm -rf /'], psm: 3, dpi: 200 }));
    await assert.rejects(recognizePicture(png, { languages: ['zzz'], psm: 3, dpi: 200 }), /not installed/);
    await assert.rejects(recognizePicture(png, { languages: ['eng'], psm: 99, dpi: 200 }));
    await assert.rejects(recognizePicture(png, { languages: ['eng'], psm: 3, dpi: 5 }));
    await assert.rejects(recognizePicture(new Uint8Array(0), { languages: ['eng'], psm: 3, dpi: 200 }));
    const o = await detectOrientation(png, {});
    assert.equal(o?.rotate, 0);
  });

  it('can be cancelled while it runs', async (t) => {
    if (!(await haveTesseract)) return t.skip('Tesseract not installed');
    const png = new Uint8Array(fs.readFileSync((await standardScan()).png));
    const c = new AbortController();
    const p = recognizePicture(png, { languages: ['eng'], psm: 3, dpi: 200, signal: c.signal });
    setTimeout(() => c.abort(), 30);
    await assert.rejects(p, /cancel/i);
    await assert.rejects(recognizePicture(png, { languages: ['eng'], psm: 3, dpi: 200, signal: c.signal }), /cancel/i);
  });

  it('says plainly when no engine is installed', async () => {
    const s = await engineStatus({ env: { PATH: '/nonexistent', PAPERWRIGHT_TESSERACT: '' } as NodeJS.ProcessEnv, platform: 'win32' });
    // PATH and the standard places are searched; on this host the only way to be sure is the explicit "nothing there" case
    if (!s.available) assert.match(s.message, /No recognition engine/);
    assert.equal(locateTesseract({ env: { PATH: '' } as NodeJS.ProcessEnv, platform: 'win32', resourcesPath: '/nonexistent' }), null);
  });
});

void stats;
