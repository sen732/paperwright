/**
 * Embedded fonts after redaction: what a subset font still carries. Findings, not a guarantee: Paperwright removes the text
 * from the page but does not rewrite font programs or ToUnicode maps, so characters that only the removed text used remain
 * visible to someone who opens the font. The test records that precisely (independent inspection with python fontTools and
 * pikepdf) and requires the warning that tells the reader so.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { before, describe, it } from 'node:test';
import { applyOperation } from '../../src/engine/edit/operations';
import { withVariant } from '../support/font-variants';
import { differingPixels, runPython } from '../support/page-render';
import { extractedText } from '../support/recovery';
import { testFont } from '../support/font-files';

let original: Uint8Array;
/** An Identity-H composite TrueType subset built with fontTools and pikepdf. */
const TYPE0 = String.raw`import sys, io, pikepdf
from fontTools import subset
from fontTools.ttLib import TTFont
opts = subset.Options(); opts.glyph_names=False; opts.notdef_outline=True; opts.layout_features=[]; opts.drop_tables+=['DSIG']
f = TTFont(r'${testFont('DejaVuSans.ttf')}')
text1='Public line about nothing'; text2='Secret ՔՕΩ code'
ss = subset.Subsetter(opts); ss.populate(text=text1+text2); ss.subset(f)
order = f.getGlyphOrder(); cmap = f.getBestCmap()
gid = {ch: order.index(cmap[ord(ch)]) for ch in set(text1+text2)}
buf = io.BytesIO(); f.save(buf); fontbytes = buf.getvalue()
pdf = pikepdf.new()
ff = pdf.make_stream(fontbytes); ff['/Length1']=len(fontbytes)
hm = f['hmtx']; 
desc = pdf.make_indirect(pikepdf.Dictionary(Type=pikepdf.Name.FontDescriptor, FontName=pikepdf.Name('/AAAAAA+DejaVuSans'), Flags=4, FontBBox=[-1000,-300,2000,1000], ItalicAngle=0, Ascent=900, Descent=-200, CapHeight=700, StemV=80, FontFile2=ff))
W = pikepdf.Array()
for ch,g in sorted(gid.items(), key=lambda x:x[1]):
    W.append(g); W.append(pikepdf.Array([int(hm[order[g]][0]*1000/f['head'].unitsPerEm)]))
cid = pdf.make_indirect(pikepdf.Dictionary(Type=pikepdf.Name.Font, Subtype=pikepdf.Name.CIDFontType2, BaseFont=pikepdf.Name('/AAAAAA+DejaVuSans'), CIDSystemInfo=pikepdf.Dictionary(Registry=pikepdf.String('Adobe'),Ordering=pikepdf.String('Identity'),Supplement=0), FontDescriptor=desc, CIDToGIDMap=pikepdf.Name.Identity, DW=600, W=W))
rows=''.join('<%04X> <%04X>\n'%(g,ord(ch)) for ch,g in sorted(gid.items(), key=lambda x:x[1]))
tu=('/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /X def /CMapType 2 def 1 begincodespacerange <0000> <FFFF> endcodespacerange\n%d beginbfchar\n%sendbfchar endcmap CMapName currentdict /CMap defineresource pop end end'%(len(gid),rows)).encode()
font = pdf.make_indirect(pikepdf.Dictionary(Type=pikepdf.Name.Font, Subtype=pikepdf.Name.Type0, BaseFont=pikepdf.Name('/AAAAAA+DejaVuSans'), Encoding=pikepdf.Name('/Identity-H'), DescendantFonts=pikepdf.Array([cid]), ToUnicode=pdf.make_stream(tu)))
def show(t): return '<'+''.join('%04X'%gid[c] for c in t)+'> Tj'
content=f'BT /F1 14 Tf 72 142 Td {show(text1)} ET BT /F1 14 Tf 72 92 Td {show(text2)} ET'.encode()
page = pdf.add_blank_page(page_size=(595,842))
page.Resources = pikepdf.Dictionary(Font=pikepdf.Dictionary(F1=font))
page.Contents = pdf.make_stream(content.replace(b'142',b'700').replace(b'92 Td',b'650 Td'))
pdf.save(sys.argv[1])
`;
const LINES = `
from reportlab.pdfgen import canvas
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
import sys
pdfmetrics.registerFont(TTFont('DV', r'${testFont('DejaVuSans.ttf')}'))
c = canvas.Canvas(sys.argv[1]); c.setFont('DV', 14)
c.drawString(72, 700, 'Public line about nothing')
c.drawString(72, 650, 'Secret \\u0554\\u0555\\u03a9 code')
c.save()
`;

/** The characters ToUnicode maps, and how many glyphs of the font program have outlines, read with pikepdf and fontTools. */
function inspect(bytes: Uint8Array): { mapped: string; outlines: number } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-font-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.pdf'), bytes);
    const script = `
import io, re, sys, pikepdf
from fontTools.ttLib import TTFont
pdf = pikepdf.open(sys.argv[1])
mapped = ''
outlines = 0
for o in pdf.objects:
    if isinstance(o, pikepdf.Dictionary) and o.get('/Type') == '/FontDescriptor' and o.get('/FontFile2') is not None:
        f = TTFont(io.BytesIO(o['/FontFile2'].read_bytes()))
        g = f['glyf']; outlines += sum(1 for n in f.getGlyphOrder() if g[n].numberOfContours != 0)
    if isinstance(o, pikepdf.Stream):
        data = o.read_bytes()
        if b'beginbfchar' in data:
            for m in re.finditer(rb'<([0-9A-Fa-f]{2})> <([0-9A-Fa-f]{4})>', data):
                u = int(m.group(2), 16)
                if u: mapped += chr(u)
print(outlines); print(mapped)
`;
    const r = spawnSync('python3', ['-I', '-X', 'utf8', '-c', script, path.join(dir, 'a.pdf')], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const [outlines, mapped] = r.stdout.split('\n');
    return { mapped: mapped ?? '', outlines: Number(outlines) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('redaction and embedded subset fonts', () => {
  before(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-font-'));
    try {
      const r = spawnSync('python3', ['-I', '-X', 'utf8', '-c', LINES, path.join(dir, 'f.pdf')], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      original = fs.readFileSync(path.join(dir, 'f.pdf'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('empties the outlines and the text mapping of characters only the removed text used, checked with fontTools and pikepdf', async () => {
    assert.match(extractedText(original), /ՔՕΩ/, 'precondition');
    const before = inspect(original);
    assert.ok(before.mapped.includes('Ք'), 'precondition: the rare characters are mapped');
    const area = { page: 0, rects: [{ x: 60, y: 842 - 650 - 20, width: 300, height: 30 }] };
    const out = await applyOperation(original, { kind: 'redact', areas: [area] });
    const text = extractedText(out.bytes);
    assert.ok(!/Ք|Օ|Ω|Secret/.test(text), text);
    assert.match(text, /Public line about nothing/);
    assert.ok(out.warnings.some((w) => w.code === 'redact-font-scrubbed'), JSON.stringify(out.warnings));
    assert.ok(!out.warnings.some((w) => w.code === 'redact-font-outlines'));
    const after = inspect(out.bytes);
    assert.ok(after.outlines < before.outlines, `outlines ${before.outlines} -> ${after.outlines}`);
    assert.ok(!/[ՔՕΩ]/.test(after.mapped), `ToUnicode still maps ${after.mapped}`);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-font-'));
    try {
      fs.writeFileSync(path.join(dir, 'o.pdf'), out.bytes);
      fs.writeFileSync(path.join(dir, 'a.pdf'), original);
      // the kept first line (first line's band) renders exactly as before
      const crop = (f: string): Buffer => {
        const root = f.replace(/\.pdf$/, '-crop');
        const r = spawnSync('pdftoppm', ['-r', '100', '-x', '0', '-y', '150', '-W', '830', '-H', '70', '-singlefile', '-gray', f, root]);
        assert.equal(r.status, 0, String(r.stderr));
        return fs.readFileSync(`${root}.pgm`);
      };
      assert.ok(crop(path.join(dir, 'a.pdf')).subarray(20).some((v) => v < 100), 'the band holds the first line');
      assert.equal(differingPixels(crop(path.join(dir, 'a.pdf')), crop(path.join(dir, 'o.pdf'))), 0);
      const check = runPython(`
import sys, io, pikepdf
from fontTools.ttLib import TTFont
pdf = pikepdf.open(sys.argv[1])
n = 0
for o in pdf.objects:
    if isinstance(o, pikepdf.Dictionary) and o.get('/FontFile2') is not None:
        f = TTFont(io.BytesIO(o['/FontFile2'].read_bytes()))
        for t in ('glyf', 'hmtx', 'cmap', 'head', 'maxp'): f[t]
        n += 1
print(n)
`, path.join(dir, 'o.pdf'));
      assert.equal(check.status, 0, check.stderr);
      assert.equal(check.stdout.trim(), '1');
      const q = spawnSync('qpdf', ['--check', path.join(dir, 'o.pdf')], { encoding: 'utf8' });
      assert.equal(q.status, 0, q.stdout + q.stderr);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still refuses (unless the residue is accepted) when the font program is shared with another font object', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-font-'));
    try {
      fs.writeFileSync(path.join(dir, 'a.pdf'), original);
      const r = runPython(`
import sys, pikepdf
pdf = pikepdf.open(sys.argv[1])
for o in list(pdf.objects):
    if isinstance(o, pikepdf.Dictionary) and o.get('/Type') == '/FontDescriptor' and o.get('/FontFile2') is not None:
        twin = pdf.make_indirect(pikepdf.Dictionary({k: v for k, v in o.items()}))
        pdf.Root.Extra = pikepdf.Dictionary(D=twin)
        break
pdf.save(sys.argv[2])
`, path.join(dir, 'a.pdf'), path.join(dir, 'b.pdf'));
      assert.equal(r.status, 0, r.stderr);
      const shared = fs.readFileSync(path.join(dir, 'b.pdf'));
      const area = { page: 0, rects: [{ x: 60, y: 842 - 650 - 20, width: 300, height: 30 }] };
      await assert.rejects(applyOperation(shared, { kind: 'redact', areas: [area] }), (e: Error & { code?: string }) => e.code === 'edit-refused-font-residue');
      const out = await applyOperation(shared, { kind: 'redact', areas: [area], keepFontShapes: true });
      assert.ok(out.warnings.some((w) => w.code === 'redact-font-outlines'));
      assert.ok(inspect(out.bytes).mapped.includes('Ք'), 'unscrubbed font keeps its mapping, and says so');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('goes ahead without any question when every removed character is still shown elsewhere with that font', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-font-'));
    try {
      const script = LINES.replace("'Public line about nothing'", "'alpha beta'").replace("'Secret \\u0554\\u0555\\u03a9 code'", "'alpha beta gamma'");
      assert.notEqual(script, LINES);
      const r = spawnSync('python3', ['-I', '-X', 'utf8', '-c', script, path.join(dir, 'g.pdf')], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      const bytes = fs.readFileSync(path.join(dir, 'g.pdf'));
      // the first line (y = 700) goes; every one of its characters is also in the second line
      const out = await applyOperation(bytes, { kind: 'redact', areas: [{ page: 0, rects: [{ x: 60, y: 842 - 700 - 20, width: 300, height: 30 }] }] });
      const text = extractedText(out.bytes);
      assert.ok(text.includes('alpha beta gamma'), text);
      assert.equal(text.match(/alpha beta/g)?.length, 1, text);
      assert.ok(!out.warnings.some((w) => w.code === 'redact-font-outlines'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('scrubs an Identity-H composite TrueType font too (glyph ids from CIDToGIDMap Identity, widths from /W)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-font-'));
    try {
      const mk = spawnSync('python3', ['-I', '-X', 'utf8', '-c', TYPE0, path.join(dir, 't0.pdf')], { encoding: 'utf8' });
      assert.equal(mk.status, 0, mk.stderr);
      const bytes = fs.readFileSync(path.join(dir, 't0.pdf'));
      assert.match(extractedText(bytes), /ՔՕΩ/, 'precondition');
      const area = { page: 0, rects: [{ x: 60, y: 842 - 650 - 20, width: 300, height: 30 }] };
      const out = await applyOperation(bytes, { kind: 'redact', areas: [area] });
      const text = extractedText(out.bytes);
      assert.ok(!/Ք|Օ|Ω|Secret/.test(text), text);
      assert.match(text, /Public line about nothing/);
      assert.ok(out.warnings.some((w) => w.code === 'redact-font-scrubbed'), JSON.stringify(out.warnings));
      const before = inspect(bytes);
      const after = inspect(out.bytes);
      assert.ok(after.outlines < before.outlines);
      assert.ok(!/[ՔՕΩ]/.test(after.mapped), after.mapped);
      fs.writeFileSync(path.join(dir, 'o.pdf'), out.bytes);
      const q = spawnSync('qpdf', ['--check', path.join(dir, 'o.pdf')], { encoding: 'utf8' });
      assert.equal(q.status, 0, q.stdout + q.stderr);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  for (const mode of ['form', 'nested'] as const) {
    it(`TrueType: glyphs that a ${mode === 'nested' ? 'nested ' : ''}form XObject still draws are not emptied`, async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-font-'));
      try {
        fs.writeFileSync(path.join(dir, 'a.pdf'), original);
        withVariant(path.join(dir, 'a.pdf'), path.join(dir, 'v.pdf'), mode, [635, 715]);
        const doc = new Uint8Array(fs.readFileSync(path.join(dir, 'v.pdf')));
        const before = inspect(doc);
        const out = await applyOperation(doc, { kind: 'redact', areas: [{ page: 0, rects: [{ x: 60, y: 842 - 650 - 20, width: 300, height: 30 }] }] });
        assert.ok(!out.warnings.some((w) => w.code === 'redact-font-scrubbed'), JSON.stringify(out.warnings));
        const after = inspect(out.bytes);
        assert.equal(after.outlines, before.outlines, 'no glyph emptied');
        assert.ok(after.mapped.includes('ՔՕΩ'), 'ToUnicode untouched');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});
