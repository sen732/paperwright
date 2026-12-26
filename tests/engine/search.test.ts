/**
 * Text matching and multi-document search. Fixtures: ordinary text PDFs, ligatures, text split across lines, a scanned page made
 * searchable by real OCR (tesseract), and an image-only page that has no text at all. The OCR'd text is checked against the page
 * image by an independent reader (pdftotext) so the test does not trust pdf.js alone.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { createNodePdfEngine } from '../../src/engine/node/node-engine';
import { searchSources, type SearchSource } from '../../src/engine/search/multi-search';
import { findMatches, regexProblem, snippet } from '../../src/engine/search/text-match';
import { convertImage } from '../support/image-convert';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-search-t-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const engine = createNodePdfEngine();
const opts = { matchCase: false, wholeWord: false };

async function textPdf(pages: string[][]): Promise<Uint8Array> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const lines of pages) {
    const p = doc.addPage([612, 792]);
    lines.forEach((l, i) => p.drawText(l, { x: 72, y: 700 - i * 14, size: 12, font }));
  }
  return new Uint8Array(await doc.save());
}

async function source(name: string, bytes: Uint8Array, hideText = false): Promise<{ s: SearchSource; close(): Promise<void> }> {
  const session = await engine.open(bytes);
  return { s: { id: name, name, pageCount: session.numPages, getPageText: (p) => session.getText(p), hideText }, close: () => session.destroy() };
}

describe('text matching', () => {
  it('case, whole word, white space, ligatures, soft hyphens, and positions in the original', () => {
    assert.deepEqual(findMatches('The Cat sat. concat CAT', 'cat', opts).map((m) => m.start), [4, 16, 20]);
    assert.deepEqual(findMatches('The Cat sat. concat CAT', 'cat', { matchCase: false, wholeWord: true }).map((m) => m.start), [4, 20]);
    assert.deepEqual(findMatches('The Cat sat. concat CAT', 'Cat', { matchCase: true, wholeWord: false }).map((m) => m.start), [4]);
    // line ends, tabs, no-break spaces and runs of spaces are one space; the match covers the real characters
    const t = 'pay  the\n\tamount due now';
    const m = findMatches(t, 'the amount due', opts);
    assert.equal(m.length, 1);
    assert.equal(t.slice(m[0]!.start, m[0]!.end), 'the\n\tamount due');
    // ligatures and a soft hyphen
    assert.equal(findMatches('oﬃce ﬁle co­operate', 'office', opts).length, 1);
    assert.equal(findMatches('oﬃce ﬁle co­operate', 'file', opts).length, 1);
    assert.equal(findMatches('co­operate', 'cooperate', opts).length, 1);
    // nothing for an empty or blank query; matches do not overlap
    assert.deepEqual(findMatches('abc', '   ', opts), []);
    assert.equal(findMatches('aaaa', 'aa', opts).length, 2);
    // regular-expression characters are plain text
    assert.equal(findMatches('a.c abc a+c', 'a.c', opts).length, 1);
    assert.equal(findMatches('a(b', '(', opts).length, 1);
    // non-Latin text and astral characters keep their positions
    const g = 'Ελληνικά 😀 κείμενο';
    const gm = findMatches(g, 'κείμενο', opts);
    assert.equal(g.slice(gm[0]!.start, gm[0]!.end), 'κείμενο');
  });

  it('snippets are one line with the match set apart', () => {
    const t = 'line one\nthe quick brown fox\njumps over the lazy dog and keeps on running for a very long time';
    const m = findMatches(t, 'fox', opts)[0]!;
    const s = snippet(t, m, 12);
    assert.equal(s.match, 'fox');
    assert.ok(!/\n/.test(s.before + s.after));
    assert.ok(s.after.endsWith('…'));
  });
});

describe('regular expressions', () => {
  const re = { matchCase: false, wholeWord: false, regex: true };
  it('finds patterns, honours case and whole word, and refuses patterns that can run away', () => {
    const t = 'Invoice INV-2024-0042 paid; inv-2023-0007 open; case 12345 and 678.';
    assert.deepEqual(findMatches(t, 'INV-\\d{4}-\\d{4}', re).map((m) => t.slice(m.start, m.end)), ['INV-2024-0042', 'inv-2023-0007']);
    assert.equal(findMatches(t, 'INV-\\d{4}-\\d{4}', { ...re, matchCase: true }).length, 1);
    assert.deepEqual(findMatches('cat concat cat', 'cat', { ...re, wholeWord: true }).map((m) => m.start), [0, 11]);
    assert.deepEqual(findMatches(t, '\\b\\d{5}\\b', re).map((m) => t.slice(m.start, m.end)), ['12345']);
    assert.deepEqual(findMatches('aaa', 'a*?', re), [], 'empty matches are not hits');
    assert.match(regexProblem('(a+)+$') ?? '', /repeats inside itself/);
    assert.match(regexProblem('(a)\\1') ?? '', /Back-references/);
    assert.match(regexProblem('(') ?? '', /not valid/);
    assert.equal(regexProblem('\\d+(?:,\\d{3})*'), null);
    assert.deepEqual(findMatches('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!', '(a+)+$', re), [], 'a refused pattern finds nothing and does not run');
  });
});

describe('searching documents', () => {
  it('groups hits by document and page, in the order of the documents', async () => {
    const a = await source('alpha.pdf', await textPdf([['Invoice 1001 for Contoso'], ['nothing here'], ['The contoso account; CONTOSO again']]));
    const b = await source('beta.pdf', await textPdf([['Memo about Fabrikam'], ['Contoso is mentioned once']]));
    const c = await source('gamma.pdf', await textPdf([['no match at all']]));
    try {
      const run = await searchSources([a.s, b.s, c.s], 'contoso', opts);
      assert.equal(run.totalHits, 4);
      assert.deepEqual(run.documents.map((d) => [d.name, d.hits.map((h) => `${h.page}.${h.occurrence}`)]), [['alpha.pdf', ['1.0', '3.0', '3.1']], ['beta.pdf', ['2.0']], ['gamma.pdf', []]]);
      assert.equal(run.documents[0]!.hits[0]!.match, 'Contoso');
      assert.match(run.documents[0]!.hits[0]!.before, /Invoice 1001 for/);
      const whole = await searchSources([a.s], 'conto', { matchCase: false, wholeWord: true });
      assert.equal(whole.totalHits, 0);
    } finally {
      await Promise.all([a.close(), b.close(), c.close()]);
    }
  });

  it('a scanned page made searchable by OCR is searched; an image-only page is reported as having no text', async () => {
    // a page image with real words, rendered by pdftoppm from a PDF, then OCR'd by tesseract into a searchable PDF
    const src = path.join(dir, 'words.pdf');
    fs.writeFileSync(src, await textPdf([['Settlement agreement between Northwind and Wingtip'], ['Payment due on delivery']].map((l) => l.map((x) => x))));
    const png = path.join(dir, 'page1');
    assert.equal(spawnSync('pdftoppm', ['-r', '200', '-f', '1', '-l', '1', '-png', '-singlefile', src, png]).status, 0);
    const base = path.join(dir, 'ocr');
    const t = spawnSync('tesseract', [`${png}.png`, base, 'pdf'], { encoding: 'utf8' });
    assert.equal(t.status, 0, t.stderr);
    const ocr = new Uint8Array(fs.readFileSync(`${base}.pdf`));
    // an independent reader sees the OCR text too
    assert.match(spawnSync('pdftotext', [`${base}.pdf`, '-'], { encoding: 'utf8' }).stdout, /Northwind/i);
    // the same image placed into a PDF with no text layer
    const imgOnly = path.join(dir, 'img.pdf');
    assert.equal(convertImage(`${png}.png`, imgOnly), 0);
    const o = await source('scan-ocr.pdf', ocr);
    const n = await source('scan-plain.pdf', new Uint8Array(fs.readFileSync(imgOnly)));
    try {
      const run = await searchSources([o.s, n.s], 'northwind', opts);
      assert.equal(run.documents[0]!.hits.length, 1);
      assert.equal(run.documents[0]!.pagesWithoutText, 0);
      assert.equal(run.documents[1]!.hits.length, 0);
      assert.equal(run.documents[1]!.pagesWithoutText, 1, 'the page that has no text is reported, not silently skipped');
    } finally {
      await o.close();
      await n.close();
    }
  });

  it('text of a document that does not allow copying is never shown, the hit is still found', async () => {
    const a = await source('locked.pdf', await textPdf([['The secret formula is 42']]), true);
    try {
      const run = await searchSources([a.s], 'formula', opts);
      assert.equal(run.documents[0]!.hits.length, 1);
      assert.deepEqual([run.documents[0]!.hits[0]!.before, run.documents[0]!.hits[0]!.match, run.documents[0]!.hits[0]!.after], ['', '', '']);
    } finally {
      await a.close();
    }
  });

  it('a document that fails is reported alone; the hit limit and cancellation are honest', async () => {
    const many = await source('many.pdf', await textPdf([[('word '.repeat(30)).trim()]]));
    const broken: SearchSource = { id: 'x', name: 'broken.pdf', pageCount: 2, getPageText: async () => { throw new Error('The page could not be read.'); } };
    const ok = await source('ok.pdf', await textPdf([['word']]));
    try {
      const run = await searchSources([many.s, broken, ok.s], 'word', { ...opts, maxHitsPerDocument: 10 });
      assert.equal(run.documents[0]!.hits.length, 10);
      assert.equal(run.documents[0]!.truncated, true);
      assert.equal(run.documents[1]!.error, 'The page could not be read.');
      assert.equal(run.documents[2]!.hits.length, 1);
      const ac = new AbortController();
      const cancelled = await searchSources([many.s, ok.s], 'word', { ...opts, signal: ac.signal, onDocument: () => ac.abort() });
      assert.equal(cancelled.cancelled, true);
      assert.equal(cancelled.documents[1]!.cancelled, true);
      assert.equal(cancelled.documents[1]!.hits.length, 0);
    } finally {
      await many.close();
      await ok.close();
    }
  });

  it('measured: 12 documents of 60 pages are searched', async () => {
    const lines = Array.from({ length: 40 }, (_, i) => `Row ${i} lorem ipsum dolor sit amet consectetur`);
    const bytes = await textPdf(Array.from({ length: 60 }, (_, p) => (p % 17 === 0 ? [...lines, 'Needle in the haystack'] : lines)));
    const set = await Promise.all(Array.from({ length: 12 }, (_, i) => source(`d${i}.pdf`, bytes)));
    try {
      const t0 = performance.now();
      const run = await searchSources(set.map((x) => x.s), 'needle', opts);
      const ms = performance.now() - t0;
      assert.equal(run.totalHits, 12 * 4);
      console.log(`search: 12 documents × 60 pages in ${(ms / 1000).toFixed(1)} s (${(ms / 720).toFixed(1)} ms per page)`);
      assert.ok(ms < 120_000);
    } finally {
      await Promise.all(set.map((x) => x.close()));
    }
  });
});
