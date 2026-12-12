/** Fixtures for picture watermarks (see tests/engine/watermark-images.test.ts): a JPEG scan per page, body text, an annotation, and a mark in one of several picture forms. */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runPython } from './page-render';

export type ImageVariant = 'stencil' | 'tiles' | 'blend' | 'inline' | 'shared' | 'baked' | 'logo-only' | 'in-form';

const BUILD = String.raw`
import sys, io, random, pikepdf
from PIL import Image, ImageDraw
variant, mark, dst = sys.argv[1], sys.argv[2] == '1', sys.argv[3]
rnd = random.Random(7)
def scan(baked):
    im = Image.new('RGB', (300, 400))
    px = im.load()
    for y in range(400):
        for x in range(300):
            px[x, y] = (40 + x // 2 + rnd.randint(0, 20), 90 + y // 4 + rnd.randint(0, 20), 160 + (x ^ y) % 50)
    if baked:
        d = ImageDraw.Draw(im); d.text((40, 180), 'BAKEDMARK', fill=(255, 255, 255))
    b = io.BytesIO(); im.save(b, 'JPEG', quality=88); return b.getvalue()
pdf = pikepdf.new()
def jpeg(data):
    s = pdf.make_stream(data); s['/Type'] = pikepdf.Name.XObject; s['/Subtype'] = pikepdf.Name.Image
    s['/Width'] = 300; s['/Height'] = 400; s['/ColorSpace'] = pikepdf.Name.DeviceRGB; s['/BitsPerComponent'] = 8; s['/Filter'] = pikepdf.Name.DCTDecode
    return s
mask = bytes(255 if ((x // 4 + y // 4) % 2 == 0 and (x + y) % 5 != 0) else 0 for y in range(64) for x in range(64))
def stencil():
    sm = pdf.make_stream(mask); sm['/Type'] = pikepdf.Name.XObject; sm['/Subtype'] = pikepdf.Name.Image
    sm['/Width'] = 64; sm['/Height'] = 64; sm['/ColorSpace'] = pikepdf.Name.DeviceGray; sm['/BitsPerComponent'] = 8
    im = pdf.make_stream(bytes([0x80]) * 64); im['/Type'] = pikepdf.Name.XObject; im['/Subtype'] = pikepdf.Name.Image
    im['/Width'] = 8; im['/Height'] = 8; im['/ColorSpace'] = pikepdf.Name.DeviceGray; im['/BitsPerComponent'] = 8; im['/SMask'] = sm
    return im
def colour():
    data = bytes(rnd.randint(0, 255) for _ in range(32 * 32 * 3))
    im = pdf.make_stream(data); im['/Type'] = pikepdf.Name.XObject; im['/Subtype'] = pikepdf.Name.Image
    im['/Width'] = 32; im['/Height'] = 32; im['/ColorSpace'] = pikepdf.Name.DeviceRGB; im['/BitsPerComponent'] = 8
    return im
helv = pdf.make_indirect(pikepdf.Dictionary(Type=pikepdf.Name.Font, Subtype=pikepdf.Name.Type1, BaseFont=pikepdf.Name.Helvetica))
multiply = pdf.make_indirect(pikepdf.Dictionary(Type=pikepdf.Name.ExtGState, BM=pikepdf.Name.Multiply))
alpha = pdf.make_indirect(pikepdf.Dictionary(Type=pikepdf.Name.ExtGState, ca=0.3))
wm = stencil() if variant in ('stencil', 'tiles', 'shared', 'logo-only', 'in-form') else (colour() if variant == 'blend' else None)
scanimg = [jpeg(scan(variant == 'baked')) for _ in range(2)]
tpl = None
if variant == 'in-form':
    logo = colour()
    body = ('q 300 300 -300 300 306 130 cm /WM Do Q\n' if mark else '') + 'q 60 0 0 60 40 700 cm /Logo Do Q\n'
    tpl = pdf.make_stream(body.encode())
    tpl['/Type'] = pikepdf.Name.XObject; tpl['/Subtype'] = pikepdf.Name.Form; tpl['/BBox'] = [0, 0, 612, 792]
    tpl['/Resources'] = pikepdf.Dictionary(XObject=pikepdf.Dictionary(WM=wm, Logo=logo))
npages = 2
for pno in range(npages):
    page = pdf.add_blank_page(page_size=(612, 792))
    xo = pikepdf.Dictionary(Scan=scanimg[pno])
    res = pikepdf.Dictionary(Font=pikepdf.Dictionary(F1=helv), ExtGState=pikepdf.Dictionary(Mul=multiply, A=alpha))
    c = 'q 612 0 0 792 0 0 cm /Scan Do Q BT /F1 14 Tf 60 740 Td (Body of page %d) Tj ET\n' % (pno + 1)
    if wm is not None and variant != 'in-form':
        xo['/WM'] = wm
    if tpl is not None:
        xo['/Tpl'] = tpl
        c += '/Tpl Do\n'
    if mark and pno == 0 or (variant == 'shared' and pno == 1):
        if variant == 'shared' and pno == 1:
            c += 'q 70 0 0 70 480 660 cm /WM Do Q\n'
        elif variant == 'stencil' or (variant == 'shared' and pno == 0):
            c += 'q 300 300 -300 300 306 130 cm /WM Do Q\n'
        elif variant == 'tiles':
            for k in range(6):
                c += 'q 70 0 0 70 %d %d cm /WM Do Q\n' % (60 + (k % 3) * 180, 200 + (k // 3) * 300)
        elif variant == 'blend':
            c += 'q /Mul gs 250 250 -250 250 306 150 cm /WM Do Q\n'
        elif variant == 'inline':
            c += 'q /A gs 200 200 -200 200 306 150 cm BI /W 4 /H 4 /BPC 8 /CS /G /F /AHx ID 00 40 80 C0 40 80 C0 FF 80 C0 FF 40 C0 FF 40 80> EI Q\n'
    if variant == 'logo-only' and pno == 0:
        xo['/WM'] = wm
        c += 'q 70 0 0 70 480 660 cm /WM Do Q\n'
    res['/XObject'] = xo
    page.Resources = res
    page.Contents = pdf.make_stream(c.encode('latin1'))
    annot = pdf.make_indirect(pikepdf.Dictionary(Type=pikepdf.Name.Annot, Subtype=pikepdf.Name.Square, Rect=[60, 60, 200, 120], C=[1, 0, 0], F=4))
    page.Annots = pikepdf.Array([annot])
pdf.save(dst)
`;

export const IMAGE_MASK = Uint8Array.from({ length: 64 * 64 }, (_, i) => {
  const y = Math.floor(i / 64);
  const x = i % 64;
  return (Math.floor(x / 4) + Math.floor(y / 4)) % 2 === 0 && (x + y) % 5 !== 0 ? 255 : 0;
});


export function buildImageDoc(variant: ImageVariant, mark: boolean): Uint8Array {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-wmimg-'));
  try {
    const out = path.join(dir, 'doc.pdf');
    const r = runPython(BUILD, variant, mark ? '1' : '0', out);
    assert.equal(r.status, 0, r.stderr);
    return new Uint8Array(fs.readFileSync(out));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
