/**
 * Flattening transparency. Independent checks: poppler draws the document before and after (the pixels must agree), pikepdf walks
 * the resources for anything transparent that is left, qpdf --check, pdftotext for what stays findable, and the untouched pages'
 * content must be byte-for-byte what it was.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { inspectTransparency } from '../../src/engine/edit';
import { applyOperation } from '../../src/engine/edit/operations';
import { PIKEPDF_TRANSPARENCY, compare, flattenWithPoppler, renderPage, transparencyDoc, unbalancedDoc } from '../support/transparency-fixtures';
import { runPython } from '../support/page-render';
import { extractedText } from '../support/recovery';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-flatten-t-'));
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
const left = (bytes: Uint8Array): string => runPython(PIKEPDF_TRANSPARENCY, tmp(bytes)).stdout.trim();
const render = (bytes: Uint8Array, page: number, dpi: number): { width: number; height: number; rgb: Uint8Array } => renderPage(bytes, page, dpi);
const contentOf = (bytes: Uint8Array, page: number): string =>
  runPython("import pikepdf,sys\npdf=pikepdf.open(sys.argv[1])\nprint(pdf.pages[int(sys.argv[2])].Contents.read_bytes().decode('latin1') if not isinstance(pdf.pages[int(sys.argv[2])].Contents, pikepdf.Array) else b''.join(c.read_bytes() for c in pdf.pages[int(sys.argv[2])].Contents).decode('latin1'))", tmp(bytes), String(page)).stdout;

describe('finding transparency', () => {
  it('finds each kind on page 1 and none on page 2, and reports annotations separately', async () => {
    const doc = await PDFDocument.load(await transparencyDoc(), { updateMetadata: false });
    const report = inspectTransparency(doc, { pages: null, dpi: 300 });
    const p1 = report.pages[0]!;
    const kinds = p1.paints.map((p) => p.kind).sort();
    assert.deepEqual(kinds, ['form', 'image', 'path', 'path', 'path', 'path', 'text'].sort(), JSON.stringify(p1.paints.map((p) => [p.kind, p.reasons])));
    const reasons = new Set(p1.paints.flatMap((p) => p.reasons));
    for (const want of ['opacity below 100 %', 'blend mode', 'soft mask', 'picture with a soft mask', 'drawing group that uses transparency']) assert.ok(reasons.has(want), `${want} among ${[...reasons].join('; ')}`);
    assert.equal(report.pages[1]!.paints.length, 0);
    assert.equal(report.pages[2]!.paints.length, 1);
    assert.deepEqual(report.annotations, []);
    assert.ok(p1.regions.length >= 1 && p1.regions.length <= 8);
  });
});

describe('flattening', () => {
  it('flattens page 1: the picture matches the original at the same resolution, nothing transparent is left, text stays findable', async () => {
    const src = await transparencyDoc();
    const out = await flattenWithPoppler(src, [0], 300);
    qpdfOk(out.bytes);
    assert.match(out.messages.join('\n'), /Page 1: 7 transparent objects/);
    assert.match(out.messages.join('\n'), /transparency remains on page 3|NOT COMPLETE/, 'page 3 was not selected, so the result must not claim completeness');
    // pikepdf: page 1 resources hold nothing transparent any more, and its page group is gone
    const found = left(out.bytes);
    assert.doesNotMatch(found, /page1/, found);
    assert.match(found, /page3/, 'page 3 is untouched and still transparent');
    // rendered at the flattening resolution the page matches the original
    const a = render(src, 1, 300);
    const b = render(out.bytes, 1, 300);
    const same = compare(a, b, 100);
    assert.ok(same.share === 0 && same.mean < 0.6, `at 300 dpi ${(same.share * 100).toFixed(3)} % of pixels differ (max ${same.max}, mean ${same.mean})`);
    // and at other resolutions (resampled picture) it still agrees closely
    const c = compare(render(src, 1, 100), render(out.bytes, 1, 100), 100);
    assert.ok(c.share < 0.005, `at 100 dpi ${(c.share * 100).toFixed(3)} % differ`);
    // text: opaque text stays, the translucent mark stays findable
    const text = extractedText(out.bytes, 1);
    assert.match(text, /Opaque body text one/);
    assert.match(text, /Opaque body text two/);
    assert.match(text, /C\s?O\s?N\s?F\s?I\s?D\s?E\s?N\s?T\s?I\s?A\s?L/);
  });

  it('leaves pages that were not selected exactly as they were', async () => {
    const src = await transparencyDoc();
    const out = await flattenWithPoppler(src, [0], 300);
    for (const p of [1, 2]) assert.equal(contentOf(out.bytes, p), contentOf(src, p), `page ${p + 1} content`);
    assert.equal(compare(render(src, 2, 100), render(out.bytes, 2, 100), 0).share, 0);
    assert.equal(compare(render(src, 3, 100), render(out.bytes, 3, 100), 0).share, 0);
  });

  it('flattening all pages leaves nothing transparent and says it is complete (and still not a conformance claim)', async () => {
    const src = await transparencyDoc();
    const out = await flattenWithPoppler(src, null, 200);
    qpdfOk(out.bytes);
    assert.equal(left(out.bytes), '[]');
    const message = out.messages.join('\n');
    assert.match(message, /No transparent painting remains/);
    assert.match(message, /not a PDF\/A or PDF\/X conformance claim/);
    for (const p of [1, 2, 3]) {
      const c = compare(render(src, p, 200), render(out.bytes, p, 200), 100);
      assert.ok(c.share === 0 && c.mean < 0.6, `page ${p}: ${(c.share * 100).toFixed(3)} % differ (max ${c.max})`);
    }
    // page 2 had nothing to flatten: it is unchanged
    assert.equal(contentOf(out.bytes, 1), contentOf(src, 1));
  });

  it('is deterministic and the original bytes are not touched', async () => {
    const src = await transparencyDoc();
    const copy = new Uint8Array(src);
    const a = await flattenWithPoppler(src, [0], 150);
    const b = await flattenWithPoppler(src, [0], 150);
    assert.deepEqual(a.regions, b.regions);
    assert.deepEqual(src, copy);
  });

  it('keeps regions to a usable size: a large page at a high resolution is lowered and says so', async () => {
    const src = await transparencyDoc();
    const out = await flattenWithPoppler(src, [0], 1200);
    assert.match(out.messages.join('\n'), /kept to \d+ dpi to stay a usable size|megapixels/);
    for (const r of out.rasters) assert.ok(r.width * r.height <= 24_500_000);
  });

  it('the comparison itself would catch a wrong picture (a flattener whose regions were blank)', async () => {
    const src = await transparencyDoc();
    const good = await flattenWithPoppler(src, [0], 150);
    const blank = good.rasters.map((r) => ({ ...r, rgb: new Uint8Array(r.rgb.length).fill(255) }));
    const bad = await applyOperation(src, { kind: 'flatten-transparency', pages: [0], dpi: 150, rasters: blank });
    const c = compare(render(src, 1, 150), render(bad.bytes, 1, 150), 100);
    assert.ok(c.share > 0.05, `blank pictures differ on ${(c.share * 100).toFixed(2)} % of pixels`);
  });

  it('refuses a page it cannot read safely, changes nothing, and does not guess', async () => {
    const src = await unbalancedDoc();
    await assert.rejects(() => applyOperation(src, { kind: 'flatten-transparency', pages: null, dpi: 150, rasters: [] }), /restore a state that was never saved/);
  });

  it('refuses when a region picture is missing or has the wrong size', async () => {
    const src = await transparencyDoc();
    await assert.rejects(() => applyOperation(src, { kind: 'flatten-transparency', pages: [0], dpi: 150, rasters: [] }), /was not supplied/);
    const good = await flattenWithPoppler(src, [0], 150);
    const bad = good.rasters.map((r) => ({ ...r, width: r.width + 10, rgb: new Uint8Array((r.width + 10) * r.height * 3) }));
    await assert.rejects(() => applyOperation(src, { kind: 'flatten-transparency', pages: [0], dpi: 150, rasters: bad }), /pixels, not/);
  });
});

describe('what stays underneath a flattened area', () => {
  const covered = async (): Promise<Uint8Array> => {
    const { StandardFonts, PDFName: Name } = await import('pdf-lib');
    const doc = await PDFDocument.create({ updateMetadata: false });
    const ctx = doc.context;
    const font = doc.embedStandardFont(StandardFonts.Helvetica);
    const page = doc.addPage([300, 200]);
    const content = 'BT /F1 18 Tf 60 100 Td (UNDERNEATH-WORD) Tj ET\nq 0 0.4 0 rg 50 90 200 40 re f Q\nq /A50 gs 1 0 0 rg 40 80 220 60 re f Q\nBT /F1 12 Tf 20 20 Td (elsewhere) Tj ET';
    page.node.set(Name.of('Contents'), ctx.register(ctx.flateStream(new TextEncoder().encode(content))));
    page.node.set(Name.of('Resources'), ctx.obj({ Font: { F1: font.ref }, ExtGState: { A50: { Type: 'ExtGState', ca: 0.5 } } }) as never);
    return doc.save({ useObjectStreams: false });
  };

  it('says that covered text and shapes are still in the file, that flattening is not removal, and the text really is still extractable', async () => {
    const src = await covered();
    const out = await flattenWithPoppler(src, null, 150);
    const text = out.messages.join('\n');
    assert.match(text, /1 piece of text, 1 shape/);
    assert.match(text, /still in the file underneath the new picture/);
    assert.match(text, /does not remove or sanitize/);
    assert.match(text, /not redaction/);
    qpdfOk(out.bytes);
    // the claim is true: the covered word is still found by an independent extractor, once
    const found = extractedText(out.bytes);
    assert.equal(found.split('UNDERNEATH-WORD').length - 1, 1, found);
    assert.match(found, /elsewhere/);
    // and the picture really does hide it from the eye: rendered pixels where the word was match the original render
    const a = render(src, 0, 100);
    const b = render(out.bytes, 0, 100);
    assert.ok(compare(a, b, 100).share < 0.01);
  });

  it('says nothing about hidden content when nothing overlaps', async () => {
    const out = await flattenWithPoppler(await transparencyDoc(), [2], 100);
    assert.doesNotMatch(out.messages.join('\n'), /still in the file underneath/);
  });

  it('lays the picture down with a clean graphics state, so overprint set before it cannot let covered content print through', async () => {
    const { PDFName: Name } = await import('pdf-lib');
    const doc = await PDFDocument.create({ updateMetadata: false });
    const ctx = doc.context;
    const page = doc.addPage([300, 200]);
    const content = '0 0 1 rg 50 80 200 60 re f\n/OVP gs 1 0 0 rg 40 70 100 80 re f\nq /A50 gs 0 1 0 rg 120 60 120 100 re f Q';
    page.node.set(Name.of('Contents'), ctx.register(ctx.flateStream(new TextEncoder().encode(content))));
    page.node.set(Name.of('Resources'), ctx.obj({ ExtGState: { OVP: { Type: 'ExtGState', OP: true, op: true, OPM: 1 }, A50: { Type: 'ExtGState', ca: 0.5 } } }) as never);
    const out = await flattenWithPoppler(await doc.save({ useObjectStreams: false }), null, 100);
    qpdfOk(out.bytes);
    const r = runPython("import pikepdf,sys,json\npdf=pikepdf.open(sys.argv[1])\np=pdf.pages[0]\nops=[(str(o.operator),[str(x) for x in o.operands]) for o in pikepdf.parse_content_stream(p)]\ni=[k for k,(op,a) in enumerate(ops) if op=='Do' and a[0].startswith('/FlatTr')][0]\ngs=[a[0] for op,a in ops[:i] if op=='gs'][-1]\nst=p.Resources.ExtGState[gs]\nprint(json.dumps({'op':bool(st.get('/OP',True)),'lower':bool(st.get('/op',True)),'sm':str(st.get('/SMask')),'order':[op for op,_ in ops[i-3:i+1]]}))", tmp(out.bytes));
    assert.equal(r.status, 0, r.stderr);
    const got = JSON.parse(r.stdout) as { op: boolean; lower: boolean; sm: string; order: string[] };
    assert.equal(got.op, false);
    assert.equal(got.lower, false);
    assert.equal(got.sm, '/None');
    assert.deepEqual(got.order, ['q', 'gs', 'cm', 'Do']);
  });
});
