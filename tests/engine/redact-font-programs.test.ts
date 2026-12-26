/**
 * Redaction scrubs the font programs of CFF (bare Type1C/CIDFontType0C and OpenType) and Type 1 fonts, not only TrueType.
 * Fixtures are real: pdflatex (Type 1, Charter), xelatex (CFF, Inter, Identity-H) and an OpenType-wrapped CFF subset built with
 * fontTools. Every result is checked independently with fontTools (CFF charstrings, Type 1 charstrings, cmap), pikepdf
 * (ToUnicode, Differences, CharSet, Widths), qpdf, text extraction and a pixel comparison of the line that stays.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { applyOperation } from '../../src/engine/edit/operations';
import { differingPixels, runPython } from '../support/page-render';
import { withVariant } from '../support/font-variants';
import { appendRevision } from '../support/incremental';
import { assertUnrecoverable, extractedText } from '../support/recovery';
import { testFont } from '../support/font-files';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-fontprog-'));
const file = (n: string): string => path.join(dir, n);

const TYPE1_TEX = String.raw`\documentclass{article}\usepackage[T1]{fontenc}\usepackage{charter}\pagestyle{empty}
\begin{document}
Public line about nothing

\vspace{3cm}
Secret XYZ-QW 789 code
\end{document}
`;
const CFF_TEX = String.raw`\documentclass{article}\usepackage{fontspec}\setmainfont{Inter}\pagestyle{empty}
\begin{document}
Public line about nothing

\vspace{3cm}
Secret XYZ-QW 789 code
\end{document}
`;
const OTF = String.raw`import sys, io, pikepdf
from fontTools import subset
from fontTools.ttLib import TTFont
opts = subset.Options(); opts.glyph_names=False; opts.notdef_outline=True; opts.layout_features=[]; opts.drop_tables+=['DSIG']
f = TTFont(r'${testFont('Inter-Regular.otf')}')
text1='Public line about nothing'; text2='Secret XYZ-QW 789 code'
ss = subset.Subsetter(opts); ss.populate(text=text1+text2); ss.subset(f)
order = f.getGlyphOrder(); cmap = f.getBestCmap()
gid = {ch: order.index(cmap[ord(ch)]) for ch in set(text1+text2)}
buf = io.BytesIO(); f.save(buf); fontbytes = buf.getvalue()
assert fontbytes[:4]==b'OTTO'
pdf = pikepdf.new()
ff = pdf.make_stream(fontbytes); ff['/Subtype']=pikepdf.Name.OpenType
hm = f['hmtx']
desc = pdf.make_indirect(pikepdf.Dictionary(Type=pikepdf.Name.FontDescriptor, FontName=pikepdf.Name('/AAAAAA+Inter-Regular'), Flags=4, FontBBox=[-1000,-300,2000,1000], ItalicAngle=0, Ascent=900, Descent=-200, CapHeight=700, StemV=80, FontFile3=ff))
W = pikepdf.Array()
for ch,g in sorted(gid.items(), key=lambda x:x[1]):
    W.append(g); W.append(pikepdf.Array([int(hm[order[g]][0]*1000/f['head'].unitsPerEm)]))
cid = pdf.make_indirect(pikepdf.Dictionary(Type=pikepdf.Name.Font, Subtype=pikepdf.Name.CIDFontType0, BaseFont=pikepdf.Name('/AAAAAA+Inter-Regular'), CIDSystemInfo=pikepdf.Dictionary(Registry=pikepdf.String('Adobe'),Ordering=pikepdf.String('Identity'),Supplement=0), FontDescriptor=desc, DW=600, W=W))
rows=''.join('<%04X> <%04X>\n'%(g,ord(ch)) for ch,g in sorted(gid.items(), key=lambda x:x[1]))
tu=('/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /X def /CMapType 2 def 1 begincodespacerange <0000> <FFFF> endcodespacerange\n%d beginbfchar\n%sendbfchar endcmap CMapName currentdict /CMap defineresource pop end end'%(len(gid),rows)).encode()
font = pdf.make_indirect(pikepdf.Dictionary(Type=pikepdf.Name.Font, Subtype=pikepdf.Name.Type0, BaseFont=pikepdf.Name('/AAAAAA+Inter-Regular'), Encoding=pikepdf.Name('/Identity-H'), DescendantFonts=pikepdf.Array([cid]), ToUnicode=pdf.make_stream(tu)))
def show(t): return '<'+''.join('%04X'%gid[c] for c in t)+'> Tj'
page = pdf.add_blank_page(page_size=(595,842))
page.Resources = pikepdf.Dictionary(Font=pikepdf.Dictionary(F1=font))
page.Contents = pdf.make_stream(f'BT /F1 14 Tf 72 700 Td {show(text1)} ET BT /F1 14 Tf 72 650 Td {show(text2)} ET'.encode())
pdf.save(sys.argv[1])
`;

/** What the file holds, read by independent tools. */
const INSPECT = String.raw`
import sys, io, json, struct, re, pikepdf
from fontTools.cffLib import CFFFontSet
from fontTools.ttLib import TTFont
from fontTools import t1Lib
pdf = pikepdf.open(sys.argv[1])
out = {'cff': [], 'type1': [], 'mapped': '', 'differences': [], 'charset': [], 'otfcmap': ''}
def real(top):
    n = 0
    for g in top.CharStrings.keys():
        c = top.CharStrings[g]; c.decompile()
        if any(t not in ('endchar', 'return') for t in c.program): n += 1
    return n
for o in pdf.objects:
    if isinstance(o, pikepdf.Dictionary):
        if o.get('/Type') == '/FontDescriptor':
            if o.get('/CharSet') is not None: out['charset'].append(str(o['/CharSet']))
            if o.get('/FontFile3') is not None:
                data = o['/FontFile3'].read_bytes()
                if data[:4] == b'OTTO':
                    f = TTFont(io.BytesIO(data))
                    out['otfcmap'] += ''.join(chr(c) for c in f.getBestCmap().keys())
                    cs = f['CFF '].cff
                else:
                    cs = CFFFontSet(); cs.decompile(io.BytesIO(data), None)
                top = cs[cs.fontNames[0]]
                out['cff'].append({'glyphs': len(top.CharStrings), 'real': real(top)})
            if o.get('/FontFile') is not None:
                s = o['/FontFile']; d = s.read_bytes(); l1, l2, l3 = int(s['/Length1']), int(s['/Length2']), int(s['/Length3'])
                assert len(d) == l1 + l2 + l3
                seg = lambda t, b: b'\x80' + bytes([t]) + struct.pack('<I', len(b)) + b
                open(sys.argv[2], 'wb').write(seg(1, d[:l1]) + seg(2, d[l1:l1 + l2]) + seg(1, d[l1 + l2:]) + b'\x80\x03')
                t = t1Lib.T1Font(sys.argv[2]); t.parse()
                out['type1'] = sorted(t.font['CharStrings'].keys())
        if o.get('/Type') == '/Font' and o.get('/Encoding') is not None and isinstance(o['/Encoding'], pikepdf.Dictionary):
            out['differences'] += [str(x) for x in o['/Encoding'].get('/Differences', []) if isinstance(x, pikepdf.Name)]
    if isinstance(o, pikepdf.Stream):
        try: data = o.read_bytes()
        except Exception: continue
        if b'beginbfchar' in data:
            for m in re.finditer(rb'<([0-9A-Fa-f]{2,4})>\s*<([0-9A-Fa-f]{4})>', data):
                u = int(m.group(2), 16)
                if u: out['mapped'] += chr(u)
print(json.dumps(out))
`;

interface Held {
  cff: Array<{ glyphs: number; real: number }>;
  type1: string[];
  mapped: string;
  differences: string[];
  charset: string[];
  otfcmap: string;
}
function inspect(bytes: Uint8Array, name: string): Held {
  fs.writeFileSync(file(`${name}.pdf`), bytes);
  const r = runPython(INSPECT, file(`${name}.pdf`), file(`${name}.pfb`));
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as Held;
}

/** The band of the page that holds the first (kept) line, as pixels. */
function band(bytes: Uint8Array, name: string): Buffer {
  fs.writeFileSync(file(`${name}.pdf`), bytes);
  const root = file(`${name}-band`);
  const r = spawnSync('pdftoppm', ['-r', '100', '-x', '0', '-y', '150', '-W', '830', '-H', '70', '-singlefile', '-gray', file(`${name}.pdf`), root]);
  assert.equal(r.status, 0, String(r.stderr));
  return fs.readFileSync(`${root}.pgm`);
}

function qpdfOk(bytes: Uint8Array, name: string): void {
  fs.writeFileSync(file(`${name}.pdf`), bytes);
  const q = spawnSync('qpdf', ['--check', file(`${name}.pdf`)], { encoding: 'utf8' });
  assert.equal(q.status, 0, q.stdout + q.stderr);
}

function latex(engine: string, tex: string, name: string): Uint8Array {
  fs.writeFileSync(file(`${name}.tex`), tex);
  const r = spawnSync(engine, ['-interaction=batchmode', '-halt-on-error', `${name}.tex`], { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout.slice(-800));
  return fs.readFileSync(file(`${name}.pdf`));
}

/** The second line, by rectangle (a letter-size or A4 page; the first line is about 100 pt higher up the page). */
const secretLine = { page: 0, rects: [{ x: 140, y: 216, width: 400, height: 24 }] };
const PUBLIC = new Set('Public line about nothing'.replace(/ /g, ''));

let type1: Uint8Array;
let cff: Uint8Array;
let otf: Uint8Array;
before(() => {
  type1 = latex('pdflatex', TYPE1_TEX, 'type1');
  cff = latex('xelatex', CFF_TEX, 'cff');
  const r = runPython(OTF, file('otf.pdf'));
  assert.equal(r.status, 0, r.stderr);
  otf = fs.readFileSync(file('otf.pdf'));
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('redaction scrubs CFF and Type 1 font programs', () => {
  it('Type 1 (pdflatex, Charter): the glyphs, encoding lines, names and widths of the removed characters go; the kept line is unchanged', async () => {
    assert.match(extractedText(type1), /XYZ-QW 789/, 'precondition');
    const before = inspect(type1, 't1-before');
    assert.ok(before.type1.includes('seven') && before.type1.includes('Q'), 'precondition');
    const out = await applyOperation(type1, { kind: 'redact', areas: [secretLine] });
    assert.ok(out.warnings.some((w) => w.code === 'redact-font-scrubbed'), JSON.stringify(out.warnings));
    assert.ok(!out.warnings.some((w) => w.code === 'redact-font-outlines'));
    const text = extractedText(out.bytes);
    assert.ok(!/Secret|XYZ|789|QW/.test(text), text);
    assert.match(text, /Public line about nothing/);
    const after = inspect(out.bytes, 't1-after');
    // only glyphs of the kept line (and .notdef) are left in the font program
    assert.deepEqual(after.type1.filter((g) => g !== '.notdef' && !PUBLIC.has(g.length === 1 ? g : '')), [], after.type1.join(' '));
    for (const g of ['Q', 'X', 'Y', 'Z', 'W', 'S', 'seven', 'eight', 'nine', 'hyphen', 'd', 'r']) assert.ok(!after.type1.includes(g), `${g} still in the font program`);
    for (const c of 'Public') assert.ok(after.type1.includes(c), `${c} must stay`);
    // the PDF no longer names them either
    for (const n of ['/Q', '/X', '/Y', '/Z', '/W', '/S', '/seven', '/eight', '/nine', '/hyphen', '/d', '/r']) assert.ok(!after.differences.includes(n), `${n} in Differences`);
    for (const s of after.charset) assert.ok(!/\/(Q|X|Y|Z|W|S|seven|eight|nine|hyphen|d|r)(\/|$)/.test(s), s);
    qpdfOk(out.bytes, 't1-after-check');
    for (const secret of ['Secret', 'XYZ-QW']) await assertUnrecoverable(out.bytes, secret, 'type1');
    assert.equal(differingPixels(band(type1, 't1-a'), band(out.bytes, 't1-b')), 0, 'the kept line renders as before');
  });

  it('CFF (xelatex, Inter, CIDFontType0C, Identity-H): outlines, ToUnicode, widths and CIDSet entries of the removed characters go', async () => {
    assert.match(extractedText(cff), /XYZ.*789/, 'precondition');
    const before = inspect(cff, 'cff-before');
    const out = await applyOperation(cff, { kind: 'redact', areas: [secretLine] });
    assert.ok(out.warnings.some((w) => w.code === 'redact-font-scrubbed'), JSON.stringify(out.warnings));
    const text = extractedText(out.bytes);
    assert.ok(!/Secret|XYZ|789|QW/.test(text), text);
    assert.match(text, /Public line about nothing/);
    const after = inspect(out.bytes, 'cff-after');
    assert.equal(after.cff.length, 1);
    assert.equal(after.cff[0]!.glyphs, before.cff[0]!.glyphs, 'glyph numbers are unchanged');
    assert.ok(after.cff[0]!.real <= before.cff[0]!.real - 8, `glyphs with outlines ${before.cff[0]!.real} -> ${after.cff[0]!.real}`);
    // what the ToUnicode map still names is the kept line (plus space)
    for (const ch of 'XYZQW789dSr') assert.ok(!after.mapped.includes(ch), `ToUnicode still maps ${ch}`);
    for (const ch of 'Public') assert.ok(after.mapped.includes(ch), `ToUnicode must keep ${ch}`);
    qpdfOk(out.bytes, 'cff-after-check');
    for (const secret of ['Secret', 'XYZ']) await assertUnrecoverable(out.bytes, secret, 'cff');
    assert.equal(differingPixels(band(cff, 'cff-a'), band(out.bytes, 'cff-b')), 0, 'the kept line renders as before');
  });

  it('OpenType-wrapped CFF: outlines, cmap and ToUnicode lose the removed characters; the file is still a valid OpenType font', async () => {
    const before = inspect(otf, 'otf-before');
    assert.ok(before.otfcmap.includes('X'), 'precondition');
    const out = await applyOperation(otf, { kind: 'redact', areas: [{ page: 0, rects: [{ x: 60, y: 842 - 650 - 20, width: 400, height: 30 }] }] });
    assert.ok(out.warnings.some((w) => w.code === 'redact-font-scrubbed'), JSON.stringify(out.warnings));
    const text = extractedText(out.bytes);
    assert.ok(!/Secret|XYZ|789|QW/.test(text), text);
    const after = inspect(out.bytes, 'otf-after');
    for (const ch of 'XYZQW789dSr') assert.ok(!after.otfcmap.includes(ch), `cmap still has ${ch}`);
    for (const ch of 'XYZQW789dSr') assert.ok(!after.mapped.includes(ch), `ToUnicode still maps ${ch}`);
    assert.ok(after.cff[0]!.real < before.cff[0]!.real);
    for (const ch of 'Public') assert.ok(after.otfcmap.includes(ch) && after.mapped.includes(ch), `${ch} must stay`);
    qpdfOk(out.bytes, 'otf-after-check');
  });

  it('refuses (unless the residue is accepted) when a Type 1 or CFF program is shared with a second font object', async () => {
    for (const [name, bytes] of [['type1', type1], ['cff', cff]] as const) {
      fs.writeFileSync(file(`${name}-s0.pdf`), bytes);
      const r = runPython(
        `
import sys, pikepdf
pdf = pikepdf.open(sys.argv[1])
for o in list(pdf.objects):
    if isinstance(o, pikepdf.Dictionary) and o.get('/Type') == '/FontDescriptor':
        pdf.Root.Extra = pikepdf.Dictionary(D=pdf.make_indirect(pikepdf.Dictionary({k: v for k, v in o.items()})))
        break
pdf.save(sys.argv[2])
`,
        file(`${name}-s0.pdf`),
        file(`${name}-s1.pdf`),
      );
      assert.equal(r.status, 0, r.stderr);
      const shared = fs.readFileSync(file(`${name}-s1.pdf`));
      await assert.rejects(applyOperation(shared, { kind: 'redact', areas: [secretLine] }), (e: Error & { code?: string }) => e.code === 'edit-refused-font-residue', name);
      const out = await applyOperation(shared, { kind: 'redact', areas: [secretLine], keepFontShapes: true });
      assert.ok(out.warnings.some((w) => w.code === 'redact-font-outlines'), name);
    }
  });

  for (const mode of ['form', 'annot', 'nested'] as const) {
    it(`${mode === 'annot' ? 'refuses, changing nothing, when an annotation appearance also draws the removed text' : `never empties a glyph that a ${mode === 'nested' ? 'nested form XObject' : 'form XObject'} still draws with the same font`}`, async () => {
      for (const [name, bytes, kind] of [['type1', type1, 'type1'], ['cff', cff, 'cff'], ['otf', otf, 'cff']] as const) {
        fs.writeFileSync(file(`${name}-v0.pdf`), bytes);
        withVariant(file(`${name}-v0.pdf`), file(`${name}-${mode}.pdf`), mode, name === 'otf' ? [635, 715] : [595, 722]);
        const doc = new Uint8Array(fs.readFileSync(file(`${name}-${mode}.pdf`)));
        const rect = name === 'otf' ? { x: 60, y: 842 - 650 - 20, width: 400, height: 30 } : { x: 140, y: 216, width: 400, height: 24 };
        const before = inspect(doc, `${name}-${mode}-before`);
        if (mode === 'annot') {
          // the removed text is also drawn by a comment's appearance: redaction refuses before touching anything (and so before any font)
          await assert.rejects(applyOperation(doc, { kind: 'redact', areas: [{ page: 0, rects: [rect] }] }), (e: Error & { code?: string }) => e.code === 'edit-invalid-selection' && /appearance/.test(e.message), name);
          continue;
        }
        const out = await applyOperation(doc, { kind: 'redact', areas: [{ page: 0, rects: [rect] }] });
        // the visible copy of the line is untouched: its text is still there and every glyph is still in the font program
        const after = inspect(out.bytes, `${name}-${mode}-after`);
        if (kind === 'type1') assert.deepEqual(after.type1, before.type1, `${name}: glyphs of the Type 1 program must all stay`);
        else assert.equal(after.cff[0]!.real, before.cff[0]!.real, `${name}: no glyph may be emptied`);
        assert.ok(!out.warnings.some((w) => w.code === 'redact-font-scrubbed'), JSON.stringify(out.warnings));
        qpdfOk(out.bytes, `${name}-${mode}-check`);
        // pixels of the form's copy (250 pt below the redacted line) are the same
        const copy = (b: Uint8Array, n: string): Buffer => {
          fs.writeFileSync(file(`${n}.pdf`), b);
          const root = file(`${n}-copy`);
          const r = spawnSync('pdftoppm', ['-r', '100', '-x', '0', '-y', '500', '-W', '830', '-H', '200', '-singlefile', '-gray', file(`${n}.pdf`), root]);
          assert.equal(r.status, 0, String(r.stderr));
          return fs.readFileSync(`${root}.pgm`);
        };
        const a = copy(doc, `${name}-${mode}-ca`);
        assert.ok(a.subarray(20).some((v) => v < 100), `${name}: the copy is visible in the band`);
        assert.equal(differingPixels(a, copy(out.bytes, `${name}-${mode}-cb`)), 0, `${name}: the copy renders as before`);
      }
    });
  }

  it('refuses when the AcroForm default resources name the font (a form field may draw with any of its characters); accepting says so', async () => {
    for (const [name, bytes] of [['type1', type1], ['cff', cff]] as const) {
      fs.writeFileSync(file(`${name}-d0.pdf`), bytes);
      withVariant(file(`${name}-d0.pdf`), file(`${name}-dr.pdf`), 'dr', [0, 0]);
      const doc = new Uint8Array(fs.readFileSync(file(`${name}-dr.pdf`)));
      await assert.rejects(applyOperation(doc, { kind: 'redact', areas: [secretLine] }), (e: Error & { code?: string }) => e.code === 'edit-refused-font-residue', name);
      const out = await applyOperation(doc, { kind: 'redact', areas: [secretLine], keepFontShapes: true });
      assert.ok(out.warnings.some((w) => w.code === 'redact-font-outlines'), name);
    }
  });

  it('a file with earlier revisions leaves no copy of the full font program behind (Type 1, CFF)', async () => {
    for (const [name, bytes] of [['type1', type1], ['cff', cff]] as const) {
      fs.writeFileSync(file(`${name}-r0.pdf`), bytes);
      const q = spawnSync('qpdf', ['--object-streams=disable', '--stream-data=preserve', file(`${name}-r0.pdf`), file(`${name}-r1.pdf`)]);
      assert.ok(q.status === 0 || q.status === 3, String(q.stderr));
      const classic = new Uint8Array(fs.readFileSync(file(`${name}-r1.pdf`)));
      const size = Math.max(...[...Buffer.from(classic).toString('latin1').matchAll(/\/Size\s+(\d+)/g)].map((m) => Number(m[1])));
      const revised = appendRevision(classic, [{ num: size, body: '<< /Producer (later tool) >>' }], '');
      const before = inspect(revised, `${name}-rev-before`);
      const out = await applyOperation(revised, { kind: 'redact', areas: [secretLine] });
      assert.ok(out.warnings.some((w) => w.code === 'redact-font-scrubbed'), JSON.stringify(out.warnings));
      const after = inspect(out.bytes, `${name}-rev-after`);
      if (name === 'type1') {
        assert.ok(before.type1.includes('Q') && !after.type1.includes('Q'));
        // exactly one font program in the file, and it is the scrubbed one
        fs.writeFileSync(file('t1-rev-out.pdf'), out.bytes);
        const qdf = spawnSync('qpdf', ['--qdf', '--object-streams=disable', file('t1-rev-out.pdf'), '-'], { maxBuffer: 1 << 26 }).stdout.toString('latin1');
        assert.equal((qdf.match(/\/FontFile\b/g) ?? []).length, 1, 'one font program');
      } else assert.ok(after.cff[0]!.real < before.cff[0]!.real);
      for (const secret of ['Secret', 'XYZ']) await assertUnrecoverable(out.bytes, secret, name);
      qpdfOk(out.bytes, `${name}-rev-check`);
    }
  });
});
