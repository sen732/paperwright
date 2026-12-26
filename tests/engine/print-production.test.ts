/**
 * Preflight and print production. Independent checks: pikepdf (boxes, output intents, ICC bytes), pdfinfo -box, qpdf --check,
 * poppler renders (the page's own content must be pixel-identical inside the enlarged page; marks must be drawn outside the bleed),
 * and real PDF/X files from pdfTeX's pdfx package (they must draw no errors from the checks). No PDF/X validator exists here, so
 * no test claims conformance, and the tests assert that Paperwright says it does not.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { parseIcc, preflightDocument, type PreflightProfile, type PreflightReport } from '../../src/engine/edit/preflight';
import { applyOperation } from '../../src/engine/edit/operations';
import type { PrintAction } from '../../src/engine/edit/print';
import { fograProfile, pdfxLatex, printDoc, srgbProfile, type PrintOptions } from '../support/print-fixtures';
import { differingPixels, renderPages, runPython } from '../support/page-render';
import { buildCorpus } from '../support/corpus';
import { officeTaggedPdf } from '../support/office-tagged';
import { extractedText } from '../support/recovery';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-print-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
let counter = 0;
const tmp = (bytes: Uint8Array): string => {
  const f = path.join(dir, `f${counter++}.pdf`);
  fs.writeFileSync(f, bytes);
  return f;
};
const qpdfOk = (bytes: Uint8Array): void => {
  const q = spawnSync('qpdf', ['--check', tmp(bytes)], { encoding: 'utf8' });
  assert.equal(q.status, 0, q.stdout + q.stderr);
};
const pf = async (bytes: Uint8Array, profile: PreflightProfile = 'print', extra: { minImageDpi?: number; maxInkPercent?: number } = {}): Promise<PreflightReport> =>
  preflightDocument(await PDFDocument.load(bytes, { updateMetadata: false }), bytes, { profile, ...extra });
const codes = (r: PreflightReport): string[] => r.findings.map((f) => f.code);
const sev = (r: PreflightReport, code: string): string | undefined => r.findings.find((f) => f.code === code)?.severity;
const run = async (bytes: Uint8Array, action: PrintAction): Promise<{ bytes: Uint8Array; messages: string[] }> => {
  const out = await applyOperation(bytes, { kind: 'print', action });
  return { bytes: out.bytes, messages: out.warnings.map((w) => w.message) };
};

const BOXES = `
import pikepdf, sys, json
pdf = pikepdf.open(sys.argv[1])
def box(p, k):
    v = p.get(k)
    return [float(x) for x in v] if v is not None else None
print(json.dumps([{k: box(p, k) for k in ['/MediaBox','/CropBox','/TrimBox','/BleedBox','/ArtBox']} for p in pdf.pages]))
`;
type Boxes = Array<Record<string, number[] | null>>;
const boxesOf = (bytes: Uint8Array): Boxes => {
  const r = runPython(BOXES, tmp(bytes));
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as Boxes;
};
const near = (a: number[] | null | undefined, b: number[]): void => {
  assert.ok(a, `expected ${JSON.stringify(b)}, box missing`);
  a.forEach((v, i) => assert.ok(Math.abs(v - (b[i] as number)) < 0.01, `${JSON.stringify(a)} vs ${JSON.stringify(b)}`));
};

describe('preflight: what is found', () => {
  it('lists every print problem with severity, page and a fix where one exists', async () => {
    const bytes = await printDoc({ rgb: true, spot: true, iccRgb: true, transparency: true, overprint: true, thinLine: true, lowResImage: true, richInk: true, title: null, javascript: true });
    const r = await pf(bytes, 'print');
    const expect: Array<[string, string]> = [
      ['rgb-colour', 'warning'], ['spot-colours', 'info'], ['transparency', 'info'], ['overprint', 'info'], ['hairlines', 'warning'],
      ['image-resolution-low', 'error'], ['ink-coverage', 'warning'], ['font-not-embedded', 'error'], ['no-output-intent', 'warning'],
      ['no-trim-box', 'warning'], ['javascript', 'warning'], ['trapped-unset', 'info'],
    ];
    for (const [code, severity] of expect) assert.equal(sev(r, code), severity, `${code}: ${codes(r).join(', ')}`);
    assert.equal(r.findings.find((f) => f.code === 'no-trim-box')?.page, 0);
    assert.equal(r.findings.find((f) => f.code === 'no-trim-box')?.fix, 'boxes');
    assert.equal(r.findings.find((f) => f.code === 'no-output-intent')?.fix, 'output-intent');
    assert.deepEqual(r.inventory.spotColours.map((s) => s.name), ['PANTONE 485 C']);
    assert.ok(r.inventory.colourFamilies.some((c) => c.family === 'ICCBased-RGB'));
    assert.equal(r.inventory.images.belowMinimum, 2);
    assert.equal(r.inventory.maxInkPercent, 361, 'the picture with 230/255 in every channel is 361 % ink');
    assert.equal(r.inventory.hairlines, 2);
    assert.equal(r.inventory.fonts[0]?.embedded, false);
    assert.match(r.statement, /not a PDF\/X or PDF\/A conformance result/);
  });

  it('the same file is judged more strictly for PDF/X-1a, and the transparency rule depends on the profile', async () => {
    const bytes = await printDoc({ rgb: true, iccRgb: true, transparency: true });
    const print = await pf(bytes, 'print');
    const x1a = await pf(bytes, 'pdfx1a');
    const x4 = await pf(bytes, 'pdfx4');
    assert.equal(sev(print, 'rgb-colour'), 'warning');
    assert.equal(sev(x1a, 'rgb-colour'), 'error');
    assert.equal(sev(x1a, 'colour-not-allowed'), 'error');
    assert.equal(sev(x1a, 'transparency'), 'error');
    assert.equal(sev(x4, 'transparency'), 'info');
    assert.equal(sev(x4, 'rgb-colour'), 'info');
    assert.equal(sev(x1a, 'no-pdfx-identification'), 'warning');
    assert.match(x1a.notes.join(' '), /more requirements than the ones checked/);
  });

  it('page boxes: missing trim, boxes that do not nest, small bleed, sizes', async () => {
    const none = await pf(await printDoc({}), 'print');
    assert.equal(sev(none, 'no-trim-box'), 'warning');
    assert.equal(sev(await pf(await printDoc({}), 'pdfx3'), 'no-trim-box'), 'error');
    const outside = await pf(await printDoc({ trim: [-10, 0, 612, 792] }), 'print');
    assert.equal(sev(outside, 'trim-outside-media'), 'error');
    const notInBleed = await pf(await printDoc({ trim: [10, 10, 600, 780], bleed: [20, 20, 590, 770] }), 'print');
    assert.equal(sev(notInBleed, 'trim-outside-bleed'), 'error');
    const small = await pf(await printDoc({ trim: [10, 10, 602, 782], bleed: [7, 7, 605, 785] }), 'print');
    const hit = small.findings.find((f) => f.code === 'bleed-small');
    assert.ok(hit);
    assert.match(hit.message, /1\.06 mm/);
    assert.deepEqual(small.pages[0]?.bleedAmounts, { left: 3, bottom: 3, right: 3, top: 3 });
    const fine = await pf(await printDoc({ trim: [20, 20, 592, 772], bleed: [8, 8, 604, 784] }), 'print');
    assert.ok(!codes(fine).includes('bleed-small'), 'a 12-point bleed is enough');
    const noBleed = await pf(await printDoc({ trim: [20, 20, 592, 772] }), 'print');
    assert.equal(sev(noBleed, 'no-bleed-box'), 'warning');
    assert.equal(noBleed.findings.find((f) => f.code === 'no-bleed-box')?.fix, 'bleed');
  });

  it('output intents: missing, and a real profile read correctly', async () => {
    const fogra = fograProfile();
    assert.ok(fogra, 'TeX Live colour profiles are installed');
    const p = parseIcc(fogra, 'test', 4);
    assert.equal(p.valid, true);
    assert.equal(p.space, 'CMYK');
    assert.equal(p.profileClass, 'output');
    assert.match(p.description, /FOGRA39/);
    assert.equal(parseIcc(fogra, 'test', 3).valid, false, 'a CMYK profile does not satisfy N=3');
    assert.equal(parseIcc(new Uint8Array(200), 'test').valid, false);
    const srgb = srgbProfile();
    assert.ok(srgb);
    assert.equal(parseIcc(srgb, 'test').space, 'RGB');
  });

  it('real PDF/X files from pdfTeX draw no errors from these checks, only their own claim', async () => {
    for (const [v, profile] of [['x-1a', 'pdfx1a'], ['x-3', 'pdfx3'], ['x-4', 'pdfx4']] as const) {
      const bytes = pdfxLatex(v);
      assert.ok(bytes, `pdflatex with pdfx produced ${v}`);
      const r = await pf(bytes, profile);
      assert.deepEqual(r.findings.filter((f) => f.severity !== 'info').map((f) => `${f.code}: ${f.message}`), [], v);
      assert.match(r.claimsPdfX ?? '', /PDF\/X/);
      assert.ok(r.findings.some((f) => f.code === 'claims-pdfx' && /own claim/.test(f.message)));
      assert.equal(r.inventory.outputIntents[0]?.subtype, 'GTS_PDFX');
      assert.equal(r.inventory.outputIntents[0]?.profile?.valid, true);
      assert.equal(r.inventory.fonts.every((f) => f.embedded && f.subset), true);
      assert.deepEqual(r.inventory.colourFamilies.map((c) => c.family).filter((f) => f.includes('RGB')), []);
      // the independent view of the same facts
      const info = spawnSync('pdffonts', [tmp(bytes)], { encoding: 'utf8' }).stdout;
      assert.match(info, /yes\s+yes/);
    }
  });

  it('long documents and several pages: locations are per page', async () => {
    const r = await pf(await printDoc({ pages: 3, rgb: true }), 'print');
    const rgb = r.findings.find((f) => f.code === 'rgb-colour');
    assert.equal(rgb?.page, 0);
    assert.match(rgb?.message ?? '', /pages 1, 2, 3/);
    assert.equal(r.pageCount, 3);
  });
});

describe('preflight: documents from other producers', () => {
  it('reads every document of the corpus, a LibreOffice export and the print fixtures without failing, with an honest inventory', async () => {
    const docs: Array<[string, Uint8Array]> = buildCorpus().map((d) => [d.name, d.bytes]);
    const office = officeTaggedPdf();
    if (office) docs.push(['libreoffice', office]);
    assert.ok(docs.length >= 5);
    for (const [name, bytes] of docs) {
      for (const profile of ['print', 'pdfx1a'] as const) {
        const r = await pf(bytes, profile);
        assert.ok(r.pageCount >= 1, name);
        assert.match(r.statement, /not a PDF\/X or PDF\/A/, name);
        assert.ok(r.pages.every((g) => g.media.x1 > g.media.x0), name);
        // text is drawn on every page of these documents, so at least one font is found, and each is classified
        assert.ok(r.inventory.fonts.length >= 1 || name.includes('scan') || name.includes('image'), `${name}: fonts`);
        assert.equal(r.inventory.fonts.every((f) => typeof f.embedded === 'boolean'), true);
      }
    }
    // the independent pdffonts agrees on which fonts are not embedded: ours (fonts actually used) are among its (fonts listed)
    for (const [name, bytes] of docs) {
      const theirs = new Set(
        spawnSync('pdffonts', [tmp(bytes)], { encoding: 'utf8' }).stdout.split('\n').slice(2).filter((l) => l.trim() !== '').filter((l) => l.trim().split(/\s+/).at(-5) === 'no').map((l) => l.trim().split(/\s+/)[0] as string),
      );
      const mine = (await pf(bytes)).inventory.fonts.filter((f) => !f.embedded).map((f) => f.name);
      for (const f of mine) assert.ok(theirs.has(f), `${name}: ${f} is not embedded according to pdffonts either (${[...theirs].join(', ')})`);
      if (theirs.size === 0) assert.deepEqual(mine, [], name);
    }
  });
});

describe('print production: boxes and bleed', () => {
  it('sets boxes, checked with pikepdf and pdfinfo; refuses boxes that do not nest', async () => {
    const src = await printDoc({ pages: 2 });
    const out = await run(src, { type: 'set-boxes', pages: 'all', boxes: { trim: { x0: 20, y0: 20, x1: 592, y1: 772 }, bleed: { x0: 11.34, y0: 11.34, x1: 600.66, y1: 780.66 } } });
    qpdfOk(out.bytes);
    for (const b of boxesOf(out.bytes)) {
      near(b['/TrimBox'], [20, 20, 592, 772]);
      near(b['/BleedBox'], [11.34, 11.34, 600.66, 780.66]);
      near(b['/MediaBox'], [0, 0, 612, 792]);
    }
    const info = spawnSync('pdfinfo', ['-box', '-f', '1', '-l', '1', tmp(out.bytes)], { encoding: 'utf8' }).stdout;
    assert.match(info, /TrimBox:\s+20\.00\s+20\.00\s+592\.00\s+772\.00/);
    assert.match(info, /BleedBox:\s+11\.34\s+11\.34\s+600\.66\s+780\.66/);
    const after = await pf(out.bytes, 'pdfx3');
    assert.ok(!codes(after).includes('no-trim-box'));
    assert.equal(extractedText(out.bytes), extractedText(src));
    const a = renderPages(src, 40);
    const b = renderPages(out.bytes, 40);
    a.forEach((x, i) => assert.equal(differingPixels(x, b[i] as Buffer), 0, 'boxes alone do not change the look'));
    await assert.rejects(run(src, { type: 'set-boxes', pages: [0], boxes: { trim: { x0: -5, y0: 0, x1: 600, y1: 780 } } }), /outside its MediaBox/);
    await assert.rejects(run(out.bytes, { type: 'set-boxes', pages: [0], boxes: { trim: { x0: 5, y0: 5, x1: 600, y1: 780 } } }), /not be inside its BleedBox/);
    await assert.rejects(run(src, { type: 'set-boxes', pages: [0], boxes: { media: null } }), /cannot be removed/);
    await assert.rejects(run(src, { type: 'set-boxes', pages: [0], boxes: { trim: { x0: 0, y0: 0, x1: 1, y1: 1 } } }), /not a usable rectangle/);
    await assert.rejects(run(src, { type: 'set-boxes', pages: [5], boxes: { trim: { x0: 0, y0: 0, x1: 100, y1: 100 } } }), /does not exist/);
    // removing a box
    const removed = await run(out.bytes, { type: 'set-boxes', pages: [0], boxes: { art: null, bleed: null } });
    assert.equal(boxesOf(removed.bytes)[0]?.['/BleedBox'], null);
    assert.ok(boxesOf(removed.bytes)[1]?.['/BleedBox'], 'only the chosen page changed');
  });

  it('bleed as boxes only: refused when the page has no room, accepted when it has', async () => {
    const src = await printDoc({});
    await assert.rejects(run(src, { type: 'set-bleed', pages: 'all', amount: 9, mode: 'boxes' }), /no room for a 9 pt bleed/);
    const roomy = await printDoc({ media: [0, 0, 640, 820], trim: [14, 14, 626, 806] });
    const out = await run(roomy, { type: 'set-bleed', pages: 'all', amount: 9, mode: 'boxes' });
    near(boxesOf(out.bytes)[0]?.['/BleedBox'], [5, 5, 635, 815]);
    assert.ok(out.messages.some((m) => /artwork was not changed/.test(m)));
    qpdfOk(out.bytes);
    await assert.rejects(run(src, { type: 'set-bleed', pages: 'all', amount: 0, mode: 'boxes' }), /more than 0/);
  });

  it('bleed by enlarging the page: the original content stays exactly where it was (poppler, pixel by pixel)', async () => {
    const src = await printDoc({ rgb: true });
    const out = await run(src, { type: 'set-bleed', pages: 'all', amount: 9, mode: 'enlarge' });
    qpdfOk(out.bytes);
    const b = boxesOf(out.bytes)[0] as Record<string, number[]>;
    near(b['/MediaBox'], [-9, -9, 621, 801]);
    near(b['/TrimBox'], [0, 0, 612, 792]);
    near(b['/BleedBox'], [-9, -9, 621, 801]);
    assert.ok(out.messages.some((m) => /nothing there|margin is empty|extend backgrounds/i.test(m)));
    assert.equal(extractedText(out.bytes), extractedText(src));
    // render both at 72 dpi; the new page is 18 pt larger each way: the old page appears at offset (9, 9) from the left/top
    const dpi = 72;
    const crop = runPython(
      `import sys, subprocess, tempfile, os\nfrom PIL import Image, ImageChops\nd = tempfile.mkdtemp()\nfor n, f in (('a', sys.argv[1]), ('b', sys.argv[2])):\n    subprocess.run(['pdftoppm', '-r', '${dpi}', '-png', f, os.path.join(d, n)], check=True)\na = Image.open(os.path.join(d, 'a-1.png')).convert('RGB')\nb = Image.open(os.path.join(d, 'b-1.png')).convert('RGB')\nprint(a.size, b.size)\ninner = b.crop((9, 9, 9 + a.size[0], 9 + a.size[1]))\ndiff = ImageChops.difference(a, inner)\nprint(diff.getbbox())\nprint(max(max(p) for p in diff.getdata()))\n`,
      tmp(src),
      tmp(out.bytes),
    );
    assert.equal(crop.status, 0, crop.stderr);
    const lines = crop.stdout.trim().split('\n');
    assert.equal(lines[1], 'None', 'the original content is pixel-identical inside the enlarged page');
  });
});

describe('print production: printer marks', () => {
  it('adds trim and registration marks and colour bars outside the bleed; nothing inside the trim changes', async () => {
    const src = await printDoc({ rgb: true, trim: [36, 36, 576, 756], bleed: [27, 27, 585, 765] });
    const out = await run(src, { type: 'add-marks', pages: 'all', trimMarks: true, registration: true, colourBars: true, colour: 'registration' });
    qpdfOk(out.bytes);
    const b = boxesOf(out.bytes)[0] as Record<string, number[]>;
    near(b['/TrimBox'], [36, 36, 576, 756]);
    near(b['/BleedBox'], [27, 27, 585, 765]);
    const media = b['/MediaBox'] as number[];
    assert.ok((media[0] as number) < 0 || (media[0] as number) <= 36 - 27, 'room was made');
    assert.ok((media[2] as number) >= 576 + 3 + 18 && (media[3] as number) >= 756 + 3 + 18);
    assert.equal(extractedText(out.bytes), extractedText(src));
    // the registration colour is a Separation /All with a working tint transform (independent reader)
    const sep = runPython(`import pikepdf,sys\npdf=pikepdf.open(sys.argv[1])\np=pdf.pages[0]\ncs=p.Resources.ColorSpace.PWReg\nprint(cs[0],cs[1],cs[2]); print(cs[3].read_bytes())`, tmp(out.bytes));
    assert.match(sep.stdout, /\/Separation \/All \/DeviceCMYK/);
    assert.match(sep.stdout, /dup dup dup/);
    // render: the area inside the bleed is pixel-identical to the original; marks were drawn outside it
    const check = runPython(
      `import sys, subprocess, tempfile, os\nfrom PIL import Image, ImageChops\nd = tempfile.mkdtemp()\nfor n, f in (('a', sys.argv[1]), ('b', sys.argv[2])):\n    subprocess.run(['pdftoppm', '-r', '72', '-png', f, os.path.join(d, n)], check=True)\na = Image.open(os.path.join(d, 'a-1.png')).convert('L')\nb = Image.open(os.path.join(d, 'b-1.png')).convert('L')\nmx0, mtop = float(sys.argv[3]), float(sys.argv[4])\n# bleed area in pdf points: x 27..585, y 27..765\ndef px(img_top, x0, y1, x1, y0):\n    return (round(x0), round(img_top - y1), round(x1), round(img_top - y0))\nboxA = px(792, 27, 765, 585, 27)\nboxB = px(mtop, 27 - mx0, 765, 585 - mx0, 27)\nboxB = (boxB[0], boxB[1], boxB[2], boxB[3])\nca = a.crop(boxA)\ncb = b.crop(boxB)\nprint(a.size, b.size)\nprint(ImageChops.difference(ca, cb).getbbox())\nmarks = ImageChops.difference(b, Image.new('L', b.size, 255))\nprint(marks.getbbox())\nout = Image.new('L', b.size, 255)\nout.paste(b)\nout.paste(255, (boxB[0], boxB[1], boxB[2], boxB[3]))\nprint(ImageChops.difference(out, Image.new('L', b.size, 255)).getbbox())\n`,
      tmp(src),
      tmp(out.bytes),
      String(media[0]),
      String(media[3]),
    );
    assert.equal(check.status, 0, check.stderr);
    const lines = check.stdout.trim().split('\n');
    assert.equal(lines[1], 'None', 'the area inside the bleed is pixel-identical');
    assert.notEqual(lines[3], 'None', 'marks were drawn outside the bleed');
    // marks are artifacts: wrapped in /Artifact BMC … EMC, and the page content is wrapped in q … Q
    const contents = runPython(`import pikepdf,sys\npdf=pikepdf.open(sys.argv[1])\np=pdf.pages[0]\nc=p.Contents\nprint(len(c)); print(c[0].read_bytes()); print(c[len(c)-1].read_bytes()[:60])`, tmp(out.bytes));
    assert.match(contents.stdout, /b'q\\n'/);
    assert.match(contents.stdout, /\\nQ\\n\/Artifact BMC/);
    assert.match(contents.stdout, /Artifact BMC/);
  });

  it('black marks need no special colour; marks work on a page whose bleed is bigger than the offset', async () => {
    const src = await printDoc({ trim: [40, 40, 572, 752], bleed: [20, 20, 592, 772] });
    const out = await run(src, { type: 'add-marks', pages: [0], trimMarks: true, registration: false, colourBars: false, colour: 'black', offset: 6, length: 12 });
    qpdfOk(out.bytes);
    const r = runPython(`import pikepdf,sys\npdf=pikepdf.open(sys.argv[1])\np=pdf.pages[0]\nprint('PWReg' in p.Resources.get('/ColorSpace', {}))`, tmp(out.bytes));
    assert.equal(r.stdout.trim(), 'False');
    // marks begin more than 3 pt beyond the bleed: the least margin is 20 + 3 + 12 around the trim
    const m = boxesOf(out.bytes)[0]?.['/MediaBox'] as number[];
    assert.ok((m[0] as number) <= 40 - 20 - 3 - 12 + 0.01);
  });

  it('refuses nonsense and keeps tags valid on a tagged document', async () => {
    const src = await printDoc({});
    await assert.rejects(run(src, { type: 'add-marks', pages: 'all', trimMarks: false, registration: false, colourBars: false, colour: 'black' }), /at least one kind/);
    await assert.rejects(run(src, { type: 'add-marks', pages: 'all', trimMarks: true, registration: false, colourBars: false, colour: 'black', offset: 500 }), /0–72 points/);
    const { taggedDoc } = await import('../support/accessibility-fixtures');
    const tagged = await taggedDoc({ field: 'Name' });
    const out = await run(tagged.bytes, { type: 'add-marks', pages: 'all', trimMarks: true, registration: true, colourBars: false, colour: 'registration' });
    qpdfOk(out.bytes);
    const { inspectAccessibility } = await import('../../src/engine/edit/accessibility');
    const r = inspectAccessibility(await PDFDocument.load(out.bytes, { updateMetadata: false }));
    assert.equal(r.tagged, true);
    assert.deepEqual(r.issues.filter((i) => i.severity === 'error').map((i) => i.code), [], 'the marks are artifacts, so no untagged content appears');
  });
});

describe('print production: output intent and trapping', () => {
  it('records the printing condition with the supplied profile, byte for byte, and preflight sees it', async () => {
    const fogra = fograProfile() as Uint8Array;
    const src = await printDoc({ cmyk: true, trim: [20, 20, 592, 772] });
    assert.equal(codes(await pf(src, 'pdfx3')).includes('no-output-intent'), true);
    const out = await run(src, { type: 'set-output-intent', standard: 'GTS_PDFX', profile: fogra, identifier: 'FOGRA39', info: 'Coated FOGRA39 (ISO 12647-2:2004)', registry: 'http://www.color.org' });
    qpdfOk(out.bytes);
    assert.match(out.messages.join(' '), /not marked as PDF\/X/);
    const read = runPython(`import pikepdf,sys,hashlib,json\npdf=pikepdf.open(sys.argv[1])\noi=pdf.Root.OutputIntents[0]\nprint(json.dumps({'S':str(oi.S),'id':str(oi.OutputConditionIdentifier),'N':int(oi.DestOutputProfile.N),'sha':hashlib.sha256(oi.DestOutputProfile.read_bytes()).hexdigest(),'x':str(pdf.docinfo.get('/GTS_PDFXVersion'))}))`, tmp(out.bytes));
    const got = JSON.parse(read.stdout) as { S: string; id: string; N: number; sha: string; x: string };
    assert.equal(got.S, '/GTS_PDFX');
    assert.equal(got.id, 'FOGRA39');
    assert.equal(got.N, 4);
    const { createHash } = await import('node:crypto');
    assert.equal(got.sha, createHash('sha256').update(fogra).digest('hex'), 'the profile in the file is the one supplied');
    assert.equal(got.x, 'None', 'no PDF/X identification was written');
    const r = await pf(out.bytes, 'pdfx3');
    assert.ok(!codes(r).includes('no-output-intent') && !codes(r).includes('no-pdfx-intent'));
    assert.equal(r.inventory.outputIntents[0]?.profile?.valid, true);
    assert.equal(r.claimsPdfX, null);
    assert.equal(extractedText(out.bytes), extractedText(src));
    // replacing the intent of the same kind does not stack them
    const again = await run(out.bytes, { type: 'set-output-intent', standard: 'GTS_PDFX', profile: fogra, identifier: 'FOGRA39 again' });
    assert.equal((await pf(again.bytes)).inventory.outputIntents.length, 1);
    const removed = await run(again.bytes, { type: 'remove-output-intents' });
    assert.equal((await pf(removed.bytes)).inventory.outputIntents.length, 0);
    await assert.rejects(run(src, { type: 'remove-output-intents' }), /no output intents/);
  });

  it('refuses a file that is not an ICC profile, a missing identifier, and a profile of the wrong kind', async () => {
    const src = await printDoc({});
    await assert.rejects(run(src, { type: 'set-output-intent', standard: 'GTS_PDFX', profile: new Uint8Array(500).fill(7), identifier: 'x' }), /not a usable ICC profile/);
    await assert.rejects(run(src, { type: 'set-output-intent', standard: 'GTS_PDFX', profile: fograProfile() as Uint8Array, identifier: '  ' }), /identifier/);
    const srgb = srgbProfile() as Uint8Array;
    const ok = await run(src, { type: 'set-output-intent', standard: 'GTS_PDFA1', profile: srgb, identifier: 'sRGB IEC61966-2.1' });
    assert.equal((await pf(ok.bytes)).inventory.outputIntents[0]?.subtype, 'GTS_PDFA1');
  });

  it('sets Trapped, which preflight then accepts', async () => {
    const src = await printDoc({});
    assert.equal(sev(await pf(src, 'pdfx3'), 'trapped-unset'), 'error');
    const out = await run(src, { type: 'set-trapped', value: 'False' });
    assert.equal(spawnSync('pdfinfo', [tmp(out.bytes)], { encoding: 'utf8' }).stdout.includes('Trapped'), false, 'pdfinfo does not print it; read it directly');
    assert.equal(runPython(`import pikepdf,sys\npdf=pikepdf.open(sys.argv[1])\nprint(pdf.docinfo.get('/Trapped'))`, tmp(out.bytes)).stdout.trim(), '/False');
    assert.ok(!codes(await pf(out.bytes, 'pdfx3')).includes('trapped-unset'));
    await assert.rejects(run(src, { type: 'set-trapped', value: 'Maybe' as never }), /True, False or Unknown/);
  });
});

describe('print production: preparing for PDF/X', () => {
  const prepare = async (bytes: Uint8Array, options: { title?: string; trapped?: 'True' | 'False' } = {}): Promise<{ bytes: Uint8Array; messages: string[] }> => {
    const out = await applyOperation(bytes, { kind: 'prepare-pdfx', ...options });
    return { bytes: out.bytes, messages: out.warnings.map((w) => w.message) };
  };

  it('fills in what is missing, looks the same, and never identifies the file as PDF/X', async () => {
    const src = await printDoc({ pages: 2, rgb: true, title: null, javascript: true, crop: [10, 20, 600, 780], bleed: [0, 0, 590, 792] });
    const before = codes(await pf(src, 'pdfx4'));
    const handled = ['no-title', 'trapped-unset', 'no-trim-box', 'no-file-id', 'javascript'];
    for (const c of handled) assert.ok(before.includes(c), c);
    await assert.rejects(prepare(src), /needs a document title/);
    const out = await prepare(src, { title: 'Spring leaflet é' });
    qpdfOk(out.bytes);
    const after = await pf(out.bytes, 'pdfx4');
    for (const c of handled) assert.ok(!codes(after).includes(c), c);
    assert.ok(codes(after).includes('no-output-intent') && codes(after).includes('rgb-colour'), 'decisions stay with the person');
    assert.equal(after.claimsPdfX, null);
    assert.ok(codes(after).includes('no-pdfx-identification'));
    const read = runPython(
      `import pikepdf,sys,json\npdf=pikepdf.open(sys.argv[1])\nm=pdf.open_metadata()\nprint(json.dumps({'title':str(pdf.docinfo['/Title']),'xmp':m.get('dc:title'),'trapped':str(pdf.docinfo['/Trapped']),'trims':[[float(x) for x in p.TrimBox] for p in pdf.pages],'x':'/GTS_PDFXVersion' in pdf.docinfo,'names':'/JavaScript' in pdf.Root.get('/Names',{})}))`,
      tmp(out.bytes),
    );
    assert.equal(read.status, 0, read.stderr);
    assert.deepEqual(JSON.parse(read.stdout), { title: 'Spring leaflet é', xmp: 'Spring leaflet é', trapped: '/False', trims: [[10, 20, 590, 780], [10, 20, 590, 780]], x: false, names: false });
    assert.doesNotMatch(out.messages.join(' '), /PDF\/A/);
    assert.equal(extractedText(out.bytes), extractedText(src));
    const a = renderPages(src, 50);
    const b = renderPages(out.bytes, 50);
    assert.equal(a.length, 2);
    a.forEach((p, i) => assert.equal(differingPixels(p, b[i] as typeof p), 0));
  });

  it('keeps a title, trapped flag and page boxes that are there', async () => {
    const src = await printDoc({ title: 'Mine', trapped: 'True', trim: [20, 20, 592, 772] });
    const out = await prepare(src, { title: 'Other', trapped: 'False' });
    const doc = await PDFDocument.load(out.bytes, { updateMetadata: false });
    assert.equal(doc.getTitle(), 'Mine');
    assert.equal(runPython(`import pikepdf,sys\npdf=pikepdf.open(sys.argv[1])\nprint(pdf.docinfo['/Trapped'],[int(x) for x in pdf.pages[0].TrimBox])`, tmp(out.bytes)).stdout.trim(), '/True [20, 20, 592, 772]');
  });
});
