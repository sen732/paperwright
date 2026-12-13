/** Pages that use transparency in each of the ways the flattener handles, and the independent renderer that supplies its pictures. */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PDFDict, PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import { flattenJobs, inspectTransparency, type FlattenRaster } from '../../src/engine/edit';
import { applyOperation } from '../../src/engine/edit/operations';

const enc = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'latin1'));

/**
 * Page 1: opaque body text; a 40 % red rectangle over a blue one and over body text; a rotated 30 % text over a green bar;
 * a 50 % wide stroke; a picture with a soft mask over a yellow bar; a Multiply rectangle; a drawing group (form) whose inside is
 * translucent; and a luminosity soft mask on a gradient-less rectangle. Page 2: opaque only. Page 3: a translucent mark inherited
 * from a page tree that holds the resources.
 */
export async function transparencyDoc(): Promise<Uint8Array> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const ctx = doc.context;
  const font = doc.embedStandardFont(StandardFonts.Helvetica);
  // a soft-masked picture: opaque orange pixels, mask = left-to-right ramp
  const rgb = new Uint8Array(32 * 32 * 3);
  const ramp = new Uint8Array(32 * 32);
  for (let i = 0; i < 32 * 32; i++) {
    rgb.set([240, 120, 20], i * 3);
    ramp[i] = Math.round(((i % 32) / 31) * 255);
  }
  const mask = ctx.register(ctx.flateStream(ramp, { Type: 'XObject', Subtype: 'Image', Width: 32, Height: 32, ColorSpace: 'DeviceGray', BitsPerComponent: 8 }));
  const image = ctx.register(ctx.flateStream(rgb, { Type: 'XObject', Subtype: 'Image', Width: 32, Height: 32, ColorSpace: 'DeviceRGB', BitsPerComponent: 8, SMask: mask }));
  // a drawing group with translucent content
  const group = ctx.register(
    ctx.flateStream(enc('/GS30 gs 0.8 0 0.8 rg 0 0 80 60 re f'), { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 80, 60], Group: { S: 'Transparency' }, Resources: { ExtGState: { GS30: { Type: 'ExtGState', ca: 0.3 } } } }),
  );
  // a luminosity soft mask: a mid-grey rectangle
  const maskForm = ctx.register(ctx.flateStream(enc('0.5 g 250 40 80 60 re f'), { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 400, 400], Group: { S: 'Transparency', CS: 'DeviceGray' } }));
  const resources = ctx.obj({
    Font: { F1: font.ref },
    XObject: { Im1: image, Grp: group },
    ExtGState: {
      A40: { Type: 'ExtGState', ca: 0.4, CA: 0.4 },
      A30: { Type: 'ExtGState', ca: 0.3 },
      S50: { Type: 'ExtGState', CA: 0.5, LW: 1 },
      MUL: { Type: 'ExtGState', BM: 'Multiply' },
      SM: { Type: 'ExtGState', SMask: { Type: 'Mask', S: 'Luminosity', G: maskForm } },
      NOSM: { Type: 'ExtGState', SMask: 'None' },
    },
  }) as PDFDict;
  const page1 = [
    'BT /F1 14 Tf 20 360 Td (Opaque body text one) Tj ET',
    'q 0 0 1 rg 40 250 120 80 re f Q',
    'q /A40 gs 1 0 0 rg 100 280 140 70 re f Q',
    'q 0 0.6 0 rg 20 150 200 40 re f Q',
    'q /A30 gs 0 0 0 rg 0.9239 0.3827 -0.3827 0.9239 40 140 cm BT /F1 40 Tf 0 0 Td (CONFIDENTIAL) Tj ET Q',
    'q /S50 gs 8 w 0.5 0 0.5 RG 20 110 m 380 120 l S Q',
    'q 1 0.9 0 rg 250 150 130 40 re f Q',
    'q 100 0 0 40 260 150 cm /Im1 Do Q',
    'q 0.2 0.7 0.9 rg 20 40 100 50 re f /MUL gs 1 0.3 0.3 rg 60 50 100 50 re f Q',
    'q 1 0 0 1 280 300 cm /Grp Do Q',
    'q /SM gs 0.1 0.2 0.8 rg 240 30 100 80 re f /NOSM gs Q',
    'BT /F1 14 Tf 20 20 Td (Opaque body text two) Tj ET',
  ].join('\n');
  const mk = (content: string): void => {
    const page = doc.addPage([400, 400]);
    page.node.set(PDFName.of('Contents'), ctx.register(ctx.flateStream(enc(content))));
    page.node.set(PDFName.of('Resources'), resources);
    page.node.set(PDFName.of('Group'), ctx.obj({ S: 'Transparency', CS: 'DeviceRGB' }));
  };
  mk(page1);
  mk('BT /F1 14 Tf 20 360 Td (Page two has nothing translucent) Tj ET\nq 0 0.5 1 rg 20 20 100 100 re f Q');
  mk('BT /F1 14 Tf 20 360 Td (Page three) Tj ET\nq /A40 gs 0.9 0.1 0.1 rg 50 100 200 200 re f Q');
  return doc.save({ useObjectStreams: false });
}

/** A page whose drawing instructions restore a state that was never saved: it must be refused, not guessed at. */
export async function unbalancedDoc(): Promise<Uint8Array> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const ctx = doc.context;
  const page = doc.addPage([200, 200]);
  page.node.set(PDFName.of('Contents'), ctx.register(ctx.flateStream(enc('/A40 gs 1 0 0 rg 20 20 100 100 re f Q Q'))));
  page.node.set(PDFName.of('Resources'), ctx.obj({ ExtGState: { A40: { Type: 'ExtGState', ca: 0.4 } } }));
  return doc.save({ useObjectStreams: false });
}

/** Renders a one-page PDF with poppler into device RGB. */
export function poppler(bytes: Uint8Array, dpi: number): { width: number; height: number; rgb: Uint8Array } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-flat-'));
  try {
    const file = path.join(dir, 'a.pdf');
    fs.writeFileSync(file, bytes);
    const r = spawnSync('pdftoppm', ['-r', String(dpi), '-f', '1', '-l', '1', '-singlefile', file, path.join(dir, 'out')]);
    if (r.status !== 0) throw new Error(String(r.stderr));
    return parsePpm(fs.readFileSync(path.join(dir, 'out.ppm')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function parsePpm(buf: Buffer): { width: number; height: number; rgb: Uint8Array } {
  const m = /^P6\s+(\d+)\s+(\d+)\s+255\s/.exec(buf.subarray(0, 30).toString('latin1'));
  if (!m) throw new Error('not a PPM');
  const header = (m[0] as string).length;
  return { width: Number(m[1]), height: Number(m[2]), rgb: new Uint8Array(buf.subarray(header)) };
}

/** Plans the flattening, has poppler draw each region, and applies it. */
export async function flattenWithPoppler(bytes: Uint8Array, pages: number[] | null, dpi: number): Promise<{ bytes: Uint8Array; messages: string[]; rasters: FlattenRaster[]; regions: number }> {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const report = inspectTransparency(doc, { pages, dpi });
  const jobs = await flattenJobs(doc, report);
  const rasters = jobs.map((j) => {
    const r = poppler(j.bytes, j.dpi);
    return { id: j.id, width: r.width, height: r.height, rgb: r.rgb };
  });
  const out = await applyOperation(bytes, { kind: 'flatten-transparency', pages, dpi, rasters });
  return { bytes: out.bytes, messages: out.warnings.map((w) => w.message), rasters, regions: jobs.length };
}

/** Everything a page's resources can reach that paints transparently, found with pikepdf (independent of the engine's own scan). */
export const PIKEPDF_TRANSPARENCY = `
import pikepdf, sys
pdf = pikepdf.open(sys.argv[1])
found = []
seen = set()
def num(v):
    try: return float(v)
    except Exception: return None
def walk(res, where, depth=0):
    if res is None or depth > 8: return
    gs = res.get('/ExtGState')
    if gs is not None:
        for k in gs.keys():
            d = gs[k]
            for key in ('/ca', '/CA'):
                if key in d and num(d[key]) is not None and num(d[key]) < 1: found.append((where, 'alpha', str(k)))
            if '/SMask' in d and str(d['/SMask']) != '/None': found.append((where, 'smask', str(k)))
            if '/BM' in d:
                bm = d['/BM']
                name = str(bm[0]) if isinstance(bm, pikepdf.Array) else str(bm)
                if name not in ('/Normal', '/Compatible'): found.append((where, 'blend', str(k)))
    xo = res.get('/XObject')
    if xo is not None:
        for k in xo.keys():
            x = xo[k]
            if x.objgen in seen and x.objgen != (0, 0): continue
            seen.add(x.objgen)
            if x.get('/Subtype') == '/Image' and ('/SMask' in x or int(x.get('/SMaskInData', 0)) > 0): found.append((where, 'image-smask', str(k)))
            if x.get('/Subtype') == '/Form': walk(x.get('/Resources'), where + str(k), depth + 1)
for i, page in enumerate(pdf.pages):
    walk(page.get('/Resources'), 'page%d' % (i + 1))
    g = page.get('/Group')
    if g is not None and str(g.get('/S')) == '/Transparency': found.append(('page%d' % (i + 1), 'page-group', ''))
print(repr(found))
`;

/** One page of a document drawn by poppler at the given resolution, as device RGB. */
export function renderPage(bytes: Uint8Array, page: number, dpi: number): { width: number; height: number; rgb: Uint8Array } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-flat-r-'));
  try {
    const file = path.join(dir, 'a.pdf');
    fs.writeFileSync(file, bytes);
    const r = spawnSync('pdftoppm', ['-r', String(dpi), '-f', String(page), '-l', String(page), '-singlefile', file, path.join(dir, 'out')]);
    if (r.status !== 0) throw new Error(String(r.stderr));
    return parsePpm(fs.readFileSync(path.join(dir, 'out.ppm')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Both pictures are softened with a 3 × 3 average and then compared pixel by pixel: share of pixels that differ by more than
 * `tolerance`, largest difference, and the mean difference. Where an edge falls inside a pixel is not content (poppler draws a
 * vector edge differently when the picture it is drawing starts at another offset, and no flattener can match that), but missing,
 * moved, recoloured or blended-differently content is. (A whole pixel of edge shift between black and white softens to about 85 of 255, so
 * the tolerance is 100: any content that is wrong is far beyond it.)
 */
export function compare(a: { width: number; height: number; rgb: Uint8Array }, b: { width: number; height: number; rgb: Uint8Array }, tolerance: number): { share: number; max: number; mean: number } {
  if (a.width !== b.width || a.height !== b.height) throw new Error(`sizes differ: ${a.width}x${a.height} vs ${b.width}x${b.height}`);
  const w = a.width;
  const h = a.height;
  const soften = (p: { rgb: Uint8Array }): Float32Array => {
    const out = new Float32Array(w * h * 3);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        for (let c = 0; c < 3; c++) {
          let sum = 0;
          let n = 0;
          for (let dy = -1; dy <= 1; dy++) {
            const yy = y + dy;
            if (yy < 0 || yy >= h) continue;
            for (let dx = -1; dx <= 1; dx++) {
              const xx = x + dx;
              if (xx < 0 || xx >= w) continue;
              sum += p.rgb[(yy * w + xx) * 3 + c]!;
              n++;
            }
          }
          out[(y * w + x) * 3 + c] = sum / n;
        }
      }
    }
    return out;
  };
  const sa = soften(a);
  const sb = soften(b);
  let bad = 0;
  let max = 0;
  let total = 0;
  for (let i = 0; i < sa.length; i += 3) {
    const d = Math.max(Math.abs(sa[i]! - sb[i]!), Math.abs(sa[i + 1]! - sb[i + 1]!), Math.abs(sa[i + 2]! - sb[i + 2]!));
    total += d;
    if (d > tolerance) bad++;
    max = Math.max(max, d);
  }
  return { share: bad / (w * h), max, mean: total / (w * h) };
}
