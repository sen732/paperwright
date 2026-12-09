/** Finding text for redaction marks, and removing hidden data from a file. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PDFDocument, PDFName, PDFString } from 'pdf-lib';
import { applyOperation } from '../../src/engine/edit/operations';
import { inspectHidden } from '../../src/engine/edit/sanitize';
import { findTextBoxes } from '../../src/engine/edit/text-find';
import { assertValidPdf } from '../support/edit-assertions';
import { buildPdf, helvetica } from '../support/text-edit-fixtures';

function words(bytes: Uint8Array): Array<{ text: string; x0: number; y0: number; x1: number; y1: number }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-fw-'));
  try {
    fs.writeFileSync(path.join(dir, 'in.pdf'), bytes);
    const r = spawnSync('pdftotext', ['-bbox', '-f', '1', '-l', '1', path.join(dir, 'in.pdf'), path.join(dir, 'out.html')], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const html = fs.readFileSync(path.join(dir, 'out.html'), 'utf8');
    return [...html.matchAll(/<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">([^<]*)<\/word>/g)].map((m) => ({ text: m[5] as string, x0: +(m[1] as string), y0: +(m[2] as string), x1: +(m[3] as string), y1: +(m[4] as string) }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('finding text for redaction', () => {
  it('returns boxes that match where poppler puts the words, across text operations', async () => {
    const bytes = await buildPdf([{ content: 'BT /F1 12 Tf 72 700 Td [(Call 555-) 20 (0199 now)] TJ 0 -20 Td (Also 555-0199 again) Tj ET', fonts: [helvetica()] }]);
    const doc = await PDFDocument.load(bytes);
    const boxes = findTextBoxes(doc, 0, 0, { find: '555-0199', matchCase: true, wholeWord: false });
    assert.equal(boxes.length, 2);
    const w = words(bytes);
    const first = w.find((x) => x.text === '555-0199');
    assert.ok(first, JSON.stringify(w));
    const b = boxes.sort((p, q) => p.y - q.y)[0]!;
    assert.ok(Math.abs(b.x - first.x0) < 1.5 && Math.abs(b.x + b.width - first.x1) < 1.5, `${b.x} ${b.width} vs ${first.x0}-${first.x1}`);
    assert.ok(b.y <= first.y1 && b.y + b.height >= first.y0);
  });

  it('honours case and whole-word options and rejects an empty request', async () => {
    const bytes = await buildPdf([{ content: 'BT /F1 12 Tf 72 700 Td (Cat catalog CAT) Tj ET', fonts: [helvetica()] }]);
    const doc = await PDFDocument.load(bytes);
    const n = (o: { matchCase: boolean; wholeWord: boolean }) => findTextBoxes(doc, 0, 0, { find: 'cat', ...o }).length;
    assert.equal(n({ matchCase: false, wholeWord: false }), 3);
    assert.equal(n({ matchCase: true, wholeWord: false }), 1);
    assert.equal(n({ matchCase: false, wholeWord: true }), 2);
    assert.throws(() => findTextBoxes(doc, 0, 0, { find: '', matchCase: false, wholeWord: false }));
  });

  it('boxes found redact exactly that text', async () => {
    const bytes = await buildPdf([{ content: 'BT /F1 12 Tf 72 700 Td (Account SECRET42 closed) Tj ET', fonts: [helvetica()] }]);
    const doc = await PDFDocument.load(bytes);
    const rects = findTextBoxes(doc, 0, 0, { find: 'SECRET42', matchCase: true, wholeWord: false });
    assert.equal(rects.length, 1);
    const out = await applyOperation(bytes, { kind: 'redact', areas: [{ page: 0, rects }] });
    const text = words(out.bytes).map((x) => x.text).join(' ');
    assert.ok(!text.includes('SECRET'), text);
    assert.ok(text.includes('Account') && text.includes('closed'), text);
  });
});

async function withHiddenData(): Promise<Uint8Array> {
  const bytes = await buildPdf([{ content: 'BT /F1 12 Tf 72 700 Td (Body) Tj ET', fonts: [helvetica()] }]);
  const doc = await PDFDocument.load(bytes);
  doc.setTitle('Secret plan');
  doc.setAuthor('Jane Doe');
  doc.setKeywords(['internal']);
  const ctx = doc.context;
  const script = ctx.register(ctx.obj({ S: 'JavaScript', JS: PDFString.of('app.alert(1)') }));
  doc.catalog.set(PDFName.of('OpenAction'), script);
  const page = doc.getPages()[0]!;
  page.node.set(PDFName.of('Thumb'), ctx.register(ctx.flateStream(new Uint8Array([1, 2, 3]), { Width: 1, Height: 1, ColorSpace: 'DeviceGray', BitsPerComponent: 8 })));
  const out = await doc.save();
  const withNote = await applyOperation(out, { kind: 'annotate', page: 0, specs: [{ kind: 'note', color: { r: 1, g: 0.9, b: 0 }, opacity: 1, contents: 'private remark', author: 'Reviewer', rects: [{ x: 400, y: 100, width: 20, height: 20 }] }] });
  return withNote.bytes;
}

describe('removing hidden data', () => {
  const all = { metadata: true, attachments: true, javascript: true, thumbnails: true, comments: true, bookmarks: true };

  it('lists what is there, then removes exactly the chosen kinds', async () => {
    const bytes = await withHiddenData();
    const kinds = inspectHidden(await PDFDocument.load(bytes)).map((i) => i.kind);
    for (const k of ['metadata', 'javascript', 'thumbnails', 'comments']) assert.ok(kinds.includes(k as never), `${k} listed: ${kinds}`);
    const out = await applyOperation(bytes, { kind: 'sanitize', ...all, metadata: false, comments: false });
    await assertValidPdf(out.bytes, 1, 'sanitized');
    const after = inspectHidden(await PDFDocument.load(out.bytes)).map((i) => i.kind);
    assert.ok(after.includes('metadata') && after.includes('comments'));
    assert.ok(!after.includes('javascript') && !after.includes('thumbnails'));
  });

  it('removes document information and leaves no trace of it in the file', async () => {
    const bytes = await withHiddenData();
    const out = await applyOperation(bytes, { kind: 'sanitize', ...all });
    const reloaded = await PDFDocument.load(out.bytes, { updateMetadata: false });
    assert.equal(reloaded.getTitle(), undefined);
    assert.equal(reloaded.getAuthor(), undefined);
    const raw = Buffer.from(out.bytes).toString('latin1');
    for (const s of ['Secret plan', 'Jane Doe', 'private remark', 'app.alert']) assert.ok(!raw.includes(s), `${s} is gone`);
    assert.deepEqual(inspectHidden(reloaded).filter((i) => i.kind !== 'metadata'), []);
  });

  it('refuses when nothing is chosen or nothing of that kind exists', async () => {
    const bytes = await buildPdf([{ content: 'BT /F1 12 Tf 72 700 Td (Plain) Tj ET', fonts: [helvetica()] }]);
    await assert.rejects(applyOperation(bytes, { kind: 'sanitize', ...Object.fromEntries(Object.keys(all).map((k) => [k, false])) } as never));
    await assert.rejects(applyOperation(bytes, { kind: 'sanitize', metadata: false, attachments: true, javascript: false, thumbnails: false, comments: false, bookmarks: false }));
  });
});
