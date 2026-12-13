/**
 * Batch workflows and Bates numbering across files. Independent checks: pdftotext reads every output page and the numbers must be
 * exactly the expected consecutive series; qpdf --check validates the files; the inputs are never changed.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { batesBatch, batesIndexCsv, runBatch, type BatesBatchParams, type BatchFile } from '../../src/engine/edit/batch';
import { applyOperation } from '../../src/engine/edit/operations';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-batch-t-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
let n = 0;
const tmp = (bytes: Uint8Array): string => {
  const f = path.join(dir, `f${n++}.pdf`);
  fs.writeFileSync(f, bytes);
  return f;
};
const qpdfOk = (bytes: Uint8Array): void => {
  const q = spawnSync('qpdf', ['--check', tmp(bytes)], { encoding: 'utf8' });
  assert.equal(q.status, 0, q.stdout + q.stderr);
};

async function make(name: string, pages: number): Promise<BatchFile> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < pages; i++) {
    const p = doc.addPage([612, 792]);
    p.drawText(`${name} page ${i + 1} body text`, { x: 72, y: 700, size: 14, font });
  }
  return { name, bytes: new Uint8Array(await doc.save({ useObjectStreams: false })) };
}

/** Each page's text as an independent extractor sees it. */
function pageTexts(bytes: Uint8Array): string[] {
  const f = tmp(bytes);
  const info = spawnSync('pdfinfo', [f], { encoding: 'utf8' }).stdout;
  const pages = Number(/Pages:\s+(\d+)/.exec(info)?.[1]);
  const out: string[] = [];
  for (let p = 1; p <= pages; p++) out.push(spawnSync('pdftotext', ['-f', String(p), '-l', String(p), '-layout', f, '-'], { encoding: 'utf8' }).stdout);
  return out;
}
const batesOn = (bytes: Uint8Array, re: RegExp): Array<string | null> => pageTexts(bytes).map((t) => re.exec(t)?.[0] ?? null);

const params = (o: Partial<BatesBatchParams> = {}): BatesBatchParams => ({
  prefix: 'ACME-',
  suffix: '',
  digits: 6,
  start: 1,
  mode: 'continuous',
  stamp: { font: 'Helvetica', bold: false, italic: false, size: 10, color: { r: 0, g: 0, b: 0 }, opacity: 1, anchor: 'bottom-right', marginX: 36, marginY: 24 },
  nameSuffix: '_bates',
  ...o,
});

describe('Bates numbering across files', () => {
  it('numbers continue from file to file in the order given; pdftotext reads the exact series; inputs are untouched', async () => {
    const files = [await make('a.pdf', 3), await make('b.pdf', 5), await make('c.pdf', 2)];
    const copies = files.map((f) => f.bytes.slice());
    const r = await batesBatch(files, params());
    assert.deepEqual(r.results.map((x) => x.outcome), ['done', 'done', 'done']);
    const series: Array<string | null> = [];
    for (const res of r.results) {
      qpdfOk(res.bytes as Uint8Array);
      series.push(...batesOn(res.bytes as Uint8Array, /ACME-\d{6}/));
    }
    assert.deepEqual(series, Array.from({ length: 10 }, (_, i) => `ACME-${String(i + 1).padStart(6, '0')}`));
    assert.deepEqual(r.index.map((x) => [x.first, x.last, x.numbered]), [['ACME-000001', 'ACME-000003', 3], ['ACME-000004', 'ACME-000008', 5], ['ACME-000009', 'ACME-000010', 2]]);
    assert.ok(r.index.every((x) => x.verified));
    assert.equal(r.next, 11);
    files.forEach((f, i) => assert.deepEqual(f.bytes, copies[i]));
    // the page content itself is unchanged
    assert.match(pageTexts(r.results[1]!.bytes as Uint8Array)[0] ?? '', /b\.pdf page 1 body text/);
    assert.equal(r.results[0]!.outputName, 'a_bates.pdf');
  });

  it('prefix, suffix, padding and a high start number; restart mode starts every file again', async () => {
    const files = [await make('x.pdf', 2), await make('y.pdf', 2)];
    const c = await batesBatch(files, params({ prefix: 'DOC', suffix: '-CONF', digits: 4, start: 998 }));
    assert.deepEqual(c.results.flatMap((x) => batesOn(x.bytes as Uint8Array, /DOC\d+-CONF/)), ['DOC0998-CONF', 'DOC0999-CONF', 'DOC1000-CONF', 'DOC1001-CONF']);
    const r = await batesBatch(files, params({ mode: 'restart', start: 5 }));
    assert.deepEqual(r.results.flatMap((x) => batesOn(x.bytes as Uint8Array, /ACME-\d{6}/)), ['ACME-000005', 'ACME-000006', 'ACME-000005', 'ACME-000006']);
  });

  it('page range: only those pages of each file are numbered, consecutively; a file outside the range is skipped without using numbers', async () => {
    const files = [await make('p.pdf', 6), await make('q.pdf', 2), await make('r.pdf', 5)];
    const r = await batesBatch(files, params({ from: 3, to: 5 }));
    assert.deepEqual(r.results.map((x) => x.outcome), ['done', 'skipped', 'done']);
    assert.match(r.results[1]!.reason ?? '', /outside the page range/);
    assert.deepEqual(batesOn(r.results[0]!.bytes as Uint8Array, /ACME-\d{6}/), [null, null, 'ACME-000001', 'ACME-000002', 'ACME-000003', null]);
    assert.deepEqual(batesOn(r.results[2]!.bytes as Uint8Array, /ACME-\d{6}/), [null, null, 'ACME-000004', 'ACME-000005', 'ACME-000006']);
    assert.deepEqual(r.results[0]!.bates?.pages, [3, 4, 5]);
  });

  it('a damaged and an encrypted file fail alone: the others are numbered without a gap, and the reasons are given', async () => {
    const good1 = await make('g1.pdf', 2);
    const good2 = await make('g2.pdf', 2);
    const damaged: BatchFile = { name: 'damaged.pdf', bytes: new Uint8Array(Buffer.from('%PDF-1.4\nthis is not a pdf at all\n')) };
    const plain = tmp(good1.bytes);
    const enc = path.join(dir, `enc${n++}.pdf`);
    assert.equal(spawnSync('qpdf', ['--encrypt', 'user', 'owner', '256', '--', plain, enc]).status, 0);
    const encrypted: BatchFile = { name: 'locked.pdf', bytes: new Uint8Array(fs.readFileSync(enc)) };
    const r = await batesBatch([good1, damaged, encrypted, good2], params());
    assert.deepEqual(r.results.map((x) => x.outcome), ['done', 'failed', 'failed', 'done']);
    assert.ok((r.results[1]!.reason ?? '').length > 0);
    assert.match(r.results[2]!.reason ?? '', /encrypt|password/i);
    assert.deepEqual([...batesOn(r.results[0]!.bytes as Uint8Array, /ACME-\d{6}/), ...batesOn(r.results[3]!.bytes as Uint8Array, /ACME-\d{6}/)], ['ACME-000001', 'ACME-000002', 'ACME-000003', 'ACME-000004']);
    assert.equal(r.index.length, 2);
  });

  it('cancelling between files stops the run; finished files stay finished and the rest are reported cancelled', async () => {
    const files = [await make('c1.pdf', 1), await make('c2.pdf', 1), await make('c3.pdf', 1)];
    const ac = new AbortController();
    const r = await batesBatch(files, params(), { signal: ac.signal, onProgress: (p) => p.done === 1 && ac.abort() });
    assert.deepEqual(r.results.map((x) => x.outcome), ['done', 'cancelled', 'cancelled']);
    assert.equal(r.index.length, 1);
  });

  it('refuses nonsense settings before touching any file', async () => {
    const f = [await make('z.pdf', 1)];
    await assert.rejects(batesBatch(f, params({ start: -1 })), /whole number/);
    await assert.rejects(batesBatch(f, params({ digits: 0 })), /1 to 12/);
  });

  it('the production index is valid CSV and file names cannot become spreadsheet formulas', () => {
    const csv = batesIndexCsv([{ file: '=HYPERLINK("x")', output: 'a,"b".pdf', pages: 2, numbered: 2, first: 'A1', last: 'A2', verified: true }]);
    assert.match(csv, /^File,Output file,Pages/);
    assert.ok(csv.includes('\'=HYPERLINK(""x"")'));
    assert.ok(csv.includes('"a,""b"".pdf"'));
    assert.ok(csv.endsWith('\r\n'));
  });

  it('measured: 24 files of 40 pages are numbered, read back and verified; time and the last number are checked', async () => {
    const files: BatchFile[] = [];
    for (let i = 0; i < 24; i++) files.push(await make(`bulk${i}.pdf`, 40));
    const t0 = performance.now();
    const r = await batesBatch(files, params({ digits: 7 }));
    const ms = performance.now() - t0;
    assert.ok(r.results.every((x) => x.outcome === 'done'));
    assert.equal(r.index.at(-1)?.last, 'ACME-0000960');
    assert.ok(ms < 120_000, `${ms} ms`);
    console.log(`bates batch: 24 files × 40 pages in ${(ms / 1000).toFixed(1)} s (${(ms / 960).toFixed(1)} ms per page, including read-back)`);
  });
});

describe('runBatch with other edits', () => {
  it('applies any edit to every file with per-file results, and one failing file does not stop the rest', async () => {
    const files = [await make('r1.pdf', 2), { name: 'broken.pdf', bytes: new Uint8Array([1, 2, 3, 4]) }, await make('r2.pdf', 3)];
    const results = await runBatch(files, () => ({ ops: [{ kind: 'rotate', pages: [0], degrees: 90 }] }), '_rotated');
    assert.deepEqual(results.map((x) => x.outcome), ['done', 'failed', 'done']);
    assert.equal(results[0]!.pagesOut, 2);
    const out = await PDFDocument.load(results[2]!.bytes as Uint8Array);
    assert.equal(out.getPage(0).getRotation().angle, 90);
    assert.equal(out.getPage(1).getRotation().angle, 0);
    void applyOperation;
  });
});
