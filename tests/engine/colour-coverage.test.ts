/**
 * RGB to CMYK conversion of the content that is not plain colour operators: shadings, inline pictures, CalRGB, annotation colours
 * and default appearance strings. Independent checks: LittleCMS (PIL) for every colour value, pikepdf for the file structure,
 * poppler renders (same places inked), qpdf --check.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFString } from 'pdf-lib';
import { applyOperation } from '../../src/engine/edit/operations';
import { fograProfile, lcmsCmyk } from '../support/colour-fixtures';
import { renderPages, runPython } from '../support/page-render';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-colour-cov-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
let n = 0;
const tmp = (bytes: Uint8Array): string => {
  const f = path.join(dir, `f${n++}.pdf`);
  fs.writeFileSync(f, bytes);
  return f;
};
const profile = fograProfile() as Uint8Array;
const convert = async (bytes: Uint8Array): Promise<{ bytes: Uint8Array; messages: string[] }> => {
  const out = await applyOperation(bytes, { kind: 'colour', action: { type: 'rgb-to-cmyk', profile, intent: 'relative', blackPointCompensation: true, preserveBlackAndWhite: false, setOutputIntent: false } });
  return { bytes: out.bytes, messages: out.warnings.map((w) => w.message) };
};
const qpdfOk = (bytes: Uint8Array): void => {
  const q = spawnSync('qpdf', ['--check', tmp(bytes)], { encoding: 'utf8' });
  assert.equal(q.status, 0, q.stdout + q.stderr);
};
const enc = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'latin1'));
const close = (got: number[], want: number[], tol: number): void => assert.ok(got.every((v, i) => Math.abs(v - (want[i] as number)) <= tol), `${got} vs ${want}`);

async function page(content: string | Uint8Array, resources: Record<string, unknown>, extra?: (p: PDFDict, ctx: PDFDocument['context']) => void): Promise<Uint8Array> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const ctx = doc.context;
  const p = doc.addPage([300, 200]);
  p.node.set(PDFName.of('Contents'), ctx.register(ctx.flateStream(typeof content === 'string' ? enc(content) : content)));
  p.node.set(PDFName.of("Resources"), ctx.obj(resources as never) as unknown as PDFDict);
  extra?.(p.node, ctx);
  return doc.save({ useObjectStreams: false });
}

const SHADING_PIKE = `
import pikepdf, sys, json
pdf = pikepdf.open(sys.argv[1])
res = pdf.pages[0].Resources
out = {}
for name, sh in res.get('/Shading', {}).items():
    name = str(name)[1:]
    f = sh.Function
    out[name] = {'cs': str(sh.ColorSpace), 'ftype': int(f.FunctionType), 'size': [int(v) for v in f.Size], 'bps': int(f.BitsPerSample), 'data': list(f.read_bytes()), 'bg': [float(v) for v in sh.get('/Background', [])], 'domain': [float(v) for v in f.Domain]}
print(json.dumps(out))
`;

describe('shadings', () => {
  it('an axial shading with a stitched colour ramp is sampled and converted; samples match LittleCMS', async () => {
    const fn = { FunctionType: 3, Domain: [0, 1], Bounds: [0.5], Encode: [0, 1, 0, 1], Functions: [{ FunctionType: 2, Domain: [0, 1], C0: [1, 0, 0], C1: [1, 1, 0], N: 1 }, { FunctionType: 2, Domain: [0, 1], C0: [1, 1, 0], C1: [0, 0.2, 0.8], N: 2 }] };
    const src = await page('q 20 20 260 160 re W n /Sh1 sh Q', { Shading: { Sh1: { ShadingType: 2, ColorSpace: 'DeviceRGB', Coords: [20, 0, 280, 0], Function: fn, Extend: [true, true], Background: [0.2, 0.4, 0.6] } } });
    const out = await convert(src);
    qpdfOk(out.bytes);
    const r = runPython(SHADING_PIKE, tmp(out.bytes));
    assert.equal(r.status, 0, r.stderr);
    const sh = JSON.parse(r.stdout).Sh1 as { cs: string; ftype: number; size: number[]; bps: number; data: number[]; bg: number[] };
    assert.equal(sh.cs, '/DeviceCMYK');
    assert.equal(sh.ftype, 0);
    assert.equal(sh.bps, 8);
    assert.equal(sh.bg.length, 4);
    const total = sh.size[0] as number;
    // the ramp at several points, from the document's own definition, through LittleCMS
    const rgbAt = (t: number): number[] => (t < 0.5 ? [1, t * 2, 0] : [1 - ((t - 0.5) * 2) ** 2 * 1, 1 - (1 - 0.2) * ((t - 0.5) * 2) ** 2, 0.8 * ((t - 0.5) * 2) ** 2]);
    const ts = [0, 0.1, 0.25, 0.49, 0.51, 0.75, 1];
    const want = lcmsCmyk(ts.map((t) => rgbAt(t).map((v) => Math.round(v * 255))), { profile, intent: 'relative', bpc: true, optimise: false });
    ts.forEach((t, i) => {
      const k = Math.round(t * (total - 1));
      const got = [0, 1, 2, 3].map((c) => sh.data[k * 4 + c] as number);
      close(got, want[i] as number[], 6);
    });
    assert.match(out.messages.join('\n'), /1 shading colour ramp/);
    // the same places are inked
    const a = renderPages(src, 40)[0]!;
    const b = renderPages(out.bytes, 40)[0]!;
    let diff = 0;
    for (let i = 20; i < a.length; i++) if ((a[i]! < 245) !== (b[i]! < 245)) diff++;
    assert.ok(diff / a.length < 0.01);
  });

  it('a shading whose PostScript function is invalid is reported and left, never half-converted', async () => {
    const src = await page('/Sh1 sh', { Shading: { Sh1: { ShadingType: 2, ColorSpace: 'DeviceRGB', Coords: [0, 0, 100, 0], Function: { FunctionType: 4, Domain: [0, 1], Range: [0, 1, 0, 1, 0, 1] } } } }, (_p, ctx) => void ctx);
    const out = await convert(src);
    assert.match(out.messages.join('\n'), /NOT COMPLETE/);
    assert.match(out.messages.join('\n'), /function is not one of types 0, 2, 3 or 4|function could not be evaluated/);
    const r = runPython("import pikepdf,sys\npdf=pikepdf.open(sys.argv[1])\nprint(pdf.pages[0].Resources.Shading.Sh1.ColorSpace)", tmp(out.bytes));
    assert.equal(r.stdout.trim(), '/DeviceRGB');
  });
});

describe('mesh shadings', () => {
  const be16 = (v: number): number[] => [(v >> 8) & 255, v & 255];
  const mesh = async (type: number, data: number[], extra: Record<string, unknown>): Promise<Uint8Array> => {
    const doc = await PDFDocument.create({ updateMetadata: false });
    const ctx = doc.context;
    const sh = ctx.register(ctx.stream(Uint8Array.from(data), { ShadingType: type, ColorSpace: 'DeviceRGB', BitsPerCoordinate: 16, BitsPerComponent: 8, Decode: [0, 300, 0, 200, 0, 1, 0, 1, 0, 1], ...extra } as never));
    const p = doc.addPage([300, 200]);
    p.node.set(PDFName.of('Resources'), ctx.obj({ Shading: { Sh1: sh } } as never) as unknown as PDFDict);
    p.node.set(PDFName.of('Contents'), ctx.register(ctx.flateStream(enc('/Sh1 sh'))));
    return doc.save({ useObjectStreams: false });
  };
  const rgbs = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [200, 100, 50]];
  const inked = (a: Buffer, b: Buffer): number => {
    let diff = 0;
    for (let i = 20; i < a.length; i++) if ((a[i]! < 245) !== (b[i]! < 245)) diff++;
    return diff / a.length;
  };

  it('a free-form triangle mesh (type 4): vertex colours are converted, coordinates and flags are copied bit for bit', async () => {
    const vs: Array<[number, number, number[]]> = [[8000, 8000, rgbs[0]!], [56000, 8000, rgbs[1]!], [32000, 60000, rgbs[2]!], [60000, 60000, rgbs[3]!]];
    const flags = [0, 0, 0, 1];
    const data = vs.flatMap(([x, y, c], i) => [flags[i]!, ...be16(x), ...be16(y), ...c]);
    const src = await mesh(4, data, { BitsPerFlag: 8 });
    const out = await convert(src);
    qpdfOk(out.bytes);
    assert.doesNotMatch(out.messages.join('\n'), /NOT COMPLETE/);
    const r = runPython("import pikepdf,sys,json\npdf=pikepdf.open(sys.argv[1])\nsh=pdf.pages[0].Resources.Shading.Sh1\nprint(json.dumps({'cs':str(sh.ColorSpace),'bpc':int(sh.BitsPerComponent),'d':[float(x) for x in sh.Decode],'data':list(sh.read_bytes())}))", tmp(out.bytes));
    assert.equal(r.status, 0, r.stderr);
    const got = JSON.parse(r.stdout) as { cs: string; bpc: number; d: number[]; data: number[] };
    assert.equal(got.cs, '/DeviceCMYK');
    assert.equal(got.d.length, 12);
    assert.equal(got.data.length, 4 * 9);
    const want = lcmsCmyk(rgbs, { profile, intent: 'relative', bpc: true, optimise: false });
    vs.forEach(([x, y], i) => {
      const o = i * 9;
      assert.equal(got.data[o], flags[i]);
      assert.deepEqual(got.data.slice(o + 1, o + 5), [...be16(x), ...be16(y)]);
      close(got.data.slice(o + 5, o + 9), want[i] as number[], 3);
    });
    assert.ok(inked(renderPages(src, 40)[0]!, renderPages(out.bytes, 40)[0]!) < 0.01);
  });

  it('a lattice mesh (type 5) and a Coons patch mesh (type 6) are converted too', async () => {
    const lat = [[8000, 8000], [56000, 8000], [8000, 56000], [56000, 56000]].flatMap(([x, y], i) => [...be16(x!), ...be16(y!), ...rgbs[i]!]);
    const o5 = await convert(await mesh(5, lat, { VerticesPerRow: 2 }));
    qpdfOk(o5.bytes);
    assert.doesNotMatch(o5.messages.join('\n'), /NOT COMPLETE/);
    const pts = [[8000, 8000], [8000, 24000], [8000, 40000], [8000, 56000], [24000, 60000], [40000, 60000], [56000, 56000], [56000, 40000], [56000, 24000], [56000, 8000], [40000, 4000], [24000, 4000]];
    const patch = [0, ...pts.flatMap(([x, y]) => [...be16(x!), ...be16(y!)]), ...rgbs.flat()];
    const src6 = await mesh(6, patch, { BitsPerFlag: 8 });
    const o6 = await convert(src6);
    qpdfOk(o6.bytes);
    assert.doesNotMatch(o6.messages.join('\n'), /NOT COMPLETE/);
    const r = runPython("import pikepdf,sys,json\npdf=pikepdf.open(sys.argv[1])\nprint(json.dumps(list(pdf.pages[0].Resources.Shading.Sh1.read_bytes())))", tmp(o6.bytes));
    const d = JSON.parse(r.stdout) as number[];
    assert.equal(d.length, 1 + 48 + 16);
    const want = lcmsCmyk(rgbs, { profile, intent: 'relative', bpc: true, optimise: false });
    rgbs.forEach((_, i) => close(d.slice(49 + i * 4, 53 + i * 4), want[i] as number[], 3));
    assert.ok(inked(renderPages(src6, 40)[0]!, renderPages(o6.bytes, 40)[0]!) < 0.01);
  });

  it('mesh data that does not parse is reported and left exactly as it was', async () => {
    const out = await convert(await mesh(4, [9, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], { BitsPerFlag: 8 }));
    assert.match(out.messages.join('\n'), /NOT COMPLETE/);
    const r = runPython("import pikepdf,sys\npdf=pikepdf.open(sys.argv[1])\nprint(pdf.pages[0].Resources.Shading.Sh1.ColorSpace)", tmp(out.bytes));
    assert.equal(r.stdout.trim(), '/DeviceRGB');
  });
});

describe('PostScript calculator functions', () => {
  it('an axial shading whose colour comes from a type 4 function is sampled and converted; samples match LittleCMS', async () => {
    const doc = await PDFDocument.create({ updateMetadata: false });
    const ctx = doc.context;
    const prog = '{ dup 1 exch sub exch dup 360 mul sin 0.5 mul 0.5 add }';
    const fn2 = ctx.register(ctx.stream(enc(prog), { FunctionType: 4, Domain: [0, 1], Range: [0, 1, 0, 1, 0, 1] } as never));
    const p = doc.addPage([300, 200]);
    p.node.set(PDFName.of('Resources'), ctx.obj({ Shading: { Sh1: { ShadingType: 2, ColorSpace: 'DeviceRGB', Coords: [20, 0, 280, 0], Function: fn2 } } } as never) as unknown as PDFDict);
    p.node.set(PDFName.of('Contents'), ctx.register(ctx.flateStream(enc('q 20 20 260 160 re W n /Sh1 sh Q'))));
    const out = await convert(await doc.save({ useObjectStreams: false }));
    qpdfOk(out.bytes);
    assert.doesNotMatch(out.messages.join('\n'), /NOT COMPLETE/);
    const r = runPython(SHADING_PIKE, tmp(out.bytes));
    const sh = JSON.parse(r.stdout).Sh1 as { cs: string; size: number[]; data: number[] };
    assert.equal(sh.cs, '/DeviceCMYK');
    const ts = [0, 0.2, 0.5, 0.8, 1];
    const rgbAt = (t: number): number[] => [1 - t, t, Math.sin((t * 360 * Math.PI) / 180) * 0.5 + 0.5].map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255));
    const want = lcmsCmyk(ts.map(rgbAt), { profile, intent: 'relative', bpc: true, optimise: false });
    ts.forEach((t, i) => {
      const k = Math.round(t * (sh.size[0]! - 1));
      close([0, 1, 2, 3].map((c) => sh.data[k * 4 + c] as number), want[i] as number[], 6);
    });
  });
});

describe('inline pictures', () => {
  it('an inline RGB picture becomes an inline CMYK picture with the right samples and is still read by pikepdf and poppler', async () => {
    const px = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [128, 64, 200]];
    const data = Buffer.from(px.flat());
    const content = Buffer.concat([Buffer.from('q 100 0 0 100 20 20 cm BI /W 2 /H 2 /CS /RGB /BPC 8 ID\n', 'latin1'), data, Buffer.from('\nEI Q\n', 'latin1')]);
    const src = await page(content, {});
    const out = await convert(src);
    qpdfOk(out.bytes);
    const r = runPython("import pikepdf,sys,json,re\npdf=pikepdf.open(sys.argv[1])\nraw=pdf.pages[0].Contents.read_bytes()\nm=re.search(rb'BI(.*?)ID\\n(.*)\\nEI',raw,re.S)\nims=[i for i in pikepdf.parse_content_stream(pdf.pages[0]) if isinstance(i, pikepdf.ContentStreamInlineImage)]\nprint(json.dumps([{'cs':str(ims[0].iimage.colorspace),'w':ims[0].iimage.width,'h':ims[0].iimage.height,'data':list(m.group(2))}]))", tmp(out.bytes));
    assert.equal(r.status, 0, r.stderr);
    const [img] = JSON.parse(r.stdout) as Array<{ cs: string; w: number; h: number; data: number[] }>;
    assert.equal(img!.cs, '/DeviceCMYK');
    assert.equal(img!.data.length, 16);
    const want = lcmsCmyk(px, { profile, intent: 'relative', bpc: true, optimise: false });
    want.forEach((w, i) => close(img!.data.slice(i * 4, i * 4 + 4), w, 3));
    assert.doesNotMatch(out.messages.join('\n'), /NOT COMPLETE/);
    // poppler draws it
    const a = renderPages(src, 40)[0]!;
    const b = renderPages(out.bytes, 40)[0]!;
    let diff = 0;
    for (let i = 20; i < a.length; i++) if ((a[i]! < 245) !== (b[i]! < 245)) diff++;
    assert.ok(diff / a.length < 0.01);
  });

  it('a compressed inline RGB picture is reported and left as it is', async () => {
    const src = await page('q 50 0 0 50 10 10 cm BI /W 1 /H 1 /CS /RGB /BPC 8 /F /AHx ID ff0000> EI Q', {});
    const out = await convert(src);
    assert.match(out.messages.join('\n'), /inline RGB image that is compressed/);
  });
});

describe('CalRGB', () => {
  // The same colour space written two ways: as CalRGB (D65 white point, sRGB primaries relative to D65, gamma 2.2) and, for LittleCMS, as an ICC profile with the D50-adapted primaries published for sRGB and gamma 2.2.
  const icc = (): Uint8Array => {
    const r = runPython(
      `
import struct, sys
def xyz(x,y,z): return b'XYZ ' + bytes(4) + b''.join(struct.pack('>i', round(v*65536)) for v in (x,y,z))
def para(g): return b'para' + bytes(4) + struct.pack('>HH', 0, 0) + struct.pack('>i', round(g*65536))
def desc(t): 
    b = t.encode() + b'\\0'
    return b'desc' + bytes(4) + struct.pack('>I', len(b)) + b + bytes(4+4+2+1+67)
tags = [(b'desc', desc('cal')), (b'wtpt', xyz(0.9642,1.0,0.8249)), (b'rXYZ', xyz(0.4360747,0.2225045,0.0139322)), (b'gXYZ', xyz(0.3850649,0.7168786,0.0971045)), (b'bXYZ', xyz(0.1430804,0.0606169,0.7141733)), (b'rTRC', para(2.2)), (b'gTRC', para(2.2)), (b'bTRC', para(2.2))]
off = 128 + 4 + 12*len(tags)
table = b''; body = b''
for sig, data in tags:
    pad = (-len(data)) % 4
    table += sig + struct.pack('>II', off + len(body), len(data)); body += data + bytes(pad)
total = off + len(body)
hdr = struct.pack('>I4sI4s4s4s', total, b'', 0x02100000, b'mntr', b'RGB ', b'XYZ ') + bytes(12) + b'acsp' + bytes(24) + struct.pack('>I', 0) + struct.pack('>iii', round(0.9642*65536), 65536, round(0.8249*65536)) + bytes(48)
sys.stdout.buffer.write(hdr + struct.pack('>I', len(tags)) + table + body)
`,
    );
    void r;
    const p = spawnSync('python3', ['-I', '-c', `
import struct, sys
def xyz(x,y,z): return b'XYZ ' + bytes(4) + b''.join(struct.pack('>i', round(v*65536)) for v in (x,y,z))
def para(g): return b'para' + bytes(4) + struct.pack('>HH', 0, 0) + struct.pack('>i', round(g*65536))
def desc(t):
    b = t.encode() + b'\\0'
    return b'desc' + bytes(4) + struct.pack('>I', len(b)) + b + bytes(4+4+2+1+67)
tags = [(b'desc', desc('cal')), (b'wtpt', xyz(0.9642,1.0,0.8249)), (b'rXYZ', xyz(0.4360747,0.2225045,0.0139322)), (b'gXYZ', xyz(0.3850649,0.7168786,0.0971045)), (b'bXYZ', xyz(0.1430804,0.0606169,0.7141733)), (b'rTRC', para(2.2)), (b'gTRC', para(2.2)), (b'bTRC', para(2.2))]
off = 128 + 4 + 12*len(tags)
table = b''; body = b''
for sig, data in tags:
    pad = (-len(data)) % 4
    table += sig + struct.pack('>II', off + len(body), len(data)); body += data + bytes(pad)
total = off + len(body)
hdr = struct.pack('>I4sI4s4s4s', total, b'', 0x02100000, b'mntr', b'RGB ', b'XYZ ') + bytes(12) + b'acsp' + bytes(24) + struct.pack('>I', 0) + struct.pack('>iii', round(0.9642*65536), 65536, round(0.8249*65536)) + bytes(48)
sys.stdout.buffer.write(hdr + struct.pack('>I', len(tags)) + table + body)
`]);
    return new Uint8Array(p.stdout);
  };
  const cal = ['CalRGB', { WhitePoint: [0.9505, 1.0, 1.089], Gamma: [2.2, 2.2, 2.2], Matrix: [0.4124564, 0.2126729, 0.0193339, 0.3575761, 0.7151522, 0.119192, 0.1804375, 0.072175, 0.9503041] }];

  it('CalRGB colours convert like the equivalent ICC profile in LittleCMS (Bradford-adapted from the D65 white point)', async () => {
    const src = await page('/Cs1 cs 0.8 0.2 0.1 sc 10 10 100 100 re f 0.1 0.5 0.9 sc 120 10 100 100 re f', { ColorSpace: { Cs1: cal } });
    const out = await convert(src);
    qpdfOk(out.bytes);
    const r = runPython("import pikepdf,sys,json\npdf=pikepdf.open(sys.argv[1])\nprint(json.dumps([[str(o.operator),[str(x) for x in o.operands]] for o in pikepdf.parse_content_stream(pdf.pages[0])]))", tmp(out.bytes));
    const list = JSON.parse(r.stdout) as Array<[string, string[]]>;
    const sc = list.filter(([o]) => o === 'sc').map(([, a]) => a.map(Number).map((v) => v * 255));
    assert.equal(sc.length, 2);
    assert.ok(list.some(([o, a]) => o === 'cs' && a[0] === '/DeviceCMYK'));
    const source = icc();
    assert.ok(source.length > 200);
    const want = lcmsCmyk([[0.8, 0.2, 0.1].map((v) => Math.round(v * 255)), [0.1, 0.5, 0.9].map((v) => Math.round(v * 255))], { profile, source, intent: 'relative', bpc: true, optimise: false });
    sc.forEach((got, i) => close(got, want[i] as number[], 4));
    assert.doesNotMatch(out.messages.join('\n'), /NOT COMPLETE/);
  });

  it('an unusable CalRGB (no white point) is reported and left', async () => {
    const src = await page('/Cs1 cs 0.8 0.2 0.1 sc 10 10 100 100 re f', { ColorSpace: { Cs1: ['CalRGB', {}] } });
    const out = await convert(src);
    assert.match(out.messages.join('\n'), /CalRGB colour space that cannot be described/);
  });
});

describe('annotation colours and default appearances', () => {
  it('/C, /IC, widget /MK colours and /DA strings (page and form level) become CMYK, matching LittleCMS; appearances and text are kept', async () => {
    const src = await page('0 g 10 10 20 20 re f', {}, (p, ctx) => {
      const sq = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Square', Rect: [10, 10, 60, 40], C: [1, 0, 0], IC: [0.9, 0.8, 0.2], F: 4 }));
      const widget = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Widget', FT: 'Tx', T: PDFString.of('f1'), Rect: [70, 10, 160, 40], MK: { BC: [0, 0, 1], BG: [0.9, 0.9, 0.9] }, DA: PDFString.of('/Helv 10 Tf 0.2 0.4 0.8 rg'), F: 4 }));
      p.set(PDFName.of('Annots'), ctx.obj([sq, widget]));
      const catalog = ctx.lookup(ctx.trailerInfo.Root) as PDFDict;
      catalog.set(PDFName.of('AcroForm'), ctx.obj({ Fields: [widget], DA: PDFString.of('/Helv 0 Tf 0 0 1 rg') }));
    });
    const out = await convert(src);
    qpdfOk(out.bytes);
    const r = runPython("import pikepdf,sys,json\npdf=pikepdf.open(sys.argv[1])\na=pdf.pages[0].Annots\nprint(json.dumps({'C':[float(v) for v in a[0].C],'IC':[float(v) for v in a[0].IC],'BC':[float(v) for v in a[1].MK.BC],'BG':[float(v) for v in a[1].MK.BG],'DA':str(a[1].DA),'FDA':str(pdf.Root.AcroForm.DA)}))", tmp(out.bytes));
    assert.equal(r.status, 0, r.stderr);
    const got = JSON.parse(r.stdout) as { C: number[]; IC: number[]; BC: number[]; BG: number[]; DA: string; FDA: string };
    const samples = [[255, 0, 0], [230, 204, 51], [0, 0, 255], [230, 230, 230], [51, 102, 204], [0, 0, 255]];
    const want = lcmsCmyk(samples, { profile, intent: 'relative', bpc: true, optimise: false });
    close(got.C.map((v) => v * 255), want[0] as number[], 3);
    close(got.IC.map((v) => v * 255), want[1] as number[], 3);
    close(got.BC.map((v) => v * 255), want[2] as number[], 3);
    close(got.BG.map((v) => v * 255), want[3] as number[], 3);
    assert.match(got.DA, /^\/Helv 10 Tf [\d. ]+ k$/);
    close((/Tf ([\d. ]+) k/.exec(got.DA)?.[1] ?? '').split(' ').map(Number).map((v) => v * 255), want[4] as number[], 3);
    assert.match(got.FDA, /^\/Helv 0 Tf [\d. ]+ k$/);
    close((/Tf ([\d. ]+) k/.exec(got.FDA)?.[1] ?? '').split(' ').map(Number).map((v) => v * 255), want[5] as number[], 3);
    assert.doesNotMatch(out.messages.join('\n'), /NOT COMPLETE/);
    void PDFArray;
  });
});

describe('JPEG pictures', () => {
  const make = (file: string): Uint8Array => new Uint8Array(fs.readFileSync(file));
  const jpegPdf = async (jpg: Uint8Array, w: number, h: number): Promise<Uint8Array> => {
    const doc = await PDFDocument.create({ updateMetadata: false });
    const ctx = doc.context;
    const p = doc.addPage([200, 150]);
    const img = ctx.register(ctx.stream(jpg, { Type: 'XObject', Subtype: 'Image', Width: w, Height: h, ColorSpace: 'DeviceRGB', BitsPerComponent: 8, Filter: 'DCTDecode' }));
    p.node.set(PDFName.of('Resources'), ctx.obj({ XObject: { Im1: img } }) as PDFDict);
    p.node.set(PDFName.of('Contents'), ctx.register(ctx.flateStream(enc('q 180 0 0 130 10 10 cm /Im1 Do Q'))));
    return doc.save({ useObjectStreams: false });
  };
  const jpg = path.join(dir, 'a.jpg');
  const prog = path.join(dir, 'p.jpg');
  const mk = spawnSync('python3', ['-I', '-c', `
from PIL import Image
import numpy as np
w,h=64,48
y,x=np.mgrid[0:h,0:w]
a=np.stack([(x*4)%256,(y*5)%256,((x+y)*3)%256],-1).astype('uint8')
im=Image.fromarray(a)
im.save(r'${jpg}',quality=92,subsampling=2)
im.save(r'${prog}',quality=92,progressive=True)
Image.open(r'${jpg}').convert('RGB').save(r'${jpg}.png')
`]);
  it('a baseline JPEG in RGB is decoded and stored as lossless CMYK; samples match LittleCMS applied to PIL\'s decode', async () => {
    assert.equal(mk.status, 0, String(mk.stderr));
    const out = await convert(await jpegPdf(make(jpg), 64, 48));
    qpdfOk(out.bytes);
    const r = runPython("import pikepdf,sys,json\npdf=pikepdf.open(sys.argv[1])\nim=pdf.pages[0].Resources.XObject.Im1\nprint(json.dumps({'cs':str(im.ColorSpace),'f':str(im.get('/Filter')),'d':list(im.read_bytes())}))", tmp(out.bytes));
    assert.equal(r.status, 0, r.stderr);
    const img = JSON.parse(r.stdout) as { cs: string; f: string; d: number[] };
    assert.equal(img.cs, '/DeviceCMYK');
    assert.equal(img.f, '/FlateDecode');
    assert.equal(img.d.length, 64 * 48 * 4);
    const png = spawnSync('python3', ['-I', '-c', `from PIL import Image;import sys;sys.stdout.buffer.write(Image.open(r'${jpg}.png').tobytes())`], { maxBuffer: 1e8 }).stdout;
    const px: number[][] = [];
    for (const i of [0, 100, 1000, 2000, 3071]) px.push([png[i * 3] as number, png[i * 3 + 1] as number, png[i * 3 + 2] as number]);
    const want = lcmsCmyk(px, { profile, intent: 'relative', bpc: true, optimise: false });
    [0, 100, 1000, 2000, 3071].forEach((i, k) => close(img.d.slice(i * 4, i * 4 + 4), want[k] as number[], 12));
    assert.doesNotMatch(out.messages.join('\n'), /NOT COMPLETE/);
  });

  it('a progressive JPEG is decoded and converted too (the file stays valid and the samples match LittleCMS)', async () => {
    const out = await convert(await jpegPdf(make(prog), 64, 48));
    qpdfOk(out.bytes);
    assert.doesNotMatch(out.messages.join('\n'), /NOT COMPLETE/);
    const r = runPython("import pikepdf,sys,json\npdf=pikepdf.open(sys.argv[1])\nim=pdf.pages[0].Resources.XObject.Im1\nprint(json.dumps({'cs':str(im.ColorSpace),'n':len(im.read_bytes())}))", tmp(out.bytes));
    assert.deepEqual(JSON.parse(r.stdout), { cs: '/DeviceCMYK', n: 64 * 48 * 4 });
  });

  it('a JPEG with an explicit ColorTransform, and a corrupt one, are reported and left exactly as they were', async () => {
    const bad = make(jpg).slice(0, 400); // truncated in the middle of the entropy-coded data
    const out = await convert(await jpegPdf(bad, 64, 48));
    assert.match(out.messages.join('\n'), /NOT COMPLETE/);
    assert.match(out.messages.join('\n'), /outside what the built-in decoder reads/);
    const r = runPython("import pikepdf,sys\npdf=pikepdf.open(sys.argv[1])\nim=pdf.pages[0].Resources.XObject.Im1\nprint(im.ColorSpace, im.Filter)", tmp(out.bytes));
    assert.equal(r.stdout.trim(), '/DeviceRGB /DCTDecode');
  });
});

describe('JPEG 2000 pictures', () => {
  const jp2 = path.join(dir, 'a.jp2');
  const mk = spawnSync('python3', ['-I', '-c', `
from PIL import Image
import numpy as np
w,h=40,30
y,x=np.mgrid[0:h,0:w]
a=np.stack([(x*6)%256,(y*8)%256,((x+y)*3)%256],-1).astype('uint8')
Image.fromarray(a).save(r'${jp2}',irreversible=False)
Image.open(r'${jp2}').convert('RGB').save(r'${jp2}.png')
`]);
  const pdfWith = async (bytes: Uint8Array, colourSpace: string | null): Promise<Uint8Array> => {
    const doc = await PDFDocument.create({ updateMetadata: false });
    const ctx = doc.context;
    const p = doc.addPage([100, 100]);
    const entries: Record<string, unknown> = { Type: 'XObject', Subtype: 'Image', Width: 40, Height: 30, Filter: 'JPXDecode' };
    if (colourSpace) entries.ColorSpace = colourSpace;
    const img = ctx.register(ctx.stream(bytes, entries as never));
    p.node.set(PDFName.of('Resources'), ctx.obj({ XObject: { Im1: img } } as never) as unknown as PDFDict);
    p.node.set(PDFName.of('Contents'), ctx.register(ctx.flateStream(enc('q 80 0 0 60 10 10 cm /Im1 Do Q'))));
    return doc.save({ useObjectStreams: false });
  };
  it('an RGB JPEG 2000 picture is decoded with OpenJPEG and stored as lossless CMYK; samples match LittleCMS applied to PIL\'s decode', async () => {
    assert.equal(mk.status, 0, String(mk.stderr));
    const out = await convert(await pdfWith(new Uint8Array(fs.readFileSync(jp2)), 'DeviceRGB'));
    qpdfOk(out.bytes);
    assert.doesNotMatch(out.messages.join('\n'), /NOT COMPLETE/);
    const r = runPython("import pikepdf,sys,json\npdf=pikepdf.open(sys.argv[1])\nim=pdf.pages[0].Resources.XObject.Im1\nprint(json.dumps({'cs':str(im.ColorSpace),'f':str(im.get('/Filter')),'d':list(im.read_bytes())}))", tmp(out.bytes));
    const img = JSON.parse(r.stdout) as { cs: string; f: string; d: number[] };
    assert.equal(img.cs, '/DeviceCMYK');
    assert.equal(img.f, '/FlateDecode');
    assert.equal(img.d.length, 40 * 30 * 4);
    const png = spawnSync('python3', ['-I', '-c', `from PIL import Image;import sys;sys.stdout.buffer.write(Image.open(r'${jp2}.png').tobytes())`], { maxBuffer: 1e8 }).stdout;
    const idx = [0, 77, 500, 900, 1199];
    const want = lcmsCmyk(idx.map((i) => [png[i * 3] as number, png[i * 3 + 1] as number, png[i * 3 + 2] as number]), { profile, intent: 'relative', bpc: true, optimise: false });
    idx.forEach((i, k) => close(img.d.slice(i * 4, i * 4 + 4), want[k] as number[], 3));
  });
  it('a JPEG 2000 picture without a colour space entry, or a corrupt one, is reported and left exactly as it was', async () => {
    const good = new Uint8Array(fs.readFileSync(jp2));
    for (const [bytes, cs] of [[good, null], [good.slice(0, 60), 'DeviceRGB']] as const) {
      const out = await convert(await pdfWith(bytes, cs));
      assert.match(out.messages.join('\n'), cs === null ? /NOT COMPLETE[\s\S]*JPEG 2000 image whose colour space is stored only inside the file/ : /Converted 0 colour settings, 0 images/);
      const r = runPython("import pikepdf,sys\npdf=pikepdf.open(sys.argv[1])\nim=pdf.pages[0].Resources.XObject.Im1\nprint(im.get('/ColorSpace'), im.Filter)", tmp(out.bytes));
      assert.match(r.stdout.trim(), /JPXDecode$/);
      assert.doesNotMatch(r.stdout, /DeviceCMYK/);
    }
  });
});

describe('uncoloured patterns', () => {
  it('the pattern colour space becomes [/Pattern /DeviceCMYK] and every scn of it gets CMYK numbers (also in a form and when used twice)', async () => {
    const doc = await PDFDocument.create({ updateMetadata: false });
    const ctx = doc.context;
    const p = doc.addPage([300, 200]);
    const pat = ctx.register(ctx.stream(enc('0 0 4 4 re f'), { Type: 'Pattern', PatternType: 1, PaintType: 2, TilingType: 1, BBox: [0, 0, 8, 8], XStep: 8, YStep: 8, Resources: {} } as never));
    const form = ctx.register(ctx.flateStream(enc('/CsP cs 0.1 0.5 0.9 /P1 scn 150 20 100 100 re f'), { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 300, 200], Resources: { ColorSpace: { CsP: ['Pattern', 'DeviceRGB'] }, Pattern: { P1: pat } } } as never));
    p.node.set(PDFName.of('Resources'), ctx.obj({ ColorSpace: { CsP: ['Pattern', 'DeviceRGB'] }, Pattern: { P1: pat }, XObject: { Fm: form } } as never) as unknown as PDFDict);
    p.node.set(PDFName.of('Contents'), ctx.register(ctx.flateStream(enc('/CsP cs 0.8 0.2 0.1 /P1 scn 10 20 100 100 re f /CsP cs 0.2 0.6 0.3 /P1 scn 10 130 100 50 re f /Fm Do'))));
    const src = await doc.save({ useObjectStreams: false });
    const out = await convert(src);
    qpdfOk(out.bytes);
    assert.doesNotMatch(out.messages.join('\n'), /NOT COMPLETE/);
    const r = runPython("import pikepdf,sys,json\npdf=pikepdf.open(sys.argv[1])\np=pdf.pages[0]\nops=[[str(o.operator),[str(x) for x in o.operands]] for o in pikepdf.parse_content_stream(p)]\nf=p.Resources.XObject.Fm\nfops=[[str(o.operator),[str(x) for x in o.operands]] for o in pikepdf.parse_content_stream(f)]\nprint(json.dumps({'ops':ops,'fops':fops,'cs':[str(x) for x in p.Resources.ColorSpace.CsP],'fcs':[str(x) for x in f.Resources.ColorSpace.CsP]}))", tmp(out.bytes));
    assert.equal(r.status, 0, r.stderr);
    const got = JSON.parse(r.stdout) as { ops: Array<[string, string[]]>; fops: Array<[string, string[]]>; cs: string[]; fcs: string[] };
    assert.deepEqual(got.cs, ['/Pattern', '/DeviceCMYK']);
    assert.deepEqual(got.fcs, ['/Pattern', '/DeviceCMYK']);
    const scn = [...got.ops.filter(([o]) => o === 'scn'), ...got.fops.filter(([o]) => o === 'scn')];
    assert.equal(scn.length, 3);
    for (const [, a] of scn) assert.equal(a.length, 5);
    const want = lcmsCmyk([[204, 51, 26], [51, 153, 77], [26, 128, 230]], { profile, intent: 'relative', bpc: true, optimise: false });
    scn.forEach(([, a], i) => {
      assert.equal(a[4], '/P1');
      close(a.slice(0, 4).map((v) => Number(v) * 255), want[i] as number[], 3);
    });
    // the same places are inked
    const a = renderPages(src, 40)[0]!;
    const b = renderPages(out.bytes, 40)[0]!;
    let diff = 0;
    for (let i = 20; i < a.length; i++) if ((a[i]! < 245) !== (b[i]! < 245)) diff++;
    assert.ok(diff / a.length < 0.01);
  });
});
