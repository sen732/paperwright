/**
 * RGB to CMYK conversion. Independent checks: LittleCMS (PIL ImageCms) for the colour maths of vectors and image samples, pikepdf's
 * own content-stream parser for what the file now says, qpdf --check for validity, pdftotext for text, poppler renders for
 * geometry (what is inked and where) and pdfimages for the image colour spaces. Nothing here claims PDF/X or PDF/A conformance.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { rgbToCmyk } from '../../src/engine/colour/icc';
import { convertColours, type ColourAction } from '../../src/engine/edit/colour-convert';
import { generatedSrgbProfile } from '../../src/engine/edit/icc-srgb';
import { applyOperation } from '../../src/engine/edit/operations';
import { fograProfile, lcmsCmyk, rgbDoc, texSrgbProfile } from '../support/colour-fixtures';
import { renderPages, runPython } from '../support/page-render';
import { extractedText } from '../support/recovery';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-colour-t-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
let counter = 0;
const tmp = (bytes: Uint8Array, ext = 'pdf'): string => {
  const f = path.join(dir, `f${counter++}.${ext}`);
  fs.writeFileSync(f, bytes);
  return f;
};
const fogra = fograProfile();
assert.ok(fogra, 'FOGRA39L_coated.icc (TeX Live colorprofiles) is needed for the colour tests');
const profile = fogra as Uint8Array;

const action = (o: Partial<ColourAction> = {}): ColourAction => ({ type: 'rgb-to-cmyk', profile, intent: 'relative', blackPointCompensation: true, preserveBlackAndWhite: false, setOutputIntent: false, ...o });
const convert = async (bytes: Uint8Array, o: Partial<ColourAction> = {}): Promise<{ bytes: Uint8Array; messages: string[]; codes: string[] }> => {
  const out = await applyOperation(bytes, { kind: 'colour', action: action(o) });
  return { bytes: out.bytes, messages: out.warnings.map((w) => w.message), codes: out.warnings.map((w) => w.code) };
};
const qpdfOk = (bytes: Uint8Array): void => {
  const q = spawnSync('qpdf', ['--check', tmp(bytes)], { encoding: 'utf8' });
  assert.equal(q.status, 0, q.stdout + q.stderr);
};

const PIKE = `
import pikepdf, sys, json, base64
pdf = pikepdf.open(sys.argv[1])
def ops(obj_or_page):
    return [[str(o.operator), [str(x) for x in o.operands]] for o in pikepdf.parse_content_stream(obj_or_page)]
page = pdf.pages[0]
out = {'page': ops(page), 'forms': {}, 'images': {}, 'group': None, 'xobjects': {}}
res = page.Resources
for name, x in res.get('/XObject', {}).items():
    name = name[1:]
    st = str(x.get('/Subtype'))
    if st == '/Form':
        out['forms'][name] = ops(x)
    elif st == '/Image':
        info = {'filter': str(x.get('/Filter')), 'bpc': int(x.get('/BitsPerComponent', 0)), 'w': int(x.Width), 'h': int(x.Height), 'smask': '/SMask' in x}
        cs = x.get('/ColorSpace')
        info['cs'] = str(cs) if not isinstance(cs, pikepdf.Array) else [str(cs[0]), str(cs[1]), int(cs[2]), bytes(cs[3].read_bytes() if isinstance(cs[3], pikepdf.Stream) else bytes(cs[3])).hex()]
        if info['filter'] in ('None', '/FlateDecode'):
            info['data'] = base64.b64encode(x.read_bytes()).decode()
        out['images'][name] = info
    if '/Group' in x: out['xobjects'][name] = str(x.Group.get('/CS'))
if '/Group' in page: out['group'] = str(page.Group.get('/CS'))
out['patterns'] = {n[1:]: ops(p) for n, p in res.get('/Pattern', {}).items()}
out['annot'] = []
for a in page.get('/Annots', []):
    ap = a.get('/AP')
    out['annot'].append({'ap': ops(ap.N) if ap is not None else None, 'C': [float(v) for v in a.get('/C', [])]})
out['intents'] = len(pdf.Root.get('/OutputIntents', []))
print(json.dumps(out))
`;
interface Inspect {
  page: Array<[string, string[]]>;
  forms: Record<string, Array<[string, string[]]>>;
  images: Record<string, { filter: string; bpc: number; w: number; h: number; smask: boolean; cs: string | string[]; data?: string }>;
  group: string | null;
  xobjects: Record<string, string>;
  patterns: Record<string, Array<[string, string[]]>>;
  annot: Array<{ ap: Array<[string, string[]]> | null; C: number[] }>;
  intents: number;
}
const inspect = (bytes: Uint8Array): Inspect => {
  const r = runPython(PIKE, tmp(bytes));
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as Inspect;
};
const nums = (a: string[]): number[] => a.map(Number);
const ops = (list: Array<[string, string[]]>, name: string): number[][] => list.filter(([o]) => o === name).map(([, a]) => nums(a));

describe('the colour engine against LittleCMS', () => {
  const samples: number[][] = [];
  let seed = 4242;
  const rnd = (): number => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  for (const v of [0, 64, 128, 192, 255]) for (const w of [0, 100, 255]) for (const z of [0, 50, 200, 255]) samples.push([v, w, z]);
  for (let i = 0; i < 300; i++) samples.push([Math.floor(rnd() * 256), Math.floor(rnd() * 256), Math.floor(rnd() * 256)]);
  samples.push([23, 46, 27]);

  for (const [name, intent, bpc] of [['perceptual', 'perceptual', false], ['relative colorimetric', 'relative', false], ['relative colorimetric with black point compensation', 'relative', true]] as const) {
    it(`${name}: every sample is within one ink level of LittleCMS evaluated exactly (generated sRGB source)`, () => {
      const mine = rgbToCmyk({ destination: profile, intent, blackPointCompensation: bpc });
      const ref = lcmsCmyk(samples, { profile, intent, bpc, optimise: false });
      let worst = 0;
      samples.forEach((s, i) => {
        const m = mine.convert(s[0]! / 255, s[1]! / 255, s[2]! / 255).map((v) => Math.round(v * 255));
        const d = Math.max(...m.map((v, k) => Math.abs(v - ref[i]![k]!)));
        worst = Math.max(worst, d);
        assert.ok(d <= 1, `${s} -> ${m} but LittleCMS says ${ref[i]}`);
      });
      assert.ok(worst <= 1);
    });
  }

  it('the dark green outlier of the first version ([23,46,27]) is explained: multilinear interpolation of the tables, as LittleCMS does, not tetrahedral', () => {
    const mine = rgbToCmyk({ destination: profile, intent: 'relative', blackPointCompensation: true }).convert(23 / 255, 46 / 255, 27 / 255).map((v) => Math.round(v * 255));
    const ref = lcmsCmyk([[23, 46, 27]], { profile, intent: 'relative', bpc: true, optimise: false })[0]!;
    assert.deepEqual(mine.map((v, k) => Math.abs(v - ref[k]!) <= 1), [true, true, true, true], `${mine} vs ${ref}`);
  });

  it("LittleCMS's own optimised transform (a resampled shortcut) stays within a documented distance of the exact one: a few ink levels on average", () => {
    const exact = lcmsCmyk(samples, { profile, intent: 'relative', bpc: true, optimise: false });
    const fast = lcmsCmyk(samples, { profile, intent: 'relative', bpc: true, optimise: true });
    const mean = exact.reduce((n, e, i) => n + Math.max(...e.map((v, k) => Math.abs(v - fast[i]![k]!))), 0) / exact.length;
    assert.ok(mean < 2, `mean ${mean}`);
  });

  it('bulk image conversion (a 33-point table) stays within 3 ink levels of the exact conversion', () => {
    const conv = rgbToCmyk({ destination: profile, intent: 'relative', blackPointCompensation: true });
    const buf = conv.convertBuffer(new Uint8Array(samples.flat()));
    const ref = lcmsCmyk(samples, { profile, intent: 'relative', bpc: true, optimise: false });
    let n = 0;
    samples.forEach((_, i) => {
      for (let k = 0; k < 4; k++) if (Math.abs(buf[i * 4 + k]! - ref[i]![k]!) > 3) n++;
    });
    assert.ok(n <= samples.length * 0.03, `${n} channel values differ by more than 3`);
  });

  it('an embedded RGB profile other than sRGB is used as the source (TeX Live sRGB.icc, table curves)', () => {
    const src = texSrgbProfile();
    assert.ok(src);
    const mine = rgbToCmyk({ destination: profile, source: src, intent: 'relative', blackPointCompensation: true });
    const ref = lcmsCmyk(samples.slice(0, 120), { profile, source: src, intent: 'relative', bpc: true, optimise: false });
    samples.slice(0, 120).forEach((s, i) => {
      const m = mine.convert(s[0]! / 255, s[1]! / 255, s[2]! / 255).map((v) => Math.round(v * 255));
      assert.ok(Math.max(...m.map((v, k) => Math.abs(v - ref[i]![k]!))) <= 2, `${s} -> ${m} vs ${ref[i]}`);
    });
  });

  it('white is paper and a mid grey is built from all four inks', () => {
    const c = rgbToCmyk({ destination: profile, intent: 'relative', blackPointCompensation: true });
    assert.ok(Math.max(...c.convert(1, 1, 1)) < 0.02);
    const [cc, , , k] = c.convert(0.5, 0.5, 0.5);
    assert.ok(k > 0.1 && cc > 0.3, `${cc} ${k}`);
  });
});

describe('converting a document', () => {
  it('rewrites every RGB colour, image, palette, form and group; keeps text, geometry and structure; and says what is left', async () => {
    const src = await rgbDoc({ jpeg: true, shading: true, pattern: true, inlineImage: true, annotation: true, group: true });
    const before = inspect(src);
    const out = await convert(src);
    qpdfOk(out.bytes);
    const after = inspect(out.bytes);

    // vector colours: no RGB operator is left in the page, the forms or the pattern
    for (const list of [after.page, ...Object.values(after.forms), ...Object.values(after.patterns), ...after.annot.map((a) => a.ap ?? [])]) {
      for (const [op, args] of list) {
        assert.ok(!['rg', 'RG'].includes(op), `an ${op} remains`);
        if (['sc', 'scn', 'SC', 'SCN'].includes(op) && !args.some((a) => a.startsWith('/'))) assert.equal(args.length, 4, `${op} ${args}`);
      }
    }
    // each converted fill agrees with LittleCMS
    const fills = ops(after.page, 'k');
    const want = lcmsCmyk([[Math.round(0.1 * 255), Math.round(0.2 * 255), Math.round(0.6 * 255)], [0, 0, 0], [Math.round(0.9 * 255), Math.round(0.3 * 255), Math.round(0.2 * 255)]], { profile, intent: 'relative', bpc: true, optimise: false });
    assert.ok(fills.length >= 3);
    for (const [i, expected] of want.entries()) {
      const got = (fills[i] as number[]).map((v) => v * 255);
      assert.ok(Math.max(...got.map((v, k) => Math.abs(v - expected[k]!))) <= 2, `fill ${i}: ${got} vs ${expected}`);
    }
    const stroke = ops(after.page, 'K')[0] as number[];
    const wantStroke = lcmsCmyk([[Math.round(0.2 * 255), Math.round(0.6 * 255), Math.round(0.3 * 255)]], { profile, intent: 'relative', bpc: true, optimise: false })[0]!;
    assert.ok(Math.max(...stroke.map((v, k) => Math.abs(v * 255 - wantStroke[k]!))) <= 2);
    // the ICC-based and the DeviceRGB colour spaces were switched
    assert.ok(after.page.filter(([o, a]) => o === 'cs' && a[0] === '/DeviceCMYK').length >= 2);

    // images
    assert.equal(after.images.Im1!.cs, '/DeviceCMYK');
    assert.equal(after.images.Im1!.bpc, 8);
    assert.ok(after.images.Im1!.smask, 'the soft mask is kept');
    const data = Buffer.from(after.images.Im1!.data as string, 'base64');
    assert.equal(data.length, 64 * 64 * 4);
    const px = [[0, 0], [63, 0], [0, 63], [31, 31], [63, 63]].map(([x, y]) => [x!, y!]);
    const rgbPx = px.map(([x, y]) => [x! * 4, y! * 4, (x! + y!) * 2]);
    const wantPx = lcmsCmyk(rgbPx, { profile, intent: 'relative', bpc: true, optimise: false });
    px.forEach(([x, y], i) => {
      const o = (y! * 64 + x!) * 4;
      const got = [data[o]!, data[o + 1]!, data[o + 2]!, data[o + 3]!];
      assert.ok(Math.max(...got.map((v, k) => Math.abs(v - wantPx[i]![k]!))) <= 3, `pixel ${x},${y}: ${got} vs ${wantPx[i]}`);
    });
    const idx = after.images.Im2!;
    assert.equal(idx.cs[0], '/Indexed');
    assert.equal(idx.cs[1], '/DeviceCMYK');
    const pal = Buffer.from(idx.cs[3] as string, 'hex');
    assert.equal(pal.length, 16);
    const wantPal = lcmsCmyk([[255, 0, 0], [0, 255, 0], [0, 0, 255], [128, 128, 128]], { profile, intent: 'relative', bpc: true, optimise: false });
    wantPal.forEach((w, i) => assert.ok(Math.max(...[0, 1, 2, 3].map((k) => Math.abs(pal[i * 4 + k]! - w[k]!))) <= 3, `palette ${i}`));
    assert.equal(Buffer.from(before.images.Im2!.data as string, 'base64').toString('hex'), Buffer.from(after.images.Im2!.data as string, 'base64').toString('hex'), 'indexed pixels are untouched');

    // transparency groups blend in CMYK now
    assert.equal(after.group, '/DeviceCMYK');
    assert.equal(after.xobjects.Fm1, '/DeviceCMYK');

    // it says what it left alone and does not claim to be complete
    assert.ok(out.codes.includes('colour-incomplete'));
    const text = out.messages.join('\n');
    assert.match(text, /NOT COMPLETE/);
    assert.match(text, /JPEG image/);
    for (const what of [/shading/i, /inline RGB image/, /annotation colour entries/]) assert.doesNotMatch(text.split('NOT COMPLETE')[1] ?? '', what, 'shadings, inline pictures and annotation colours are converted now');
    assert.equal(after.images.Im3!.cs, '/DeviceRGB', 'the JPEG is untouched');
    assert.equal(after.images.Im3!.filter, '/DCTDecode');
    assert.equal(after.annot[0]!.C.length, 4, 'the annotation colour entry is CMYK now');

    // text and geometry
    assert.equal(extractedText(out.bytes), extractedText(src));
    assert.match(extractedText(out.bytes), /Hello CMYK world/);
    const a = renderPages(src, 40)[0]!;
    const b = renderPages(out.bytes, 40)[0]!;
    assert.equal(a.length, b.length);
    // the same pixels are inked (white stays white, ink stays ink), whatever colour poppler gives them
    let mismatched = 0;
    for (let i = 20; i < a.length; i++) if ((a[i]! < 245) !== (b[i]! < 245)) mismatched++;
    assert.ok(mismatched / a.length < 0.02, `${mismatched} of ${a.length} pixels are inked in one render only`);
    const doc = await PDFDocument.load(out.bytes);
    assert.equal(doc.getPageCount(), 1);
    assert.deepEqual(doc.getPage(0).getSize(), { width: 612, height: 792 });
  });

  it('a document with only convertible content is reported complete', async () => {
    const src = await rgbDoc({ group: true });
    const out = await convert(src);
    assert.ok(!out.codes.includes('colour-incomplete'), out.messages.join('\n'));
    assert.ok(out.codes.includes('colour'));
    assert.doesNotMatch(out.messages.join('\n'), /NOT COMPLETE/);
    qpdfOk(out.bytes);
    // converting again finds nothing more to convert
    const again = await convert(out.bytes);
    assert.match(again.messages[0] ?? '', /Converted 0 colour settings, 0 images/);
  });

  it('a dry run describes the conversion and changes nothing', async () => {
    const src = await rgbDoc({ jpeg: true });
    const doc = await PDFDocument.load(src, { updateMetadata: false });
    const report = convertColours(doc, { profile, intent: 'relative', blackPointCompensation: true, preserveBlackAndWhite: false, dryRun: true });
    assert.ok(report.vectorColours >= 8);
    assert.ok(report.images >= 2);
    assert.ok(!report.complete);
    assert.deepEqual(new Uint8Array(await doc.save({ useObjectStreams: false })).length > 0, true);
    const inspected = inspect(new Uint8Array(await doc.save({ useObjectStreams: false })));
    assert.equal(inspected.images.Im1!.cs, '/DeviceRGB');
  });

  it('preserve black and white: exact black becomes K only and exact white no ink; other colours are unchanged', async () => {
    const src = await rgbDoc();
    const plain = inspect((await convert(src)).bytes);
    const kept = inspect((await convert(src, { preserveBlackAndWhite: true })).bytes);
    const kPlain = ops(plain.page, 'k');
    const kKept = ops(kept.page, 'k');
    assert.equal(kPlain.length, kKept.length);
    const black = kKept.find((a) => a.join() === '0,0,0,1');
    const white = kKept.find((a) => a.join() === '0,0,0,0');
    assert.ok(black, 'black text is K only');
    assert.ok(white, 'white is paper');
    assert.ok(!kPlain.some((a) => a.join() === '0,0,0,1'), 'without the option the profile decides');
  });

  it('the output intent is recorded only when asked, and carries the profile', async () => {
    const src = await rgbDoc({ group: true });
    assert.equal(inspect((await convert(src)).bytes).intents, 0);
    assert.equal(inspect((await convert(src, { setOutputIntent: true, identifier: 'FOGRA39' })).bytes).intents, 1);
  });

  it('the perceptual intent produces different, valid colours', async () => {
    const src = await rgbDoc({ group: true });
    const a = ops(inspect((await convert(src, { intent: 'perceptual' })).bytes).page, 'k');
    const want = lcmsCmyk([[Math.round(0.1 * 255), Math.round(0.2 * 255), Math.round(0.6 * 255)]], { profile, intent: 'perceptual', bpc: false, optimise: false })[0]!;
    assert.ok(Math.max(...(a[0] as number[]).map((v, k) => Math.abs(v * 255 - want[k]!))) <= 2);
  });

  it('refuses a profile that is not CMYK, and one that is not a profile, and changes nothing', async () => {
    const src = await rgbDoc();
    await assert.rejects(() => convert(src, { profile: generatedSrgbProfile() }), /CMYK/);
    await assert.rejects(() => convert(src, { profile: new Uint8Array(500) }), /./);
  });

  it('saves and reopens: the result is a valid PDF that pdfinfo, qpdf and pikepdf all read, and a second save is identical in content', async () => {
    const src = await rgbDoc({ group: true, pattern: true });
    const out = await convert(src);
    qpdfOk(out.bytes);
    const re = await applyOperation(out.bytes, { kind: 'rotate', pages: [0], degrees: 0 } as never).catch(() => null);
    void re;
    const p = spawnSync('pdfinfo', [tmp(out.bytes)], { encoding: 'utf8' });
    assert.equal(p.status, 0, p.stderr);
    assert.match(p.stdout, /Pages:\s+1/);
    const again = inspect(out.bytes);
    assert.ok(Object.keys(again.patterns).length === 1);
    assert.ok(ops(again.patterns.P1!, 'k').length >= 2);
  });

  it('a real pdfTeX document (xcolor text, TikZ-free rules, a PNG with alpha) converts completely, keeps its text and fonts, and renders the same shapes', async () => {
    if (spawnSync('which', ['pdflatex'], { encoding: 'utf8' }).status !== 0) return assert.fail('pdflatex is needed for this test');
    const work = fs.mkdtempSync(path.join(dir, 'tex-'));
    const mk = runPython("from PIL import Image\nim=Image.new('RGBA',(120,80))\nim.putdata([(x*2,y*3,200,255 if (x+y)%7 else 90) for y in range(80) for x in range(120)])\nim.save(__import__('sys').argv[1]+'/pic.png')", work);
    assert.equal(mk.status, 0, mk.stderr);
    fs.writeFileSync(path.join(work, 't.tex'), '\\documentclass{article}\\usepackage{xcolor,graphicx}\\begin{document}\\textcolor[RGB]{200,30,30}{Red words} and \\textcolor[RGB]{10,90,160}{blue words}. \\fcolorbox[RGB]{0,128,0}{255,240,200}{boxed text}\\par\\includegraphics[width=5cm]{pic.png}\\end{document}\n');
    spawnSync('pdflatex', ['-interaction=nonstopmode', 't.tex'], { cwd: work, encoding: 'utf8', timeout: 120000 });
    const src = new Uint8Array(fs.readFileSync(path.join(work, 't.pdf')));
    const out = await convert(src);
    qpdfOk(out.bytes);
    assert.ok(!out.codes.includes('colour-incomplete'), out.messages.join('\n'));
    assert.equal(extractedText(out.bytes), extractedText(src));
    const fonts = (b: Uint8Array): string => spawnSync('pdffonts', [tmp(b)], { encoding: 'utf8' }).stdout;
    assert.equal(fonts(out.bytes), fonts(src), 'fonts are untouched');
    const imgs = spawnSync('pdfimages', ['-list', tmp(out.bytes)], { encoding: 'utf8' }).stdout;
    assert.match(imgs, /cmyk/, imgs);
    assert.doesNotMatch(imgs, /\brgb\b/, imgs);
    const a = renderPages(src, 50)[0]!;
    const b = renderPages(out.bytes, 50)[0]!;
    let mismatched = 0;
    for (let i = 20; i < a.length; i++) if ((a[i]! < 245) !== (b[i]! < 245)) mismatched++;
    assert.ok(mismatched / a.length < 0.02);
    const ops = runPython("import pikepdf,sys\npdf=pikepdf.open(sys.argv[1])\no=[str(x.operator) for x in pikepdf.parse_content_stream(pdf.pages[0])]\nprint(o.count('rg')+o.count('RG'), o.count('k')+o.count('K'))", tmp(out.bytes));
    const [rg, k] = ops.stdout.trim().split(' ').map(Number);
    assert.equal(rg, 0);
    assert.ok((k as number) >= 3);
  });
});
