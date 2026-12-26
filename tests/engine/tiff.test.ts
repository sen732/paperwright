/**
 * Reading and writing TIFF. Files to read are made by Pillow (libtiff) in every kind of compression and compared with the pixels they
 * were made from; files we write are read by Pillow. The PDFs made from them are drawn by poppler.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import sharp from 'sharp';
import { imagesToPdf } from '../../src/engine/convert/import';
import { decodeFax } from '../../src/engine/image/ccitt';
import { TiffWriter, decodeTiff, isTiff, type RawPicture } from '../../src/engine/image/tiff';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-tiff-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const has = spawnSync('python3', ['-I', '-c', 'import PIL, numpy']).status === 0;
const py = (code: string, ...args: string[]): string => {
  const r = spawnSync('python3', ['-I', '-c', code, ...args], { encoding: 'utf8', maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout;
};
const read = (name: string): Uint8Array => new Uint8Array(fs.readFileSync(path.join(dir, name)));

const MAKE = `
import sys, numpy as np
from PIL import Image
d = sys.argv[1] + '/'
rng = np.random.default_rng(5)
W, H = 533, 301
# runs of every length from 0 to beyond 2560 are covered by the wide picture; the page-like one has text-like shapes
page = np.ones((H, W), bool)
for i in range(400):
    x, y, w, h = rng.integers(0, W), rng.integers(0, H), rng.integers(1, 60), rng.integers(1, 12)
    page[y:y+h, x:x+w] = rng.random() < 0.3
page[:, 0] = np.arange(H) % 3 == 0
page[10:20] = False
wide = np.ones((420, 5400), bool)
for i in range(420):
    n = i * 13 if i % 2 else i
    wide[i, n % 5400:(n % 5400) + (i * 7 + 1) % 2700] = False
g = (np.add.outer(np.arange(H), np.arange(W)) % 256).astype('uint8')
rgb = np.dstack([g, 255 - g, (g // 2 + rng.integers(0, 9, (H, W))).astype('uint8')])
bw = Image.fromarray(page); wd = Image.fromarray(wide); gr = Image.fromarray(g); co = Image.fromarray(rgb)
np.packbits(page, axis=1).tofile(d + 'bw.raw'); np.packbits(wide, axis=1).tofile(d + 'wide.raw'); g.tofile(d + 'grey.raw'); rgb.tofile(d + 'rgb.raw')
for c in ['raw', 'tiff_ccitt', 'group3', 'group4', 'tiff_lzw', 'packbits', 'tiff_adobe_deflate']:
    bw.save(d + 'bw-' + c + '.tif', compression=c, dpi=(200, 100))
    wd.save(d + 'wide-' + c + '.tif', compression=c)
bw.save(d + 'bw-g3-2d.tif', compression='group3', tiffinfo={292: 1})
wd.save(d + 'wide-g3-2d.tif', compression='group3', tiffinfo={292: 5})
bw.save(d + 'bw-white0.tif', compression='group4', tiffinfo={262: 0})
bw.save(d + 'bw-strips.tif', compression='group4', tiffinfo={278: 16})
for c in ['raw', 'tiff_lzw', 'packbits', 'tiff_adobe_deflate', 'tiff_deflate']:
    gr.save(d + 'grey-' + c + '.tif', compression=c)
    co.save(d + 'rgb-' + c + '.tif', compression=c)
co.save(d + 'rgb-lzw-pred.tif', compression='tiff_lzw', tiffinfo={317: 2, 278: 10})
co.save(d + 'rgb-deflate-pred.tif', compression='tiff_adobe_deflate', tiffinfo={317: 2})
co.save(d + 'rgb-jpeg.tif', compression='jpeg', quality=95)
gr.save(d + 'grey-jpeg.tif', compression='jpeg', quality=95)
co.convert('CMYK').save(d + 'cmyk.tif', compression='tiff_lzw')
np.asarray(co.convert('CMYK')).tofile(d + 'cmyk.raw')
pal = co.quantize(60); pal.save(d + 'palette.tif', compression='tiff_lzw'); np.asarray(pal.convert('RGB')).tofile(d + 'palette.raw')
Image.fromarray((g.astype('uint16') * 257)).save(d + 'grey16.tif')
a = np.dstack([rgb, np.where(np.arange(W) < 200, 0, 255) * np.ones((H, 1), int)]).astype('uint8')
Image.fromarray(a).save(d + 'alpha.tif', compression='tiff_lzw')
bw.save(d + 'many.tif', compression='tiff_lzw', dpi=(300, 300), save_all=True, append_images=[co, gr.rotate(90, expand=True)])
co.save(d + 'turned.tif', tiffinfo={274: 6})
Image.fromarray(g.astype('float32')).save(d + 'float.tif')
open(d + 'cut.tif', 'wb').write(open(d + 'many.tif', 'rb').read()[:9000])
b = open(d + 'bw-group4.tif', 'rb').read(); open(d + 'broken.tif', 'wb').write(b[:300] + bytes(400) + b[700:])
`;

const LIBTIFF_LIKE = `
import sys, struct, zlib, numpy as np
d = sys.argv[1] + '/'
rgb = np.fromfile(d + 'rgb.raw', 'uint8').reshape(301, 533, 3)
def write(name, tags, data, order='>'):
    # tags: (tag, type, values); data: list of blocks; the offsets tag has values None
    out = bytearray((b'MM' if order == '>' else b'II') + struct.pack(order + 'HI', 42, 0))
    offs = []
    for b in data:
        offs.append(len(out)); out += b + (b'\\0' if len(b) % 2 else b'')
    ents = []
    for tag, typ, vals in sorted(tags):
        if vals is None: vals = offs
        raw = struct.pack(order + str(len(vals)) + {3: 'H', 4: 'I'}[typ], *vals)
        if len(raw) <= 4: raw = raw.ljust(4, b'\\0')
        else:
            at = len(out); out += raw; raw = struct.pack(order + 'I', at)
        ents.append(struct.pack(order + 'HHI', tag, typ, len(vals)) + raw)
    struct.pack_into(order + 'I', out, 4, len(out))
    out += struct.pack(order + 'H', len(ents)) + b''.join(ents) + b'\\0\\0\\0\\0'
    open(d + name, 'wb').write(out)
H, W = rgb.shape[:2]
base = [(256, 3, [W]), (257, 3, [H]), (258, 3, [8, 8, 8]), (262, 3, [2]), (277, 3, [3])]
tiles = []
for y in range(0, H, 128):
    for x in range(0, W, 64):
        t = np.zeros((128, 64, 3), 'uint8'); p = rgb[y:y+128, x:x+64]; t[:p.shape[0], :p.shape[1]] = p
        tiles.append(zlib.compress(t.tobytes()))
write('tiles.tif', base + [(259, 3, [8]), (322, 3, [64]), (323, 3, [128]), (324, 4, None), (325, 4, [len(t) for t in tiles])], tiles)
planes = [rgb[y:y+100, :, c].tobytes() for c in range(3) for y in range(0, H, 100)]
write('planes.tif', base + [(259, 3, [1]), (278, 3, [100]), (284, 3, [2]), (273, 4, None), (279, 4, [len(t) for t in planes])], planes)
w16 = (rgb.astype('uint16') * 257); df = w16.copy(); df[:, 1:] = w16[:, 1:] - w16[:, :-1]
z = zlib.compress(df.astype('>u2').tobytes())
write('rgb16.tif', [(256, 3, [W]), (257, 3, [H]), (258, 3, [16] * 3), (262, 3, [2]), (277, 3, [3]), (259, 3, [8]), (317, 3, [2]), (278, 3, [H]), (273, 4, None), (279, 4, [len(z)])], [z])
g4 = (rgb[:, :, 0] >> 4); g4 = np.pad(g4, ((0, 0), (0, W % 2))); pk = ((g4[:, ::2] << 4) | g4[:, 1::2]).tobytes()
write('grey4.tif', [(256, 3, [W]), (257, 3, [H]), (258, 3, [4]), (262, 3, [0]), (277, 3, [1]), (259, 3, [1]), (278, 3, [H]), (273, 4, None), (279, 4, [len(pk)])], [pk], '<')
`;

async function only(name: string): Promise<RawPicture> {
  const r = await decodeTiff(read(name));
  assert.deepEqual(r.problems, [], name);
  assert.equal(r.pages.length, 1, name);
  return r.pages[0] as RawPicture;
}
const same = (a: Uint8Array, b: Uint8Array): boolean => Buffer.compare(a, b) === 0;
/** The bits after the last pixel of a row mean nothing. */
function trim(p: RawPicture): Uint8Array {
  if (p.width % 8 === 0) return p.data;
  const stride = (p.width + 7) >> 3;
  return p.data.map((v, i) => (i % stride === stride - 1 ? v & ((0xff00 >> p.width % 8) & 255) : v));
}

describe('TIFF', { skip: has ? false : 'Pillow or numpy missing' }, () => {
  before(() => {
    py(MAKE, dir);
    py(LIBTIFF_LIKE, dir);
  });

  it('reads black-and-white pages in every compression exactly, fax included', async () => {
    const names = fs.readdirSync(dir).filter((f) => /^(bw|wide)-.*\.tif$/.test(f));
    assert.equal(names.length, 18);
    for (const n of names) {
      const p = await only(n);
      assert.deepEqual([p.components, p.bits], [1, 1], n);
      assert.ok(same(trim(p), read(n.startsWith('bw') ? 'bw.raw' : 'wide.raw')), `${n}: the pixels`);
    }
    assert.deepEqual((await only('bw-group4.tif')).dpi, { x: 200, y: 100 });
  });

  it('reads grey, RGB, palette, CMYK, 4- and 16-bit pages exactly: strips, tiles, planes, differences, both byte orders', async () => {
    for (const n of fs.readdirSync(dir).filter((f) => /^(grey|rgb)-(raw|tiff|packbits|lzw|deflate).*\.tif$/.test(f))) assert.ok(same((await only(n)).data, read(n.startsWith('grey') ? 'grey.raw' : 'rgb.raw')), n);
    for (const n of ['tiles.tif', 'planes.tif', 'rgb16.tif']) assert.ok(same((await only(n)).data, read('rgb.raw')), n);
    assert.ok(same((await only('grey16.tif')).data, read('grey.raw')));
    assert.ok(same((await only('palette.tif')).data, read('palette.raw')));
    const cmyk = await only('cmyk.tif');
    assert.equal(cmyk.components, 4);
    assert.ok(same(cmyk.data, read('cmyk.raw')));
    const rgb = read('rgb.raw');
    assert.ok((await only('grey4.tif')).data.every((v, i) => v === 255 - ((rgb[i * 3] as number) >> 4) * 17), '4 bits, white is zero');
    const alpha = await only('alpha.tif');
    assert.deepEqual([...alpha.data.subarray(0, 3)], [255, 255, 255], 'see-through lies on white');
    assert.deepEqual([...alpha.data.subarray(900, 903)], [...rgb.subarray(900, 903)]);
  });

  it('reads JPEG inside TIFF, close to the original', async () => {
    for (const [n, raw] of [['rgb-jpeg.tif', 'rgb.raw'], ['grey-jpeg.tif', 'grey.raw']] as const) {
      const p = await only(n);
      const want = read(raw);
      assert.equal(p.data.length, want.length);
      assert.ok(p.data.reduce((s, v, i) => s + Math.abs(v - (want[i] as number)), 0) / want.length < 6, n);
    }
  });

  it('refuses what it cannot read with a reason, keeps the good pages, and never throws on damaged files', async () => {
    const f = await decodeTiff(read('float.tif'));
    assert.equal(f.pages.length, 0);
    assert.match(f.problems.join(), /Page 1 was left out: it uses (signed or floating|32 bits)/);
    assert.match((await decodeTiff(new Uint8Array(20))).problems.join(), /not a TIFF/);
    const broken = await decodeTiff(read('broken.tif'));
    assert.equal(broken.pages.length, 1);
    assert.match(broken.problems.join(), /damaged/);
    const cut = await decodeTiff(read('cut.tif'));
    assert.ok(cut.problems.length > 0);
    const good = read('many.tif');
    for (let i = 0; i < 150; i++) {
      const bad = good.slice(0, i % 3 === 0 ? 200 + i * 400 : good.length);
      for (let k = 0; k < 12; k++) bad[(i * 7919 + k * 104729 + (k < 6 ? bad.length - 400 : 0)) % bad.length] = (i * 31 + k * 97) & 255;
      if (isTiff(bad)) await decodeTiff(bad);
    }
    assert.equal(decodeFax(new Uint8Array(0), 10, 4, { kind: 'group4' }).rows, 0);
  });

  it('a TIFF becomes a PDF with all its pages, in their real size, the right way up and with the same pixels', async () => {
    const { pages } = await decodeTiff(read('many.tif'));
    const [turned] = (await decodeTiff(read('turned.tif'))).pages;
    const r = await imagesToPdf([...pages, turned as RawPicture].map((picture) => ({ name: 'many.tif', kind: 'raw', picture })), { pageSize: 'fit', margin: 0 });
    const pdf = path.join(dir, 'many.pdf');
    fs.writeFileSync(pdf, r.bytes);
    assert.equal(spawnSync('qpdf', ['--check', pdf]).status, 0);
    const info = spawnSync('pdfinfo', ['-l', '9', pdf], { encoding: 'utf8' }).stdout;
    assert.match(info, /Page\s+1 size:\s+127\.92 x 72\.24/, '533 x 301 dots at 300 dpi');
    assert.match(info, /Page\s+3 size:\s+72\.24 x 127\.92/);
    assert.match(info, /Page\s+4 rot:\s+90/);
    assert.equal(spawnSync('pdfimages', ['-png', pdf, path.join(dir, 'im')]).status, 0);
    const shot = async (n: number): Promise<Uint8Array> => new Uint8Array(await sharp(path.join(dir, `im-00${n}.png`)).removeAlpha().toColourspace('srgb').raw().toBuffer());
    assert.ok(same(await shot(1), read('rgb.raw')), 'the colours are the same bytes');
    const bits = read('bw.raw');
    const first = await shot(0);
    const step = first.length / (533 * 301);
    for (let i = 0; i < 533 * 301; i++) assert.equal(first[i * step], ((bits[Math.floor(i / 533) * 67 + ((i % 533) >> 3)] as number) >> (7 - ((i % 533) & 7))) & 1 ? 255 : 0);
  });

  it('writes pages that Pillow reads with the same pixels, size and resolution', async () => {
    const rgb = read('rgb.raw');
    const grey = read('grey.raw');
    const w = new TiffWriter();
    assert.throws(() => w.finish(), /at least one page/);
    const rgba = (src: Uint8Array, n: number): Uint8Array => Uint8Array.from({ length: 533 * 301 * 4 }, (_, i) => (i % 4 === 3 ? 255 : (src[(i >> 2) * n + (n === 3 ? i % 4 : 0)] as number)));
    await w.addPage(rgba(rgb, 3), 533, 301, 150);
    await w.addPage(rgba(grey, 1), 533, 301, 72);
    // several strips, with an odd number of bytes in some
    const tall = new Uint8Array(1200 * 1501 * 4).map((_, i) => (i % 4 === 3 ? 255 : (i * 2654435761) >>> 24));
    await w.addPage(tall, 1200, 1501, 299.5);
    fs.writeFileSync(path.join(dir, 'ours.tif'), w.finish());
    const got = JSON.parse(
      py(
        `import sys,json,numpy as np
from PIL import Image
d=sys.argv[1]+'/'; im=Image.open(d+'ours.tif'); out=[]
for i in range(im.n_frames):
    im.seek(i); a=np.asarray(im); a.tofile(d+'ours%d.raw'%i); out.append([im.mode,list(im.size),[round(float(x),2) for x in im.info['dpi']]])
print(json.dumps(out))`,
        dir,
      ),
    ) as unknown;
    assert.deepEqual(got, [['RGB', [533, 301], [150, 150]], ['L', [533, 301], [72, 72]], ['RGB', [1200, 1501], [299.5, 299.5]]]);
    assert.ok(same(read('ours0.raw'), rgb));
    assert.ok(same(read('ours1.raw'), grey));
    assert.ok(same(read('ours2.raw'), tall.filter((_, i) => i % 4 !== 3)));
    const own = await decodeTiff(read('ours.tif'));
    assert.deepEqual([own.problems, own.pages.length], [[], 3]);
    assert.ok(same((own.pages[2] as RawPicture).data, read('ours2.raw')), 'and we read our own');
  });
});
