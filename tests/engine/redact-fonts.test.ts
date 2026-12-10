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

  it('removes the text, warns about the font, and the findings about what the font still holds are recorded', async () => {
    assert.match(extractedText(original), /ՔՕΩ/, 'precondition');
    const before = inspect(original);
    assert.ok(before.mapped.includes('Ք'), 'precondition: the rare characters are mapped');
    // the second line is at y = 650 (page coordinates, A4 = 842 high); the box is top-based in the operation
    const out = await applyOperation(original, { kind: 'redact', areas: [{ page: 0, rects: [{ x: 60, y: 842 - 650 - 20, width: 300, height: 30 }] }] });
    const text = extractedText(out.bytes);
    assert.ok(!/Ք|Օ|Ω|Secret/.test(text), text);
    assert.match(text, /Public line/);
    assert.ok(out.warnings.some((w) => w.code === 'redact-font-outlines'), JSON.stringify(out.warnings));
    const after = inspect(out.bytes);
    // Recorded limitation: the font program and ToUnicode map are untouched, so the rare characters are still listed.
    assert.equal(after.outlines, before.outlines, 'font program not rewritten');
    assert.ok(after.mapped.includes('ՔՕΩ'), 'ToUnicode still maps the characters of the removed text (known residual, warned about)');
  });
});
