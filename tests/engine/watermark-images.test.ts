/**
 * Watermarks that are pictures: a flat-coloured image shaped only by its soft mask (the usual output of watermarking tools),
 * a picture blended with Multiply, an inline picture, tiles, a mark that also appears as a real logo on another page, and a
 * mark that is baked into the pixels of a scan (which must NOT be offered and must be explained). Pages carry a JPEG scan, body
 * text and an annotation that must survive untouched: the scan's raw bytes are compared with pikepdf, every result is rendered
 * and compared with a twin built without the mark, and the mark's image and mask data must be gone from the file.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { applyOperation } from '../../src/engine/edit/operations';
import { findWatermarks } from '../../src/engine/edit/watermark';
import { assertValidPdf } from '../support/edit-assertions';
import { differingPixels, renderPages, runPython } from '../support/page-render';
import { containsBytes, extractedText } from '../support/recovery';
import { IMAGE_MASK, buildImageDoc } from '../support/watermark-images';

/** Facts about the file read by independent tools. */
const FACTS = String.raw`
import sys, json, pikepdf
pdf = pikepdf.open(sys.argv[1])
out = {'images': [], 'scans': []}
for o in pdf.objects:
    if isinstance(o, pikepdf.Stream) and o.get('/Subtype') == '/Image':
        info = {'w': int(o['/Width']), 'h': int(o['/Height']), 'smask': o.get('/SMask') is not None, 'dct': o.get('/Filter') == '/DCTDecode'}
        out['images'].append(info)
        if info['dct']: out['scans'].append(o.read_raw_bytes().hex())
print(json.dumps(out))
`;

interface Facts {
  images: Array<{ w: number; h: number; smask: boolean; dct: boolean }>;
  scans: string[];
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-wmimg-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const build = buildImageDoc;
const MASK = IMAGE_MASK;
function facts(bytes: Uint8Array, name: string): Facts {
  const f = path.join(dir, `${name}.pdf`);
  fs.writeFileSync(f, bytes);
  const r = runPython(FACTS, f);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as Facts;
}
const remove = (bytes: Uint8Array, ids: string[]) => applyOperation(bytes, { kind: 'remove-watermarks', ids });
const same = (a: Uint8Array, b: Uint8Array, what: string): void => {
  const x = renderPages(a, 60);
  const y = renderPages(b, 60);
  assert.equal(x.length, y.length);
  x.forEach((img, i) => assert.equal(differingPixels(img, y[i]!), 0, `${what}: page ${i + 1} renders differently`));
};

before(() => {
  // the fixtures themselves must read as intended
  const f = facts(build('stencil', true), 'precheck');
  assert.equal(f.scans.length, 2);
});

describe('image-backed watermarks', () => {
  it('a rotated flat-colour picture shaped by a soft mask: listed, removed with its mask; scans, text and annotations stay byte for byte', async () => {
    const marked = build('stencil', true);
    const clean = build('stencil', false);
    assert.ok(containsBytes(marked, MASK), 'precondition: the mask is in the file');
    const found = findWatermarks(await PDFDocument.load(marked));
    assert.equal(found.candidates.length, 1, JSON.stringify(found.candidates.map((c) => [c.kind, c.evidence, c.confidence])));
    const c = found.candidates[0]!;
    assert.equal(c.kind, 'image');
    assert.equal(c.evidence, 'stencil-picture');
    assert.notEqual(c.confidence, 'certain', 'a picture without a file marker is never pre-ticked');
    const before = facts(marked, 'st-before');
    const out = (await remove(marked, [c.id])).bytes;
    await assertValidPdf(out, 2, 'stencil');
    const after = facts(out, 'st-after');
    assert.deepEqual(after.scans, before.scans, 'the scans are byte for byte the same (not re-encoded)');
    assert.equal(after.images.filter((i) => i.smask || i.w === 8).length, 0, 'the picture and its mask are gone from the file');
    assert.ok(!containsBytes(out, MASK), 'the mask data is gone');
    assert.match(extractedText(out), /Body of page 1/);
    same(out, clean, 'stencil');
    // the page still lists nothing, and the second pass has nothing to do
    assert.equal(findWatermarks(await PDFDocument.load(out)).candidates.length, 0);
    // saving and reopening through the library loses nothing
    const reopened = await (await PDFDocument.load(out)).save();
    same(reopened, clean, 'stencil reopened');
  });

  it('tiled small stencil pictures (six on a page) are one candidate, removed together', async () => {
    const marked = build('tiles', true);
    const found = findWatermarks(await PDFDocument.load(marked));
    assert.equal(found.candidates.length, 1, JSON.stringify(found.candidates));
    assert.equal(found.candidates[0]!.occurrences, 6);
    assert.equal(found.candidates[0]!.confidence, 'likely');
    const out = (await remove(marked, [found.candidates[0]!.id])).bytes;
    same(out, build('tiles', false), 'tiles');
    assert.ok(!containsBytes(out, MASK));
  });

  it('a picture blended with Multiply (a soft look, no transparency value) is found as ambiguous and removed on request', async () => {
    const marked = build('blend', true);
    const found = findWatermarks(await PDFDocument.load(marked));
    assert.equal(found.candidates.length, 1, JSON.stringify(found.candidates));
    assert.equal(found.candidates[0]!.confidence, 'ambiguous');
    const before = facts(marked, 'bl-before');
    const out = (await remove(marked, [found.candidates[0]!.id])).bytes;
    same(out, build('blend', false), 'blend');
    assert.deepEqual(facts(out, 'bl-after').scans, before.scans);
    assert.equal(facts(out, 'bl-after').images.filter((i) => i.w === 32).length, 0, 'the blended picture is gone from the file');
  });

  it('a translucent rotated inline picture is found and removed (the inline data goes with it)', async () => {
    const marked = build('inline', true);
    const found = findWatermarks(await PDFDocument.load(marked));
    assert.equal(found.candidates.length, 1, JSON.stringify(found.candidates));
    assert.equal(found.candidates[0]!.label, 'inline picture');
    const out = (await remove(marked, [found.candidates[0]!.id])).bytes;
    same(out, build('inline', false), 'inline');
    assert.equal(findWatermarks(await PDFDocument.load(out)).candidates.length, 0);
  });

  it('the same picture used as a real logo on another page keeps its resource and its drawing there', async () => {
    const marked = build('shared', true);
    const found = findWatermarks(await PDFDocument.load(marked));
    const rotated = found.candidates.find((c) => c.pages.includes(0));
    assert.ok(rotated, JSON.stringify(found.candidates));
    assert.ok(!rotated!.pages.includes(1), 'the small upright logo on page 2 must not share the candidate');
    const out = (await remove(marked, [rotated!.id])).bytes;
    same(out, build('shared', false), 'shared');
    assert.ok(containsBytes(out, MASK), 'the picture is still in the file for page 2');
    assert.equal(facts(out, 'sh-after').images.filter((i) => i.smask).length, 1, 'one copy only');
  });

  it('a lone stencil logo (small, upright, opaque, one page) is not offered', async () => {
    assert.deepEqual(findWatermarks(await PDFDocument.load(build('logo-only', true))).candidates, []);
  });

  it('a mark baked into the scan itself is not listed, nothing is changed, and the note says why', async () => {
    const baked = build('baked', true);
    const found = findWatermarks(await PDFDocument.load(baked));
    assert.deepEqual(found.candidates, []);
    assert.ok(found.notes.some((n) => /mostly one picture/.test(n) && /guessing/.test(n)), found.notes.join(' | '));
    await assert.rejects(remove(baked, ['image-deadbeef']), (e: Error & { code?: string }) => e.code === 'edit-invalid-selection');
  });

  it('scans are never offered as watermarks even when the same scan is on every page', async () => {
    const clean = build('stencil', false);
    const found = findWatermarks(await PDFDocument.load(clean));
    assert.deepEqual(found.candidates, []);
    assert.ok(found.notes.some((n) => /mostly one picture/.test(n)));
  });

  it('a picture watermark inside a shared template form: removed once for all pages; the letterhead picture and the scans stay byte for byte', async () => {
    const marked = build('in-form', true);
    const clean = build('in-form', false);
    assert.ok(containsBytes(marked, MASK), 'precondition');
    const found = findWatermarks(await PDFDocument.load(marked));
    const c = found.candidates.find((x) => x.kind === 'image' && /picture 8/.test(x.label));
    assert.ok(c, JSON.stringify(found.candidates));
    assert.equal(found.candidates.length, 1, 'the letterhead picture is not offered');
    assert.deepEqual(c!.pages, [0, 1]);
    const before = facts(marked, 'f-before');
    const out = (await remove(marked, [c!.id])).bytes;
    await assertValidPdf(out, 2, 'in-form');
    const after = facts(out, 'f-after');
    assert.deepEqual(after.scans, before.scans);
    assert.equal(after.images.filter((i) => i.w === 32).length, 1, 'the letterhead picture stays (once)');
    assert.ok(!containsBytes(out, MASK), 'the mask data is gone');
    same(out, clean, 'in-form');
  });
});
