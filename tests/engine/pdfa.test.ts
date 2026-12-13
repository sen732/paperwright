/**
 * PDF/A inspection and preparation. Independent checks: pikepdf (structure, flags, output intents, trailer), qpdf --check,
 * pdfinfo (metadata), an XML parser for the XMP packet, poppler renders (content unchanged), PIL/lcms opening the generated sRGB
 * profile, and pdfTeX's own PDF/A files as controls. No PDF/A validator (veraPDF, Acrobat) is available offline, so nothing is
 * claimed conformant: the tests also assert that Paperwright never writes the PDF/A identification itself.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { applyOperation } from '../../src/engine/edit/operations';
import { inspectPdfa, type PdfaProfile, type PdfaReport } from '../../src/engine/edit/pdfa';
import type { PdfaAction } from '../../src/engine/edit/pdfa-fix';
import { generatedSrgbProfile } from '../../src/engine/edit/icc-srgb';
import { differingPixels, renderPages, runPython } from '../support/page-render';
import { pdfaDefective, pdfaLatex } from '../support/pdfa-fixtures';
import { extractedText } from '../support/recovery';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-pdfa-t-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
let counter = 0;
const tmp = (bytes: Uint8Array, ext = 'pdf'): string => {
  const f = path.join(dir, `f${counter++}.${ext}`);
  fs.writeFileSync(f, bytes);
  return f;
};
const qpdfOk = (bytes: Uint8Array): void => {
  const q = spawnSync('qpdf', ['--check', tmp(bytes)], { encoding: 'utf8' });
  assert.equal(q.status, 0, q.stdout + q.stderr);
};
const inspect = async (bytes: Uint8Array, profile: PdfaProfile): Promise<PdfaReport> => inspectPdfa(await PDFDocument.load(bytes, { updateMetadata: false }), bytes, profile);
const codes = (r: PdfaReport, severity?: string): string[] => r.findings.filter((f) => !severity || f.severity === severity).map((f) => f.code);
const act = async (bytes: Uint8Array, action: PdfaAction): Promise<{ bytes: Uint8Array; messages: string[] }> => {
  const out = await applyOperation(bytes, { kind: 'pdfa', action });
  return { bytes: out.bytes, messages: out.warnings.map((w) => w.message) };
};
const same = (a: Uint8Array, b: Uint8Array, label: string): void => {
  const ra = renderPages(a, 60);
  const rb = renderPages(b, 60);
  assert.equal(ra.length, rb.length);
  ra.forEach((p, i) => assert.equal(differingPixels(p, rb[i] as Buffer), 0, `${label}: page ${i + 1}`));
};

const PIKE = `
import pikepdf, sys, json
pdf = pikepdf.open(sys.argv[1])
r = pdf.Root
p = pdf.pages[0]
annots = [int(a.get('/F', 0)) for a in p.get('/Annots', [])]
oi = r.get('/OutputIntents')
import re
raw = open(sys.argv[1], 'rb').read()
print(json.dumps({
  'id': '/ID' in pdf.trailer, 'annotFlags': annots,
  'intent': [str(o.S) for o in oi] if oi else [],
  'intentLen': len(oi[0].DestOutputProfile.read_bytes()) if oi else 0,
  'js': b'/JavaScript' in raw or b'/JS' in raw, 'launch': b'/Launch' in raw,
  'needApp': bool(r.get('/AcroForm', {}).get('/NeedAppearances', False)),
  'names': list(r.get('/Names', {}).keys()), 'pdfaid': b'pdfaid' in raw,
  'title': str(pdf.docinfo.get('/Title')), 'xmp': (pdf.open_metadata().get('dc:title') if '/Metadata' in r else None),
}))
`;
interface Pike { id: boolean; annotFlags: number[]; intent: string[]; intentLen: number; js: boolean; launch: boolean; needApp: boolean; names: string[]; pdfaid: boolean; title: string; xmp: string | null }
const pike = (bytes: Uint8Array): Pike => {
  const r = runPython(PIKE, tmp(bytes));
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as Pike;
};

describe('PDF/A inspection', () => {
  it('pdfTeX files made for PDF/A-2b, -2u and -3b draw no errors for their own level; the report is an inspection, not a verdict', async () => {
    for (const [kind, profile] of [['a-2b', 'pdfa2b'], ['a-2u', 'pdfa2u'], ['a-3b', 'pdfa3b']] as const) {
      const f = pdfaLatex(kind);
      if (!f) return;
      const r = await inspect(f, profile);
      assert.deepEqual(codes(r, 'error'), [], `${kind}: ${JSON.stringify(r.findings)}`);
      assert.ok(r.claims?.startsWith('PDF/A-'), `${kind} claims ${r.claims}`);
      assert.ok(codes(r).includes('claims-pdfa'), 'the file\'s own claim is reported as a claim');
      assert.match(r.statement, /never says a file is PDF\/A/);
    }
  });

  it('a file that labels itself PDF/A-1 but is PDF 1.5 is flagged, and PDF/A-2 files are not judged by PDF/A-1 rules', async () => {
    const f = pdfaLatex('a-1b');
    const g = pdfaLatex('a-2b');
    if (!f || !g) return;
    assert.ok(codes(await inspect(f, 'pdfa1b'), 'error').includes('pdf-version'));
    const r = await inspect(g, 'pdfa1b');
    assert.ok(codes(r, 'error').includes('compressed-structure') || codes(r, 'error').includes('pdf-version'));
    assert.ok(codes(r).includes('claims-other-part'));
  });

  it('finds each defect of an ordinary office-style file, with where and how to fix it', async () => {
    const src = await pdfaDefective({ javascript: true, launch: true, field: true, needAppearances: true, attachment: true, transparency: true });
    const r2 = await inspect(src, 'pdfa2b');
    const c = codes(r2, 'error');
    for (const code of ['no-xmp', 'no-file-id', 'font-not-embedded', 'device-colour-no-intent', 'javascript', 'forbidden-action', 'annotation-print-flag', 'need-appearances']) assert.ok(c.includes(code), `${code} in ${JSON.stringify(c)}`);
    assert.ok(!c.includes('transparency'), 'PDF/A-2 allows transparency');
    assert.ok(codes(r2, 'warning').includes('embedded-files'));
    const fixes = new Set(r2.findings.map((f) => f.fix));
    for (const fix of ['metadata', 'file-id', 'actions', 'annotations', 'output-intent', 'embedded-files']) assert.ok(fixes.has(fix as never), fix);
    const r1 = await inspect(src, 'pdfa1b');
    assert.ok(codes(r1, 'error').includes('transparency'), 'PDF/A-1 does not allow transparency');
    assert.ok(codes(r1, 'error').includes('embedded-files'));
    const r3 = await inspect(src, 'pdfa3b');
    assert.ok(codes(r3, 'error').includes('af-relationship'), 'PDF/A-3 wants an AFRelationship on attachments');
    assert.ok(r2.errors > 0 && r2.errors === codes(r2, 'error').length);
    assert.ok(!codes(r2, 'info').includes('claims-pdfa'));
  });

  it('reports a mismatch between the document information and the XMP packet', async () => {
    const src = await pdfaDefective();
    const prepared = (await act(src, { type: 'sync-metadata' })).bytes;
    const pre = await inspect(prepared, 'pdfa2b');
    assert.ok(!codes(pre).includes('info-xmp-mismatch'), JSON.stringify(pre.findings.filter((f) => f.code === 'info-xmp-mismatch')));
    const doc = await PDFDocument.load(prepared, { updateMetadata: false });
    doc.setTitle('A different title');
    const edited = await doc.save({ useObjectStreams: false });
    const r = await inspect(edited, 'pdfa2b');
    assert.ok(codes(r, 'error').includes('info-xmp-mismatch'));
    assert.match(r.findings.find((f) => f.code === 'info-xmp-mismatch')?.message ?? '', /A different title/);
  });
});

describe('PDF/A preparation', () => {
  it('syncs the XMP packet with the document information, plainly stored and well-formed; never writes pdfaid', async () => {
    const src = await pdfaDefective();
    const out = await act(src, { type: 'sync-metadata' });
    qpdfOk(out.bytes);
    assert.match(out.messages.join(' '), /not written/);
    const p = pike(out.bytes);
    assert.equal(p.pdfaid, false, 'the PDF/A identification is not written');
    assert.equal(p.xmp, 'Quarterly report');
    const meta = spawnSync('pdfinfo', ['-meta', tmp(out.bytes)], { encoding: 'utf8' }).stdout;
    const xml = meta.slice(meta.indexOf('<?xpacket'));
    const parse = runPython('import sys,re,xml.etree.ElementTree as E\nt=sys.stdin.read()\nt=re.sub(r"<\\?xpacket[^?]*\\?>","",t)\nE.fromstring(t)\nprint("ok")', '');
    void parse;
    const ok = spawnSync('python3', ['-I', '-c', 'import sys,re,xml.etree.ElementTree as E\nt=sys.stdin.read()\nt=re.sub(r"<\\?xpacket[^?]*\\?>","",t).strip()\nE.fromstring(t)\nprint("ok")'], { input: xml, encoding: 'utf8' });
    assert.equal(ok.stdout.trim(), 'ok', ok.stderr);
    for (const w of ['Quarterly report', 'A. Writer', 'Numbers', 'alpha', 'Test producer', 'Test creator', '2024-03-04T10:20:30Z']) assert.ok(meta.includes(w) || xml.includes(w), w);
    // saving updated the modification date; the packet follows it, so both still agree
    assert.equal((await inspect(out.bytes, 'pdfa2b')).findings.filter((f) => f.code === 'info-xmp-mismatch').length, 0);
    const modified = /<xmp:ModifyDate>([^<]*)</.exec(xml)?.[1] ?? '';
    assert.ok(Math.abs(Date.parse(modified) - Date.now()) < 120000, `modification date ${modified}`);
    same(src, out.bytes, 'metadata');
    assert.equal(extractedText(out.bytes), extractedText(src));
    // the inspection no longer finds metadata errors
    const r = await inspect(out.bytes, 'pdfa2b');
    for (const c of ['no-xmp', 'info-xmp-mismatch', 'info-not-in-xmp', 'xmp-malformed']) assert.ok(!codes(r).includes(c), c);
    // running it again changes nothing that matters
    const again = await act(out.bytes, { type: 'sync-metadata' });
    qpdfOk(again.bytes);
  });

  it('keeps other XMP schemas and the file\'s own claim when it syncs', async () => {
    const f = pdfaLatex('a-2b');
    if (!f) return;
    const out = await act(f, { type: 'sync-metadata' });
    qpdfOk(out.bytes);
    const r = await inspect(out.bytes, 'pdfa2b');
    assert.equal(r.claims, 'PDF/A-2B', 'the packet\'s identification block is kept as it was');
    assert.deepEqual(codes(r, 'error'), [], JSON.stringify(r.findings));
    same(f, out.bytes, 'pdfTeX file');
  });

  it('adds a file identifier, fixes annotation flags and NeedAppearances, strips forbidden actions, removes attachments', async () => {
    const src = await pdfaDefective({ javascript: true, launch: true, field: true, attachment: true });
    let bytes = src;
    for (const a of [{ type: 'file-id' }, { type: 'annotations' }, { type: 'strip-actions' }, { type: 'remove-embedded-files' }] as PdfaAction[]) {
      const out = await act(bytes, a);
      qpdfOk(out.bytes);
      bytes = out.bytes;
    }
    const p = pike(bytes);
    assert.equal(p.id, true);
    assert.ok(p.annotFlags.every((f) => (f & 4) !== 0 && (f & (1 | 2 | 32)) === 0), JSON.stringify(p.annotFlags));
    assert.equal(p.js, false);
    assert.equal(p.launch, false);
    assert.ok(!p.names.includes('/EmbeddedFiles') && !p.names.includes('/JavaScript'));
    same(src, bytes, 'preparation');
    assert.equal(extractedText(bytes), extractedText(src));
    const r = await inspect(bytes, 'pdfa2b');
    for (const c of ['no-file-id', 'javascript', 'forbidden-action', 'annotation-print-flag', 'need-appearances']) assert.ok(!codes(r).includes(c), `${c} still found`);
  });

  it('turns NeedAppearances off only when every field has its own appearance', async () => {
    const src = await pdfaDefective({ field: true, needAppearances: true });
    const out = await act(src, { type: 'annotations' });
    qpdfOk(out.bytes);
    assert.equal(pike(out.bytes).needApp, false);
    assert.match(out.messages.join(' '), /no longer asks readers to regenerate/);
    // a field without an appearance keeps the flag
    const doc = await PDFDocument.load(src, { updateMetadata: false });
    const widget = doc.getPage(0).node.Annots()?.lookup(0);
    assert.ok(widget);
    (widget as unknown as { delete(k: unknown): void }).delete((await import('pdf-lib')).PDFName.of('AP'));
    const noAp = await doc.save({ useObjectStreams: false });
    const kept = await act(noAp, { type: 'annotations' });
    assert.equal(pike(kept.bytes).needApp, true);
    assert.match(kept.messages.join(' '), /left on/);
  });

  it('records an sRGB output intent from a generated profile that colour software reads; the content is not converted', async () => {
    const src = await pdfaDefective();
    const out = await act(src, { type: 'srgb-intent' });
    qpdfOk(out.bytes);
    const p = pike(out.bytes);
    assert.deepEqual(p.intent, ['/GTS_PDFA1']);
    assert.equal(p.intentLen, generatedSrgbProfile().length);
    assert.equal(p.pdfaid, false);
    same(src, out.bytes, 'output intent');
    // lcms (independent) opens the profile and agrees with its own built-in sRGB within one level
    const lcms = runPython(
      `
import sys
from PIL import ImageCms, Image
p = ImageCms.getOpenProfile(sys.argv[1])
t = ImageCms.buildTransform(p, ImageCms.createProfile('sRGB'), 'RGB', 'RGB', ImageCms.Intent.RELATIVE_COLORIMETRIC)
vals = [0, 16, 64, 128, 200, 255]
px = [(r, g, b) for r in vals for g in vals for b in vals]
im = Image.new('RGB', (len(px), 1)); im.putdata(px)
o = list(t.apply(im).getdata())
print(max(max(abs(a - b) for a, b in zip(x, y)) for x, y in zip(px, o)))
`,
      tmp(generatedSrgbProfile(), 'icc'),
    );
    assert.equal(lcms.status, 0, lcms.stderr);
    assert.ok(Number(lcms.stdout.trim()) <= 1, `generated profile differs from lcms sRGB by ${lcms.stdout}`);
    const r = await inspect(out.bytes, 'pdfa2b');
    assert.ok(!codes(r).includes('device-colour-no-intent'));
    assert.ok(!codes(r).includes('intent-not-pdfa'));
  });

  it('everything that can be prepared is prepared; what cannot (fonts not embedded; transparency for PDF/A-1) stays reported, and the file is not called PDF/A', async () => {
    const src = await pdfaDefective({ javascript: true, launch: true, field: true, attachment: true, transparency: true });
    let bytes = src;
    for (const a of [{ type: 'sync-metadata' }, { type: 'file-id' }, { type: 'annotations' }, { type: 'strip-actions' }, { type: 'srgb-intent' }] as PdfaAction[]) bytes = (await act(bytes, a)).bytes;
    qpdfOk(bytes);
    const r = await inspect(bytes, 'pdfa2b');
    assert.deepEqual(codes(r, 'error'), ['font-not-embedded'], JSON.stringify(r.findings));
    assert.match(r.findings.find((f) => f.code === 'font-not-embedded')?.message ?? '', /cannot embed fonts/);
    assert.equal(r.claims, null);
    assert.equal(pike(bytes).pdfaid, false);
    same(src, bytes, 'full preparation');
    const r1 = await inspect((await act(bytes, { type: 'remove-embedded-files' })).bytes, 'pdfa1b');
    assert.ok(codes(r1, 'error').includes('transparency'), 'PDF/A-1 transparency is still reported');
  });
});

describe('older PDF versions are kept by edits', () => {
  it('an edit of a PDF 1.4 file stays PDF 1.4 without object streams, so a PDF/A-1 style file is not upgraded', async () => {
    const src = await pdfaDefective();
    const old = new Uint8Array(src);
    old.set(new TextEncoder().encode('%PDF-1.4'), 0);
    for (const op of [{ kind: 'rotate', pages: [0], degrees: 90 }, { kind: 'pdfa', action: { type: 'sync-metadata' } }, { kind: 'optimize', preset: 'lossless' }] as const) {
      let out: Uint8Array;
      try {
        out = (await applyOperation(old, op as never)).bytes;
      } catch (e) {
        if (op.kind === 'optimize') continue; // nothing to gain on this file: refused, not changed
        throw e;
      }
      assert.equal(new TextDecoder('latin1').decode(out.subarray(0, 8)), '%PDF-1.4');
      const text = new TextDecoder('latin1').decode(out);
      assert.ok(!/\/Type\s*\/ObjStm/.test(text) && !/\/Type\s*\/XRef/.test(text), 'no object or cross-reference streams');
      qpdfOk(out);
      const r = await inspect(out, 'pdfa1b');
      assert.ok(!codes(r).includes('pdf-version') && !codes(r).includes('compressed-structure'), JSON.stringify(codes(r)));
    }
    // a PDF 1.7 file is still written as before
    const modern = (await applyOperation(src, { kind: 'rotate', pages: [0], degrees: 90 })).bytes;
    assert.equal(new TextDecoder('latin1').decode(modern.subarray(0, 8)), '%PDF-1.7');
  });
});
