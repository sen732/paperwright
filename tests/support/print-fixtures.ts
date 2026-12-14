/**
 * Print-production fixtures. `printDoc` is written with pdf-lib so each print problem can be switched on separately;
 * `pdfxLatex` is a real file from pdfTeX's pdfx package (an output intent with the FOGRA39 profile, embedded subset fonts,
 * the producer's own identification), used to show the checks do not complain about a file made by a print-aware producer.
 * `fograProfile` and `srgbProfile` return real ICC profiles (from the TeX Live colour profiles and from lcms).
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PDFDocument, PDFName, PDFString, StandardFonts } from 'pdf-lib';

const N = PDFName.of;

export interface PrintOptions {
  /** [x0,y0,x1,y1] boxes (points). */
  media?: [number, number, number, number];
  trim?: [number, number, number, number];
  bleed?: [number, number, number, number];
  crop?: [number, number, number, number];
  art?: [number, number, number, number];
  rgb?: boolean;
  cmyk?: boolean;
  spot?: boolean;
  iccRgb?: boolean;
  transparency?: boolean;
  overprint?: boolean;
  thinLine?: boolean;
  lowResImage?: boolean;
  richInk?: boolean;
  unembeddedFont?: boolean;
  title?: string | null;
  trapped?: 'True' | 'False' | 'Unknown' | null;
  pages?: number;
  outputIntent?: boolean;
  javascript?: boolean;
  version13?: boolean;
}

export const fograProfile = (): Uint8Array | null => {
  const r = spawnSync('kpsewhich', ['FOGRA39L_coated.icc'], { encoding: 'utf8' });
  const p = (r.stdout ?? '').trim(); // no kpsewhich (no TeX, e.g. Windows): no profile
  return r.status === 0 && p && fs.existsSync(p) ? new Uint8Array(fs.readFileSync(p)) : null;
};

let srgb: Uint8Array | null | undefined;
export const srgbProfile = (): Uint8Array | null => {
  if (srgb !== undefined) return srgb;
  const r = spawnSync('python3', ['-I', '-c', "from PIL import ImageCms;import sys;sys.stdout.buffer.write(ImageCms.ImageCmsProfile(ImageCms.createProfile('sRGB')).tobytes())"]);
  return (srgb = r.status === 0 && r.stdout.length > 200 ? new Uint8Array(r.stdout) : null);
};

export async function printDoc(o: PrintOptions = {}): Promise<Uint8Array> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const ctx = doc.context;
  const font = doc.embedStandardFont(StandardFonts.Helvetica);
  const n = o.pages ?? 1;
  const rgbImage = ctx.register(ctx.flateStream(new Uint8Array(100 * 100 * 3).map((_, i) => (i * 7) % 256), { Type: 'XObject', Subtype: 'Image', Width: 100, Height: 100, ColorSpace: 'DeviceRGB', BitsPerComponent: 8 }));
  const hiImage = ctx.register(ctx.flateStream(new Uint8Array(800 * 800 * 3).map((_, i) => (i * 11) % 256), { Type: 'XObject', Subtype: 'Image', Width: 800, Height: 800, ColorSpace: 'DeviceRGB', BitsPerComponent: 8 }));
  const inkImage = ctx.register(ctx.flateStream(new Uint8Array(40 * 40 * 4).fill(230), { Type: 'XObject', Subtype: 'Image', Width: 40, Height: 40, ColorSpace: 'DeviceCMYK', BitsPerComponent: 8 }));
  const profile = o.iccRgb ? srgbProfile() : null;
  for (let i = 0; i < n; i++) {
    const page = doc.addPage([612, 792]);
    if (o.media) page.setMediaBox(o.media[0], o.media[1], o.media[2] - o.media[0], o.media[3] - o.media[1]);
    const setBox = (name: string, v?: [number, number, number, number]): void => {
      if (v) page.node.set(N(name), ctx.obj(v));
    };
    setBox('CropBox', o.crop);
    setBox('TrimBox', o.trim);
    setBox('BleedBox', o.bleed);
    setBox('ArtBox', o.art);
    const res: Record<string, unknown> = {
      Font: { F1: o.unembeddedFont === false ? font.ref : font.ref },
      XObject: { Hi: hiImage, Lo: rgbImage, Ink: inkImage },
      ExtGState: { GsT: { Type: 'ExtGState', ca: 0.5, BM: N('Multiply') }, GsO: { Type: 'ExtGState', OP: true, op: true, OPM: 1 } },
      ColorSpace: {
        Spot: [N('Separation'), N('PANTONE 485 C'), N('DeviceCMYK'), ctx.register(ctx.obj({ FunctionType: 2, Domain: [0, 1], C0: [0, 0, 0, 0], C1: [0, 0.95, 1, 0], N: 1 }))],
        ...(profile ? { Icc: [N('ICCBased'), ctx.register(ctx.flateStream(profile, { N: 3 }))] } : {}),
      },
    };
    page.node.set(N('Resources'), ctx.obj(res as never));
    let c = '';
    c += 'BT /F1 14 Tf 72 700 Td (Print production sample) Tj ET\n';
    c += 'q 100 0 0 100 72 560 cm /Hi Do Q\n';
    if (o.cmyk !== false) c += '0 0.8 0.9 0.1 k 72 400 100 50 re f\n';
    if (o.rgb) c += '0.2 0.4 0.9 rg 200 400 100 50 re f\n';
    if (o.spot) c += '/Spot cs 0.8 scn 330 400 100 50 re f\n';
    if (o.iccRgb) c += '/Icc cs 0.1 0.5 0.3 sc 72 330 100 50 re f\n';
    if (o.transparency) c += 'q /GsT gs 0 0 0 1 k 100 380 200 40 re f Q\n';
    if (o.overprint) c += 'q /GsO gs 1 0 0 0 k 72 280 60 30 re f Q\n';
    if (o.thinLine) c += '0.1 w 72 250 m 300 250 l S 0 w 72 240 m 300 240 l S\n';
    if (o.lowResImage) c += 'q 144 0 0 144 300 560 cm /Lo Do Q\n';
    if (o.richInk) c += 'q 40 0 0 40 450 560 cm /Ink Do Q\n0.9 0.8 0.7 0.9 k 72 200 50 20 re f\n';
    page.node.set(N('Contents'), ctx.register(ctx.flateStream(c)));
  }
  if (o.title !== null) doc.setTitle(o.title ?? 'Print sample');
  if (o.trapped) doc.context.lookup(doc.context.trailerInfo.Info as never) instanceof Object && (ctx.lookup(ctx.trailerInfo.Info as never) as never as { set(k: PDFName, v: PDFName): void }).set(N('Trapped'), N(o.trapped));
  if (o.javascript) doc.catalog.set(N('Names'), ctx.obj({ JavaScript: { Names: [PDFString.of('x'), ctx.obj({ S: N('JavaScript'), JS: PDFString.of('app.alert(1)') })] } }));
  const bytes = await doc.save({ useObjectStreams: false });
  if (o.version13) return new Uint8Array(Buffer.from(Buffer.from(bytes).toString('latin1').replace(/^%PDF-1\.\d/, '%PDF-1.7'), 'latin1'));
  return bytes;
}

const pdfxCache = new Map<string, Uint8Array | null>();
/** A real PDF/X file from pdfTeX's pdfx package; null when pdflatex or the package is missing. */
export function pdfxLatex(variant: 'x-1a' | 'x-3' | 'x-4'): Uint8Array | null {
  if (pdfxCache.has(variant)) return pdfxCache.get(variant) ?? null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-pdfx-'));
  fs.writeFileSync(path.join(dir, 'doc.xmpdata'), '\\Title{Print test}\n\\Author{Kelvin}\n\\Keywords{test}\n\\Subject{test}\n');
  fs.writeFileSync(path.join(dir, 'doc.tex'), `\\documentclass{article}\n\\usepackage[${variant}]{pdfx}\n\\usepackage{xcolor}\n\\begin{document}\nHello \\textcolor[cmyk]{1,0,0,0}{cyan text} and normal.\n\\end{document}\n`);
  const r = spawnSync('pdflatex', ['-interaction=nonstopmode', 'doc.tex'], { cwd: dir, encoding: 'utf8', timeout: 120000 });
  const out = path.join(dir, 'doc.pdf');
  const bytes = r.status === 0 && fs.existsSync(out) ? new Uint8Array(fs.readFileSync(out)) : null;
  fs.rmSync(dir, { recursive: true, force: true });
  pdfxCache.set(variant, bytes);
  return bytes;
}
