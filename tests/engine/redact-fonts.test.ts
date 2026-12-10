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
import { extractedText } from '../support/recovery';

let original: Uint8Array;
const LINES = `
from reportlab.pdfgen import canvas
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
import sys
pdfmetrics.registerFont(TTFont('DV', '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'))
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
    const r = spawnSync('python3', ['-I', '-c', script, path.join(dir, 'a.pdf')], { encoding: 'utf8' });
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
      const r = spawnSync('python3', ['-I', '-c', LINES, path.join(dir, 'f.pdf')], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      original = fs.readFileSync(path.join(dir, 'f.pdf'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses by default; when the reader accepts the residue the text goes, a warning is issued and what the font still holds is recorded', async () => {
    assert.match(extractedText(original), /ՔՕΩ/, 'precondition');
    const before = inspect(original);
    assert.ok(before.mapped.includes('Ք'), 'precondition: the rare characters are mapped');
    // the second line is at y = 650 (page coordinates, A4 = 842 high); the box is top-based in the operation
    const area = { page: 0, rects: [{ x: 60, y: 842 - 650 - 20, width: 300, height: 30 }] };
    // Safe refusal: characters only the removed text used would stay in the font file.
    await assert.rejects(applyOperation(original, { kind: 'redact', areas: [area] }), (e: Error & { code?: string }) => e.code === 'edit-refused-font-residue' && /font file/.test(e.message) && /\u0554/.test(e.message));
    // Explicit acceptance of the residue.
    const out = await applyOperation(original, { kind: 'redact', areas: [area], keepFontShapes: true });
    const text = extractedText(out.bytes);
    assert.ok(!/Ք|Օ|Ω|Secret/.test(text), text);
    assert.match(text, /Public line/);
    assert.ok(out.warnings.some((w) => w.code === 'redact-font-outlines'), JSON.stringify(out.warnings));
    const after = inspect(out.bytes);
    // Recorded limitation: the font program and ToUnicode map are untouched, so the rare characters are still listed.
    assert.equal(after.outlines, before.outlines, 'font program not rewritten');
    assert.ok(after.mapped.includes('ՔՕΩ'), 'ToUnicode still maps the characters of the removed text (known residual, warned about)');
  });

  it('goes ahead without any question when every removed character is still shown elsewhere with that font', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-font-'));
    try {
      const script = LINES.replace("'Public line about nothing'", "'alpha beta'").replace("'Secret \\u0554\\u0555\\u03a9 code'", "'alpha beta gamma'");
      assert.notEqual(script, LINES);
      const r = spawnSync('python3', ['-I', '-c', script, path.join(dir, 'g.pdf')], { encoding: 'utf8' });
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
});
