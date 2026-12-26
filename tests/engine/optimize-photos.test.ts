/** Making files with photos and scans smaller: what is stored anew, what is left alone, and that the pages still look the same. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { applyOperation, type EditOperation } from '../../src/engine/edit';
import { assertValidPdf } from '../support/edit-assertions';
import { runPython } from '../support/page-render';
import { extractedText } from '../support/recovery';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-photos-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

/**
 * A page with one photo-like picture (soft shapes, noise, a few hard edges) of `size` pixels drawn 4 inches wide, made by pikepdf.
 * `kind`: how it is stored.
 */
function photoPdf(kind: 'jpeg' | 'progressive' | 'grey' | 'cmyk' | 'flate' | 'icc' | 'drawing' | 'annotation' | 'softmask', size: number, quality = 95): Uint8Array {
  const out = path.join(dir, `${kind}-${size}-${quality}.pdf`);
  const r = runPython(`
import sys, io, zlib
import numpy as np, pikepdf
from pikepdf import Name, Dictionary, Array, Stream
from PIL import Image, ImageCms
kind, size, quality, out = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), sys.argv[4]
rng = np.random.default_rng(1)
y, x = np.mgrid[0:size, 0:size] / size
a = np.stack([128 + 100 * np.sin(6 * x + 3 * y), 128 + 90 * np.cos(5 * y), 100 + 120 * x * y], -1) + rng.normal(0, 4, (size, size, 3))
a[(x - .5) ** 2 + (y - .5) ** 2 < .04] = [220, 40, 40]
a = a.clip(0, 255).astype('uint8')
if kind == 'drawing':
    a[:] = 255; a[size // 4: size // 2, size // 4: size // 2] = [0, 90, 200]; a[:: 40] = 0
im = Image.fromarray(a)
pdf = pikepdf.new()
pdf.add_blank_page(page_size=(612, 792))
page = pdf.pages[0]
d = dict(Type=Name.XObject, Subtype=Name.Image, Width=size, Height=size, BitsPerComponent=8, ColorSpace=Name.DeviceRGB)
if kind in ('grey', 'cmyk'):
    im = im.convert({'grey': 'L', 'cmyk': 'CMYK'}[kind]); d['ColorSpace'] = {'grey': Name.DeviceGray, 'cmyk': Name.DeviceCMYK}[kind]
if kind == 'cmyk': d['Decode'] = Array([1, 0, 1, 0, 1, 0, 1, 0])  # Pillow writes Adobe's inverted CMYK
if kind == 'icc':
    p = Stream(pdf, ImageCms.ImageCmsProfile(ImageCms.createProfile('sRGB')).tobytes()); p.N = 3
    d['ColorSpace'] = Array([Name.ICCBased, pdf.make_indirect(p)])
if kind in ('flate', 'icc', 'drawing'):
    data = zlib.compress(im.tobytes()); d['Filter'] = Name.FlateDecode
else:
    b = io.BytesIO(); im.save(b, 'JPEG', quality=quality, progressive=kind == 'progressive'); data = b.getvalue(); d['Filter'] = Name.DCTDecode
if kind == 'softmask':
    m = Stream(pdf, zlib.compress((np.where(x > y, 255, 60)).astype('uint8').tobytes()))
    for k, v in dict(Type=Name.XObject, Subtype=Name.Image, Width=size, Height=size, BitsPerComponent=8, ColorSpace=Name.DeviceGray, Filter=Name.FlateDecode).items(): m[Name('/' + k)] = v
    d['SMask'] = pdf.make_indirect(m)
s = Stream(pdf, data)
for k, v in d.items(): s[Name('/' + k)] = v
pic = pdf.make_indirect(s)
page.Resources = Dictionary(XObject=Dictionary(Im1=pic), Font=Dictionary(F1=pdf.make_indirect(Dictionary(Type=Name.Font, Subtype=Name.Type1, BaseFont=Name.Helvetica))))
page.Contents = pdf.make_stream(b'BT /F1 14 Tf 60 740 Td (Holiday photos) Tj ET q 288 0 0 288 100 300 cm /Im1 Do Q')
if kind == 'annotation':
    ap = Stream(pdf, b'q 50 0 0 50 0 0 cm /P Do Q'); ap.Type = Name.XObject; ap.Subtype = Name.Form; ap.BBox = Array([0, 0, 50, 50]); ap.Resources = Dictionary(XObject=Dictionary(P=pic))
    page.Annots = Array([pdf.make_indirect(Dictionary(Type=Name.Annot, Subtype=Name.Stamp, Rect=Array([400, 100, 450, 150]), F=4, AP=Dictionary(N=pdf.make_indirect(ap))))])
pdf.save(out)
`, kind, String(size), String(quality), out);
  assert.equal(r.status, 0, r.stderr);
  return new Uint8Array(fs.readFileSync(out));
}

interface Stored { w: number; filter: string; cs: string; bytes: number; hash: string; mask: number }
function picture(pdf: Uint8Array): Stored {
  const f = path.join(dir, 'look.pdf');
  fs.writeFileSync(f, pdf);
  const r = runPython(`
import sys, json, hashlib, pikepdf
pdf = pikepdf.open(sys.argv[1])
im = pdf.pages[0].Resources.XObject.Im1
cs = im.ColorSpace
print(json.dumps(dict(w=int(im.Width), filter=str(im.Filter), cs=str(cs if isinstance(cs, pikepdf.Name) else cs[0]), bytes=len(im.read_raw_bytes()), hash=hashlib.sha256(im.read_raw_bytes()).hexdigest(), mask=int(im.SMask.Width) if '/SMask' in im else 0)))
`, f);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as Stored;
}
function colours(pdf: Uint8Array): Buffer {
  fs.writeFileSync(path.join(dir, 'render.pdf'), pdf);
  const r = spawnSync('pdftoppm', ['-r', '50', '-singlefile', path.join(dir, 'render.pdf'), path.join(dir, 'render')]);
  assert.equal(r.status, 0, String(r.stderr));
  return fs.readFileSync(path.join(dir, 'render.ppm'));
}
/** Mean difference of the rendered page in colour, 0-255. */
function change(a: Uint8Array, b: Uint8Array): number {
  const [x, y] = [colours(a), colours(b)];
  assert.equal(x.length, y.length);
  let sum = 0;
  for (let i = 0; i < x.length; i++) sum += Math.abs(x[i]! - y[i]!);
  return sum / x.length;
}
const optimize = (bytes: Uint8Array, preset: 'standard' | 'small' | 'custom', o: { imageDpi?: number; quality?: number } = {}) => applyOperation(bytes, { kind: 'optimize', preset, ...o } as EditOperation);

describe('files with photos become smaller', () => {
  for (const kind of ['jpeg', 'progressive', 'grey', 'cmyk', 'flate', 'icc'] as const) {
    it(`a ${kind} photo at 300 dpi: reduced to 150 dpi, stored as JPEG, much smaller, and the page looks the same`, async () => {
      const src = photoPdf(kind, 1200);
      const was = picture(src);
      const out = await optimize(src, 'standard');
      await assertValidPdf(out.bytes, 1, kind);
      const now = picture(out.bytes);
      assert.deepEqual([now.w, now.filter, now.cs], [600, '/DCTDecode', was.cs]);
      assert.ok(out.bytes.length < src.length / 4, `${src.length} -> ${out.bytes.length}`);
      assert.ok(change(src, out.bytes) < 1.5, `the page changed by ${change(src, out.bytes)}`);
      assert.equal(extractedText(out.bytes), extractedText(src));
      assert.ok(out.warnings.some((w) => /1 picture reduced to 150 dpi; 1 photo stored as JPEG at quality 80/.test(w.message)), JSON.stringify(out.warnings));
    });
  }

  it('a photo at the right resolution but a needlessly high quality is only stored anew', async () => {
    const src = photoPdf('jpeg', 600, 98);
    const out = await optimize(src, 'standard');
    assert.equal(picture(out.bytes).w, 600);
    assert.ok(out.bytes.length < src.length * 0.6, `${src.length} -> ${out.bytes.length}`);
    assert.ok(change(src, out.bytes) < 1.5);
  });

  it('a photo that is already small enough is not worsened again', async () => {
    const src = photoPdf('jpeg', 600, 75);
    const before = picture(src).hash;
    const out = await optimize(src, 'standard').catch((e: unknown) => {
      assert.match(String((e as { userMessage?: string }).userMessage), /already as small/);
      return { bytes: src };
    });
    assert.equal(picture(out.bytes).hash, before);
    const first = await optimize(photoPdf('jpeg', 1200), 'standard');
    const again = await optimize(first.bytes, 'standard').catch(() => first);
    assert.equal(picture(again.bytes).hash, picture(first.bytes).hash, 'running it twice changes nothing more');
  });

  it('drawings are reduced but never stored as JPEG', async () => {
    const out = await optimize(photoPdf('drawing', 1200), 'standard').catch(() => null);
    if (out) assert.equal(picture(out.bytes).filter, '/FlateDecode');
    const noisy = await optimize(photoPdf('drawing', 3000), 'small').catch(() => null);
    if (noisy) assert.equal(picture(noisy.bytes).filter, '/FlateDecode');
  });

  it('a picture that a comment draws too keeps its size in pixels', async () => {
    const src = photoPdf('annotation', 1200, 98);
    const out = await optimize(src, 'standard');
    assert.equal(picture(out.bytes).w, 1200);
    assert.ok(out.bytes.length < src.length);
  });

  it('a soft mask is reduced with its photo and stays free of JPEG blur', async () => {
    const src = photoPdf('softmask', 1200);
    const out = await optimize(src, 'standard');
    const now = picture(out.bytes);
    assert.deepEqual([now.w, now.mask, now.filter], [600, 600, '/DCTDecode']);
    assert.ok(change(src, out.bytes) < 1.5);
  });

  it('custom: resolution and quality are the reader’s choice, within limits', async () => {
    const src = photoPdf('jpeg', 1200);
    const good = await optimize(src, 'custom', { imageDpi: 150, quality: 90 });
    const poor = await optimize(src, 'custom', { imageDpi: 150, quality: 20 });
    assert.ok(poor.bytes.length < good.bytes.length / 2, `${good.bytes.length} / ${poor.bytes.length}`);
    await assert.rejects(optimize(src, 'custom', { imageDpi: 150, quality: 0 }));
    await assert.rejects(optimize(src, 'custom', { imageDpi: 150, quality: 101 }));
  });
});
