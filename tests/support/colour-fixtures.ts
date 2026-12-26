/** Files with RGB content of every kind the colour conversion handles or reports, and an independent LittleCMS reference. */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRef, StandardFonts } from 'pdf-lib';
import { runPython } from './page-render';
import { fograProfile } from './print-fixtures';

export { fograProfile };

export interface RgbDocOptions {
  jpeg?: boolean;
  shading?: boolean;
  pattern?: boolean;
  inlineImage?: boolean;
  annotation?: boolean;
  /** Everything the converter can handle only (no JPEG, shading, inline image, annotation colour entries). */
  convertibleOnly?: boolean;
  group?: boolean;
}

const KEY = (n: number): string => String(n);

let jpegBytes: Uint8Array | null | undefined;
function jpeg(): Uint8Array | null {
  if (jpegBytes !== undefined) return jpegBytes;
  const r = runPython("import io,sys,base64\nfrom PIL import Image\nim=Image.new('RGB',(32,32))\nim.putdata([(x*8,y*8,128) for y in range(32) for x in range(32)])\nb=io.BytesIO();im.save(b,'JPEG',quality=90);print(base64.b64encode(b.getvalue()).decode())");
  return (jpegBytes = r.status === 0 ? new Uint8Array(Buffer.from(r.stdout.trim(), 'base64')) : null);
}

/** A real, separate RGB profile (the TeX Live sRGB, table-based curves), different from the generated one. */
export function texSrgbProfile(): Uint8Array | null {
  // TeX Live's own lookup first (any installation, also on Windows), then the Debian path
  const r = spawnSync('kpsewhich', ['sRGB.icc'], { encoding: 'utf8' });
  const found = r.status === 0 ? (r.stdout ?? '').trim() : '';
  const p = found && fs.existsSync(found) ? found : '/usr/share/texlive/texmf-dist/tex/generic/colorprofiles/sRGB.icc';
  return fs.existsSync(p) ? new Uint8Array(fs.readFileSync(p)) : null;
}

export async function rgbDoc(o: RgbDocOptions = {}): Promise<Uint8Array> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const ctx = doc.context;
  const font = doc.embedStandardFont(StandardFonts.Helvetica);
  const page = doc.addPage([612, 792]);
  const gradient = new Uint8Array(64 * 64 * 3);
  for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) gradient.set([x * 4, y * 4, (x + y) * 2], (y * 64 + x) * 3);
  const smask = ctx.register(ctx.flateStream(new Uint8Array(64 * 64).map((_, i) => (i % 64) * 4), { Type: 'XObject', Subtype: 'Image', Width: 64, Height: 64, ColorSpace: 'DeviceGray', BitsPerComponent: 8 }));
  const im1 = ctx.register(ctx.flateStream(gradient, { Type: 'XObject', Subtype: 'Image', Width: 64, Height: 64, ColorSpace: 'DeviceRGB', BitsPerComponent: 8, SMask: smask }));
  const pal = PDFHexString.of('ff0000' + '00ff00' + '0000ff' + '808080');
  const idx = new Uint8Array(16 * 16).map((_, i) => i % 4);
  const im2 = ctx.register(ctx.flateStream(idx, { Type: 'XObject', Subtype: 'Image', Width: 16, Height: 16, ColorSpace: ctx.obj(['Indexed', 'DeviceRGB', 3, pal]), BitsPerComponent: 8 }));
  const icc = texSrgbProfile();
  const iccRef = icc ? ctx.register(ctx.flateStream(icc, { N: 3, Alternate: 'DeviceRGB' })) : null;
  const form1 = ctx.register(ctx.flateStream(new TextEncoder().encode('0.1 0.7 0.2 rg 10 10 80 40 re f 0 0 1 RG 3 w 10 10 80 40 re S BT /F1 10 Tf 14 28 Td 1 0 0 rg (In a form) Tj ET'), { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 100, 60], Resources: { Font: { F1: font.ref } }, ...(o.group ? { Group: { S: 'Transparency', CS: 'DeviceRGB' } } : {}) }));
  const resources = ctx.obj({ Font: { F1: font.ref }, XObject: { Im1: im1, Im2: im2, Fm1: form1 }, ColorSpace: iccRef ? { CS1: [PDFName.of('ICCBased'), iccRef] } : {}, ExtGState: { G1: { ca: 0.5, CA: 0.5 } } }) as PDFDict;
  const x = resources.get(PDFName.of('XObject')) as PDFDict;
  let extra = '';
  if (o.jpeg) {
    const j = jpeg();
    if (j) {
      x.set(PDFName.of('Im3'), ctx.register(ctx.stream(j, { Type: 'XObject', Subtype: 'Image', Width: 32, Height: 32, ColorSpace: 'DeviceRGB', BitsPerComponent: 8, Filter: 'DCTDecode' })));
      extra += 'q 80 0 0 80 420 350 cm /Im3 Do Q\n';
    }
  }
  if (o.pattern) {
    const pat = ctx.register(ctx.flateStream(new TextEncoder().encode('0.9 0.1 0.5 rg 0 0 10 10 re f 0.1 0.5 0.9 rg 10 10 10 10 re f'), { Type: 'Pattern', PatternType: 1, PaintType: 1, TilingType: 1, BBox: [0, 0, 20, 20], XStep: 20, YStep: 20, Resources: {} }));
    resources.set(PDFName.of('Pattern'), ctx.obj({ P1: pat }));
    extra += '/Pattern cs /P1 scn 72 250 150 80 re f\n';
  }
  if (o.shading) {
    resources.set(PDFName.of('Shading'), ctx.obj({ Sh1: { ShadingType: 2, ColorSpace: 'DeviceRGB', Coords: [300, 0, 500, 0], Function: { FunctionType: 2, Domain: [0, 1], C0: [1, 0, 0], C1: [0, 0, 1], N: 1 }, Extend: [true, true] } }));
    extra += 'q 300 250 200 80 re W n /Sh1 sh Q\n';
  }
  if (o.inlineImage) extra += 'q 40 0 0 40 520 250 cm BI /W 2 /H 2 /CS /RGB /BPC 8 ID \xff\x00\x00\x00\xff\x00\x00\x00\xff\x80\x80\x80 EI Q\n';
  const content = [
    'BT /F1 24 Tf 72 720 Td 0.1 0.2 0.6 rg (Hello CMYK world) Tj ET',
    'BT /F1 12 Tf 72 690 Td 0 0 0 rg (Black text stays searchable) Tj ET',
    '0.9 0.3 0.2 rg 72 600 200 60 re f',
    '0.2 0.6 0.3 RG 4 w 72 500 200 60 re S',
    o.convertibleOnly === false || !iccRef ? '' : '/CS1 cs 0.7 0.1 0.9 sc 300 600 100 60 re f',
    '/DeviceRGB cs 0.5 0.5 0 scn 300 500 100 60 re f',
    '1 1 1 rg 450 600 40 40 re f',
    'q 1 0 0 1 72 420 cm /Fm1 Do Q',
    'q 1 0 0 1 250 420 cm /Fm1 Do Q',
    'q 100 0 0 100 72 350 cm /Im1 Do Q',
    'q 100 0 0 100 200 350 cm /Im2 Do Q',
    'q /G1 gs 0.8 0.1 0.1 rg 330 380 60 60 re f Q',
    extra,
  ].filter(Boolean).join('\n');
  page.node.set(PDFName.of('Contents'), ctx.register(ctx.flateStream(new Uint8Array(Buffer.from(content, 'latin1')))));
  page.node.set(PDFName.of('Resources'), resources);
  if (o.group) page.node.set(PDFName.of('Group'), ctx.obj({ S: 'Transparency', CS: 'DeviceRGB' }));
  if (o.annotation) {
    const ap = ctx.register(ctx.flateStream(new TextEncoder().encode('1 0 0 rg 0 0 60 30 re f'), { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 60, 30] }));
    const annot = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Square', Rect: [450, 700, 510, 730], C: [1, 0, 0], IC: [1, 0.8, 0.8], F: 4, AP: { N: ap } }));
    page.node.set(PDFName.of('Annots'), ctx.obj([annot]));
  }
  void PDFArray;
  void PDFNumber;
  void PDFRef;
  void KEY;
  return doc.save({ useObjectStreams: false });
}

/** CMYK (0..255) from LittleCMS (PIL ImageCms) for 8-bit RGB samples. optimise=false asks lcms to evaluate the profile exactly, without its own resampled shortcut. */
export function lcmsCmyk(samples: number[][], o: { profile: Uint8Array; source?: Uint8Array | null; intent: 'perceptual' | 'relative'; bpc: boolean; optimise: boolean }): number[][] {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-lcms-'));
  try {
    fs.writeFileSync(path.join(dir, 'dst.icc'), o.profile);
    if (o.source) fs.writeFileSync(path.join(dir, 'src.icc'), o.source);
    fs.writeFileSync(path.join(dir, 'in.json'), JSON.stringify(samples));
    const script = `
import json, sys
from PIL import Image, ImageCms
d = sys.argv[1]
samples = json.load(open(d + '/in.json'))
try:
    src = ImageCms.getOpenProfile(d + '/src.icc')
except Exception:
    src = ImageCms.createProfile('sRGB')
dst = ImageCms.getOpenProfile(d + '/dst.icc')
flags = 0
if sys.argv[3] == '1': flags |= ImageCms.Flags.BLACKPOINTCOMPENSATION
if sys.argv[4] == '0': flags |= ImageCms.Flags.NOOPTIMIZE
intent = ImageCms.Intent.PERCEPTUAL if sys.argv[2] == 'perceptual' else ImageCms.Intent.RELATIVE_COLORIMETRIC
t = ImageCms.buildTransform(src, dst, 'RGB', 'CMYK', renderingIntent=intent, flags=flags)
im = Image.new('RGB', (len(samples), 1)); im.putdata([tuple(s) for s in samples])
print(json.dumps([list(p) for p in t.apply(im).getdata()]))
`;
    const r = runPython(script, dir, o.intent, o.bpc ? '1' : '0', o.optimise ? '1' : '0');
    if (r.status !== 0) throw new Error(`lcms reference failed: ${r.stderr}`);
    return JSON.parse(r.stdout) as number[][];
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
