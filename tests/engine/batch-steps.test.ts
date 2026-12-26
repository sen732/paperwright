/** Workflows of several steps over many files: redaction, watermarks and replaced text, checked with poppler and by searching the bytes. */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PDFDocument, StandardFonts, decodePDFRawStream, PDFRawStream } from 'pdf-lib';
import { newStep, stepProblem, stepsBatch, type BatchFile, type BatchStep, type StepKind } from '../../src/engine/edit/batch';
import { applyOperation } from '../../src/engine/edit/operations';
import { assertValidPdf } from '../support/edit-assertions';

async function make(name: string, lines: string[][]): Promise<BatchFile> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const page of lines) {
    const p = doc.addPage([612, 792]);
    page.forEach((t, i) => p.drawText(t, { x: 72, y: 700 - i * 30, size: 14, font }));
  }
  return { name, bytes: new Uint8Array(await doc.save({ useObjectStreams: false })) };
}
const step = (kind: StepKind, more: Partial<BatchStep> = {}): BatchStep => ({ ...newStep(kind), ...more });
function textOf(bytes: Uint8Array): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-steps-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.pdf'), bytes);
    return execFileSync('pdftotext', ['-layout', path.join(dir, 'a.pdf'), '-'], { encoding: 'utf8' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
/** Every stream of the file, unpacked. */
async function contents(bytes: Uint8Array): Promise<string> {
  const doc = await PDFDocument.load(bytes);
  return doc.context.enumerateIndirectObjects().map(([, o]) => (o instanceof PDFRawStream ? Buffer.from(decodePDFRawStream(o).decode()).toString('latin1') : String(o))).join('\n');
}
const marked = async (file: BatchFile, text: string): Promise<BatchFile> => ({ name: file.name, bytes: (await stepsBatch([file], [step('add-watermark', { text })]))[0]!.bytes as Uint8Array });

describe('batch workflows of steps', () => {
  it('redacts phrases in every file that has them, says which were not found, and changes no original', async () => {
    const a = await make('a.pdf', [['Client Maria Santos called.', 'Total 500'], ['Signed: maria santos']]);
    const b = await make('b.pdf', [['Nothing private here.']]);
    const bad: BatchFile = { name: 'bad.pdf', bytes: new TextEncoder().encode('not a pdf') };
    const before = Buffer.from(a.bytes);
    const r = await stepsBatch([a, bad, b], [step('redact-text', { text: 'Maria Santos\n\n 99-1234 ' })]);
    assert.deepEqual(r.map((x) => x.outcome), ['done', 'failed', 'skipped']);
    assert.equal(r[0]!.outputName, 'a_redacted.pdf');
    assert.match(r[0]!.messages.join(' '), /Redacted 2 places.*Not found: “99-1234”/);
    assert.match(r[2]!.reason as string, /Not found/);
    const out = r[0]!.bytes as Uint8Array;
    await assertValidPdf(out, 2);
    assert.doesNotMatch(textOf(out), /maria|santos/i);
    assert.match(textOf(out), /Client\s+called\.[^]*Total 500[^]*Signed:/);
    // not in any stream either, as letters or as hexadecimal
    const raw = await contents(out);
    for (const w of ['Maria Santos', 'maria santos']) assert.ok(!raw.includes(w) && !raw.toLowerCase().includes(Buffer.from(w).toString('hex')));
    assert.equal(Buffer.compare(before, Buffer.from(a.bytes)), 0);
  });

  it('honours match case and whole words', async () => {
    const f = await make('c.pdf', [['Art artist ART']]);
    const [r] = await stepsBatch([f], [step('redact-text', { text: 'Art', matchCase: true, wholeWord: true })]);
    assert.match(r!.messages.join(' '), /Redacted 1 place\./);
    assert.match(textOf(r!.bytes as Uint8Array), /artist ART/);
  });

  it('refuses a result in which the words can still be found', async () => {
    const f = await make('d.pdf', [['secret']]);
    let calls = 0;
    const [r] = await stepsBatch([f], [step('redact-text', { text: 'secret' })], { findText: () => Promise.resolve([{ page: 0, rects: [{ x: 400, y: 700, width: 10, height: 10 }] }].slice(0, ++calls)) });
    assert.equal(r!.outcome, 'failed');
    assert.match(r!.reason as string, /could still be found/);
    assert.equal(r!.bytes, undefined);
  });

  it('removes watermarks by their words or only the certain ones, and leaves files without one alone', async () => {
    const pages = [['Page one text'], ['Page two text'], ['Page three text']];
    const a = await marked(await make('a.pdf', pages), 'DRAFT COPY');
    const plain = await make('p.pdf', pages);
    assert.notEqual(textOf(a.bytes), textOf(plain.bytes));
    const r = await stepsBatch([a, plain], [step('remove-watermarks', { text: 'draft' })]);
    assert.deepEqual(r.map((x) => x.outcome), ['done', 'skipped'], JSON.stringify(r.map((x) => x.reason)));
    assert.equal(textOf(r[0]!.bytes as Uint8Array), textOf(plain.bytes));
    const certain = await stepsBatch([a], [step('remove-watermarks')]);
    // nothing in this file says for certain that the words are a watermark, so without its words it is only pointed out
    if (certain[0]!.outcome === 'done') assert.equal(textOf(certain[0]!.bytes as Uint8Array), textOf(plain.bytes));
    else assert.match(certain[0]!.reason as string, /may be a watermark/);
    const other = await stepsBatch([a], [step('remove-watermarks', { text: 'confidential' })]);
    assert.equal(other[0]!.outcome, 'skipped');
    assert.match(other[0]!.reason as string, /No watermark was found/);
  });

  it('carries out several steps in order, each on the result of the one before', async () => {
    const f = await make('e.pdf', [['Price 100 dollars'], ['Price 200 dollars']]);
    const [r] = await stepsBatch([f], [step('replace-text', { text: 'dollars', replacement: 'pesos' }), step('redact-text', { text: 'pesos' }), step('page-numbers'), step('rotate-right'), step('sanitize')]);
    assert.equal(r!.outcome, 'done', r!.reason);
    assert.equal(r!.outputName, 'e_processed.pdf');
    const t = textOf(r!.bytes as Uint8Array);
    assert.doesNotMatch(t, /dollars|pesos/);
    assert.match(t, /Price 100[^]*Page 1 of 2[^]*Price 200[^]*Page 2 of 2/);
    const doc = await PDFDocument.load(r!.bytes as Uint8Array);
    assert.deepEqual(doc.getPages().map((p) => p.getRotation().angle), [90, 90]);
  });

  it('refuses a workflow that is not filled in, before touching a file', async () => {
    const f = await make('g.pdf', [['x']]);
    for (const s of [step('redact-text', { text: ' \n ' }), step('replace-text'), step('add-watermark', { text: '  ' })]) {
      assert.ok(stepProblem(s));
      await assert.rejects(stepsBatch([f], [s]));
    }
    await assert.rejects(stepsBatch([f], []));
    assert.equal(stepProblem(step('remove-watermarks')), null);
  });

  it('stops before the next file when cancelled', async () => {
    const ac = new AbortController();
    const files = [await make('1.pdf', [['one']]), await make('2.pdf', [['two']])];
    const r = await stepsBatch(files, [step('page-numbers')], { signal: ac.signal, apply: async (b, op) => (ac.abort(), applyOperation(b, op)) });
    assert.deepEqual(r.map((x) => x.outcome), ['done', 'cancelled']);
  });
});
