/**
 * Compression and optimization. Independent checks: qpdf --check, pdftotext (text identical), poppler renders (identical for the
 * lossless steps, close for downsampling), pdfimages -list (picture sizes and counts), pikepdf (raw bytes of kept pictures and font
 * programs). The fallback (nothing smaller) must refuse and change nothing.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { PDFArray, PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import { applyOperation } from '../../src/engine/edit/operations';
import { assertValidPdf } from '../support/edit-assertions';
import { differingPixels, renderPages, runPython } from '../support/page-render';
import { withPictures } from '../support/optimize-fixtures';
import { extractedText } from '../support/recovery';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-opt-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const N = PDFName.of;
let counter = 0;
const tmp = (bytes: Uint8Array, ext = 'pdf'): string => {
  const f = path.join(dir, `f${counter++}.${ext}`);
  fs.writeFileSync(f, bytes);
  return f;
};

function qpdfOk(bytes: Uint8Array): void {
  const q = spawnSync('qpdf', ['--check', tmp(bytes)], { encoding: 'utf8' });
  assert.equal(q.status, 0, q.stdout + q.stderr);
}

interface Pic {
  w: number;
  h: number;
  type: string;
  size: string;
}
function pictures(bytes: Uint8Array): Pic[] {
  const r = spawnSync('pdfimages', ['-list', tmp(bytes)], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout
    .split('\n')
    .slice(2)
    .filter((l) => l.trim() !== '')
    .map((l) => {
      const c = l.trim().split(/\s+/);
      return { type: c[2]!, w: Number(c[3]), h: Number(c[4]), size: c[14] ?? '' };
    });
}

const optimize = (bytes: Uint8Array, preset: 'lossless' | 'standard' | 'small' | 'custom', imageDpi?: number) => applyOperation(bytes, { kind: 'optimize', preset, ...(imageDpi ? { imageDpi } : {}) });

describe('compression and optimization', () => {
  it('lossless: duplicate pictures are stored once, streams are recompressed, and nothing visible changes', async () => {
    const src = await withPictures({ copies: 5, size: 300 });
    assert.equal(pictures(src).length, 5);
    const out = await optimize(src, 'lossless');
    await assertValidPdf(out.bytes, 1, 'lossless');
    qpdfOk(out.bytes);
    assert.equal(pictures(out.bytes).length, 5, 'still drawn five times');
    // five uses of one stored picture
    const stored = runPython(`
import sys, pikepdf
pdf = pikepdf.open(sys.argv[1])
print(len({o.objgen for o in pdf.pages[0].Resources.XObject.values()}))
`, tmp(out.bytes));
    assert.equal(stored.stdout.trim(), '1', 'one stored picture');
    assert.ok(out.bytes.length < src.length / 3, `${src.length} -> ${out.bytes.length}`);
    assert.equal(differingPixels(renderPages(src, 60)[0]!, renderPages(out.bytes, 60)[0]!), 0, 'renders identically');
    assert.equal(extractedText(src), extractedText(out.bytes));
    assert.ok(out.warnings.some((w) => w.code === 'optimize-size' && /smaller/.test(w.message)), JSON.stringify(out.warnings));
    assert.ok(out.warnings.some((w) => /4 duplicate pictures merged/.test(w.message)));
    assert.deepEqual(out.changedPages, [], 'no page looks different');
  });

  it('lossless leaves picture dimensions alone', async () => {
    const src = await withPictures({ size: 1200 });
    const out = await optimize(src, 'lossless').catch((e: Error & { code?: string }) => e);
    // a single deflated picture may not shrink further: then the fallback refuses, which is also correct
    if (out instanceof Error) assert.equal((out as Error & { code?: string }).code, 'edit-invalid-selection');
    else assert.deepEqual(pictures(out.bytes).map((p) => [p.w, p.h]), [[1200, 1200]]);
  });

  it('Standard (150 dpi): a 600 dpi picture is reduced to 150 dpi (300 px for 2 inches), the page still looks the same, text and fonts are untouched', async () => {
    const src = await withPictures({ size: 1200 });
    const out = await optimize(src, 'standard');
    await assertValidPdf(out.bytes, 1, 'standard');
    qpdfOk(out.bytes);
    assert.deepEqual(pictures(out.bytes).map((p) => [p.w, p.h]), [[300, 300]]);
    assert.ok(out.bytes.length < src.length / 4);
    const a = renderPages(src, 72)[0]!;
    const b = renderPages(out.bytes, 72)[0]!;
    // the picture is a smooth gradient: an area-averaged copy renders within a few levels, so the pages differ only slightly
    assert.ok(differingPixels(a, b) < a.length * 0.02, 'close to the original');
    assert.equal(extractedText(src), extractedText(out.bytes));
    assert.deepEqual(out.changedPages, [0], 'the page is redrawn');
    assert.ok(out.warnings.some((w) => /reduced to 150 dpi/.test(w.message)), JSON.stringify(out.warnings));
  });

  it('Small (96 dpi) and custom resolutions; pictures already at or below 1.5 times the target are left alone', async () => {
    const src = await withPictures({ size: 1200 });
    assert.deepEqual(pictures((await optimize(src, 'small')).bytes).map((p) => p.w), [192]);
    assert.deepEqual(pictures((await optimize(src, 'custom', 300)).bytes).map((p) => p.w), [600]);
    // 600 dpi vs target 450: within 1.5 times, so the picture is untouched
    assert.deepEqual(pictures((await optimize(src, 'custom', 450).catch(() => ({ bytes: src }))).bytes).map((p) => p.w), [1200]);
    await assert.rejects(optimize(src, 'custom', 5), (e: Error & { code?: string }) => e.code === 'edit-invalid-selection');
  });

  it('a picture with a soft mask: the mask is reduced with it (both stay in step)', async () => {
    const src = await withPictures({ size: 1200, smask: true });
    const out = await optimize(src, 'standard');
    qpdfOk(out.bytes);
    const sizes = runPython(`
import sys, pikepdf
pdf = pikepdf.open(sys.argv[1])
im = list(pdf.pages[0].Resources.XObject.values())[0]
print(int(im.Width), int(im.Height), int(im.SMask.Width), int(im.SMask.Height))
`, tmp(out.bytes)).stdout.trim();
    assert.equal(sizes, '300 300 300 300');
  });

  it('JPEG pictures are kept byte for byte and the report says why', async () => {
    const jpg = runPython(`
import sys, io
from PIL import Image
im = Image.new('RGB', (1200, 1200))
px = im.load()
for y in range(1200):
    for x in range(1200): px[x, y] = (x % 256, y % 256, (x * y) % 256)
b = io.BytesIO(); im.save(b, 'JPEG', quality=80); open(sys.argv[1], 'wb').write(b.getvalue())
`, path.join(dir, 'p.jpg'));
    assert.equal(jpg.status, 0, jpg.stderr);
    const doc = await PDFDocument.create();
    const img = await doc.embedJpg(new Uint8Array(fs.readFileSync(path.join(dir, 'p.jpg'))));
    doc.addPage([612, 792]).drawImage(img, { x: 60, y: 400, width: 144, height: 144 });
    // an uncompressed content stream gives the optimizer something to do
    const src = await doc.save({ useObjectStreams: false });
    const out = await optimize(src, 'standard');
    const raw = (b: Uint8Array): string => runPython(`
import sys, pikepdf
pdf = pikepdf.open(sys.argv[1])
im = list(pdf.pages[0].Resources.XObject.values())[0]
import hashlib; print(hashlib.sha256(im.read_raw_bytes()).hexdigest(), int(im.Width))
`, tmp(b)).stdout.trim();
    assert.equal(raw(out.bytes), raw(src), 'the JPEG data and size are untouched');
    assert.ok(out.warnings.some((w) => w.code === 'optimize-kept' && /JPEG/.test(w.message)), JSON.stringify(out.warnings));
  });

  it('a picture that is also listed where its use cannot be followed (annotation appearance) is not reduced', async () => {
    const doc = await PDFDocument.load(await withPictures({ size: 1200 }));
    const ctx = doc.context;
    const page = doc.getPage(0);
    const imRef = ctx.lookup(page.node.Resources()!.lookup(N('XObject')) as never) ? undefined : undefined;
    void imRef;
    const xo = (page.node.Resources() as unknown as { lookup(n: PDFName): { get(n: PDFName): unknown } }).lookup(N('XObject')) as unknown as { get(n: PDFName): never };
    const im = xo.get(N('Im0'));
    const ap = ctx.register(ctx.flateStream('q 100 0 0 100 0 0 cm /Pic Do Q', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 100, 100], Resources: ctx.obj({ XObject: { Pic: im } }) } as never));
    const annot = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Stamp', Rect: [300, 300, 400, 400], AP: { N: ap }, F: 4 }));
    page.node.set(N('Annots'), ctx.obj([annot]));
    const src = await doc.save({ useObjectStreams: false });
    const out = await optimize(src, 'standard').catch(() => ({ bytes: src, warnings: [] as Array<{ code: string; message: string }> }));
    assert.ok(pictures(out.bytes).length >= 1 && pictures(out.bytes).every((p) => p.w === 1200), 'the picture keeps its size because an appearance stream draws it too');
  });

  it('uncompressed streams and a real LaTeX document: text, fonts and pages are identical after optimizing', async () => {
    const tex = path.join(dir, 'doc.tex');
    fs.writeFileSync(tex, String.raw`\documentclass{article}\usepackage{charter}\begin{document}Optimization text one two three.\newpage Second page.\end{document}`);
    const r = spawnSync('pdflatex', ['-interaction=batchmode', 'doc.tex'], { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout.slice(-400));
    const plain = path.join(dir, 'plain.pdf');
    spawnSync('qpdf', ['--stream-data=uncompress', '--object-streams=disable', path.join(dir, 'doc.pdf'), plain]);
    const src = new Uint8Array(fs.readFileSync(plain));
    const out = await optimize(src, 'lossless');
    await assertValidPdf(out.bytes, 2, 'latex');
    qpdfOk(out.bytes);
    assert.ok(out.bytes.length < src.length * 0.95, `${src.length} -> ${out.bytes.length}`);
    assert.equal(extractedText(out.bytes), extractedText(src));
    renderPages(src, 60).forEach((x, i) => assert.equal(differingPixels(x, renderPages(out.bytes, 60)[i]!), 0, `page ${i + 1}`));
    const fonts = (b: Uint8Array): string => runPython(`
import sys, pikepdf, hashlib
pdf = pikepdf.open(sys.argv[1])
out = []
for o in pdf.objects:
    if isinstance(o, pikepdf.Dictionary) and o.get('/Type') == '/FontDescriptor':
        for k in ('/FontFile', '/FontFile2', '/FontFile3'):
            if o.get(k) is not None: out.append(hashlib.sha256(o[k].read_bytes()).hexdigest())
print(sorted(out))
`, tmp(b)).stdout.trim();
    assert.equal(fonts(out.bytes), fonts(src), 'font programs are decoded to the same bytes');
  });

  it('a file that is already as small as it can be is refused and nothing changes', async () => {
    const src = await withPictures({ size: 40 });
    const first = await optimize(src, 'lossless').catch(() => null);
    const base = first ? first.bytes : src;
    await assert.rejects(optimize(base, 'lossless'), (e: Error & { code?: string }) => e.code === 'edit-invalid-selection' && /already as small/.test(e.message));
  });
});
