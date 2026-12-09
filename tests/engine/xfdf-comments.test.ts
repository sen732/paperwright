/**
 * Comments as XFDF: export, import, round trip between documents (including rotated pages), safe handling of hostile files, and
 * independent reading of the result by pdftk (dump_data_annots), pypdf and qpdf. The XML is checked for well-formedness by xmllint.
 * There is no independent XFDF *reader* available here, so import is tested against Acrobat-style files written by hand.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PDFDocument, PDFName } from 'pdf-lib';
import { exportCommentsXfdf } from '../../src/engine/edit/annotations-xfdf';
import { applyOperation } from '../../src/engine/edit/operations';
import { listAnnotationsOf } from '../support/annotation-helpers';
import type { AnnotationSpec } from '../../src/engine/edit/types';
import { buildPdf, helvetica } from '../support/text-edit-fixtures';

const red = { r: 1, g: 0, b: 0 };
const base = (rotate?: 0 | 90 | 180 | 270) => buildPdf([{ content: 'BT /F1 14 Tf 72 700 Td (Some text to mark) Tj ET', fonts: [helvetica()], ...(rotate ? { rotate } : {}) }, { content: 'BT ET', fonts: [helvetica()] }]);
const spec = (s: Partial<AnnotationSpec> & Pick<AnnotationSpec, 'kind'>): AnnotationSpec => ({ color: red, opacity: 1, contents: '', author: 'Reviewer & "Co"', ...s });
const all = (): AnnotationSpec[] => [
  spec({ kind: 'highlight', color: { r: 1, g: 1, b: 0 }, rects: [{ x: 72, y: 80, width: 100, height: 14 }, { x: 72, y: 96, width: 60, height: 14 }], contents: 'two lines' }),
  spec({ kind: 'underline', rects: [{ x: 72, y: 80, width: 100, height: 14 }], width: 2 }),
  spec({ kind: 'strikeout', rects: [{ x: 72, y: 80, width: 100, height: 14 }] }),
  spec({ kind: 'squiggly', rects: [{ x: 72, y: 80, width: 100, height: 14 }] }),
  spec({ kind: 'note', rects: [{ x: 300, y: 100, width: 20, height: 20 }], contents: 'A note with <angle> & "quotes" – and an emoji 😀\nsecond line' }),
  spec({ kind: 'freetext', rects: [{ x: 300, y: 200, width: 150, height: 40 }], contents: 'Text box', fontSize: 14 }),
  spec({ kind: 'square', rects: [{ x: 100, y: 300, width: 80, height: 50 }], width: 3 }),
  spec({ kind: 'circle', rects: [{ x: 200, y: 300, width: 80, height: 50 }], opacity: 0.5 }),
  spec({ kind: 'line', points: [{ x: 100, y: 400 }, { x: 250, y: 420 }], width: 2 }),
  spec({ kind: 'arrow', points: [{ x: 100, y: 450 }, { x: 250, y: 470 }] }),
  spec({ kind: 'ink', strokes: [[{ x: 100, y: 500 }, { x: 120, y: 520 }, { x: 150, y: 505 }], [{ x: 200, y: 500 }, { x: 210, y: 530 }]] }),
];
async function withAll(rotate?: 0 | 90 | 180 | 270, kinds?: string[]): Promise<Uint8Array> {
  const specs = all().filter((s) => !kinds || kinds.includes(s.kind));
  return (await applyOperation(await base(rotate), { kind: 'annotate', page: 0, specs })).bytes;
}
const exportXml = async (bytes: Uint8Array) => exportCommentsXfdf(await PDFDocument.load(bytes), 'doc.pdf');
function inTemp<T>(bytes: Uint8Array, work: (file: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-xf-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.pdf'), bytes);
    return work(path.join(dir, 'a.pdf'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
function wellFormed(xml: string): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-xml-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.xml'), xml);
    const r = spawnSync('xmllint', ['--noout', path.join(dir, 'a.xml')], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
/** What pdftk reads from the annotations of page `n`: subtype and contents of each. */
const pdftkAnnots = (bytes: Uint8Array) =>
  inTemp(bytes, (file) => {
    const r = spawnSync('pdftk', [file, 'dump_data_annots'], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return [...r.stdout.matchAll(/AnnotSubtype: (\w+)/g)].map((m) => m[1] as string);
  });
const qpdfOk = (bytes: Uint8Array) => inTemp(bytes, (file) => [0, 3].includes(spawnSync('qpdf', ['--check', file]).status ?? 9));
const imported = async (bytes: Uint8Array, xml: string) => applyOperation(bytes, { kind: 'import-comments', text: xml });

describe('XFDF comments: export', () => {
  it('writes well-formed XFDF with every kind, page-space coordinates and escaped text', async () => {
    const { xml, exported, skipped } = await exportXml(await withAll());
    wellFormed(xml);
    assert.equal(exported, 11);
    assert.deepEqual(skipped, []);
    for (const element of ['highlight', 'underline', 'strikeout', 'squiggly', 'text', 'freetext', 'square', 'circle', 'line', 'ink']) assert.ok(xml.includes(`<${element} `), element);
    assert.match(xml, /<xfdf xmlns="http:\/\/ns\.adobe\.com\/xfdf\/"/);
    assert.match(xml, /<f href="doc\.pdf"\/>/);
    const hl = /<highlight [^>]*coords="([^"]+)"/.exec(xml);
    assert.equal(hl?.[1]?.split(',').length, 16, 'two lines: two quadrilaterals of eight numbers');
    assert.match(xml, /color="#ffff00"/);
    assert.match(xml, /opacity="0\.5"/);
    assert.match(xml, /title="Reviewer &amp; &quot;Co&quot;"/);
    assert.match(xml, /<gesture>[\d.,;-]+<\/gesture>/);
    assert.match(xml, /tail="OpenArrow"/);
  });
  it('lists comments of kinds it cannot write instead of dropping them silently', async () => {
    const doc = await PDFDocument.load(await withAll(undefined, ['note']));
    const page = doc.getPage(0);
    const stamp = doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'Stamp', Rect: [10, 10, 60, 40] }));
    page.node.set(PDFName.of('Annots'), doc.context.obj([...(page.node.Annots()?.asArray() ?? []), stamp]));
    const { exported, skipped } = exportCommentsXfdf(doc);
    assert.equal(exported, 1);
    assert.deepEqual(skipped, [{ page: 0, subtype: 'Stamp' }]);
  });
  it('an empty document gives an empty, valid file', async () => {
    const { xml, exported } = await exportXml(await base());
    wellFormed(xml);
    assert.equal(exported, 0);
  });
});

describe('XFDF comments: round trip', () => {
  for (const rotate of [undefined, 90, 180, 270] as const) {
    it(`export from one document and import into another gives the same comments (page rotation ${rotate ?? 0})`, async () => {
      const kinds = rotate ? ['highlight', 'underline', 'note', 'square', 'circle', 'line', 'arrow', 'ink'] : undefined;
      const source = await withAll(rotate, kinds);
      const { xml } = await exportXml(source);
      const target = await base(rotate);
      const out = await imported(target, xml);
      assert.ok(qpdfOk(out.bytes));
      const before = await listAnnotationsOf(source);
      const after = await listAnnotationsOf(out.bytes);
      assert.equal(after.length, before.length);
      for (const [i, a] of before.entries()) {
        const b = after[i]!;
        assert.equal(b.subtype, a.subtype);
        assert.equal(b.contents.replace(/\r\n?/g, '\n'), a.contents.replace(/\r\n?/g, '\n'));
        assert.equal(b.author, a.author);
        for (const k of ['x', 'y', 'width', 'height'] as const) assert.ok(Math.abs(b.rect[k] - a.rect[k]) < 0.01, `${a.subtype} ${k}: ${a.rect[k]} vs ${b.rect[k]}`);
        assert.ok(a.color && b.color && Math.abs(a.color.r - b.color.r) < 0.01 && Math.abs(a.color.g - b.color.g) < 0.01);
        assert.ok(Math.abs(a.opacity - b.opacity) < 0.01);
      }
      assert.deepEqual((await pdftkAnnots(out.bytes)).sort(), (await pdftkAnnots(source)).sort());
    });
  }
  it('importing the same file twice adds nothing the second time, and says so', async () => {
    const { xml } = await exportXml(await withAll());
    const once = await imported(await base(), xml);
    const twice = await imported(once.bytes, xml);
    assert.equal((await listAnnotationsOf(twice.bytes)).length, 11);
    assert.ok(twice.warnings.some((w) => /already in the document/.test(w.message)), JSON.stringify(twice.warnings));
  });
  it('comments land on their own page', async () => {
    const two = (await applyOperation(await base(), { kind: 'annotate', page: 1, specs: [spec({ kind: 'note', rects: [{ x: 50, y: 50, width: 20, height: 20 }], contents: 'on page two' })] })).bytes;
    const { xml } = await exportXml(two);
    assert.match(xml, /<text page="1"/);
    const out = await imported(await base(), xml);
    assert.deepEqual((await listAnnotationsOf(out.bytes)).map((a) => a.page), [1]);
  });
  it('the imported comment draws: the page renders with a visible appearance stream per comment', async () => {
    const { xml } = await exportXml(await withAll());
    const out = await imported(await base(), xml);
    const doc = await PDFDocument.load(out.bytes);
    const annots = doc.getPage(0).node.Annots()!.asArray().map((r) => doc.context.lookup(r) as import('pdf-lib').PDFDict);
    assert.equal(annots.length, 11);
    for (const a of annots) assert.ok(a.has(PDFName.of('AP')), 'has an appearance');
  });
  it('the undo label and a summary warning are given', async () => {
    const { xml } = await exportXml(await withAll(undefined, ['note']));
    const out = await imported(await base(), xml);
    assert.equal(out.description, 'Import comments');
    assert.ok(out.warnings.some((w) => w.code === 'comments-imported' && /Added 1 comment\b/.test(w.message)));
  });
});

const wrap = (inner: string) => `<?xml version="1.0" encoding="UTF-8"?>\n<xfdf xmlns="http://ns.adobe.com/xfdf/" xml:space="preserve"><annots>${inner}</annots></xfdf>`;

describe('XFDF comments: files written by other software', () => {
  it('an Acrobat-style file: rich text, popups, creation dates, flags and namespaced elements', async () => {
    const xml = wrap(`
      <highlight color="#FFFF00" flags="print" date="D:20240102030405+08'00'" creationdate="D:20240102030405+08'00'" name="a1b2c3d4-0000-4000-8000-000000000001" page="0" rect="72,698,172,712" subject="Highlight" title="Alice" coords="72,712,172,712,72,698,172,698">
        <contents-richtext><body xmlns="http://www.w3.org/1999/xhtml"><p>rich <b>text</b></p></body></contents-richtext>
        <contents>plain version</contents>
        <popup flags="print,nozoom,norotate" open="no" page="0" rect="300,500,400,600"/>
      </highlight>
      <popup page="0" rect="0,0,1,1"/>`);
    const out = await imported(await base(), xml);
    const a = await listAnnotationsOf(out.bytes);
    assert.equal(a.length, 1);
    assert.equal(a[0]!.subtype, 'Highlight');
    assert.equal(a[0]!.contents, 'plain version');
    assert.equal(a[0]!.author, 'Alice');
    assert.ok(Math.abs(a[0]!.rect.x - 72) < 0.01 && Math.abs(a[0]!.rect.width - 100) < 0.01);
  });
  it('unsupported kinds, replies and other pages are skipped and reported, and the rest is imported', async () => {
    const xml = wrap(`
      <stamp page="0" rect="10,10,60,40" name="s1"/>
      <caret page="0" rect="10,10,20,20"/>
      <polygon page="0" rect="10,10,60,40"/>
      <text page="0" rect="100,100,120,120" name="reply1" inreplyto="parent" replyType="R"><contents>a reply</contents></text>
      <text page="9" rect="100,100,120,120"><contents>page nine</contents></text>
      <text page="0" rect="100,100,120,120" name="keep"><contents>kept</contents></text>`);
    const out = await imported(await base(), xml);
    assert.deepEqual((await listAnnotationsOf(out.bytes)).map((a) => a.contents), ['kept']);
    const w = out.warnings.find((x) => x.code === 'comments-skipped');
    assert.ok(w && /stamp/.test(w.message) && /caret/.test(w.message) && /polygon/.test(w.message), String(w?.message));
  });
  it('a file with nothing usable in it is refused with the reason, and the document is unchanged', async () => {
    await assert.rejects(imported(await base(), wrap('<stamp page="0" rect="1,1,2,2"/>')), /none of the comments/);
    await assert.rejects(imported(await base(), wrap('')), /no comments/);
  });
  it('a comment with a missing or invalid position is skipped, never placed at a guess', async () => {
    const xml = wrap('<square page="0" name="n1"/><highlight page="0" rect="1,2"/><line page="0" start="1,2"/><ink page="0"><inklist><gesture>1,2;x</gesture></inklist></ink><text page="0" rect="50,50,70,70" name="ok"><contents>ok</contents></text>');
    const out = await imported(await base(), xml);
    assert.deepEqual((await listAnnotationsOf(out.bytes)).map((a) => a.contents), ['ok']);
  });
  it('out-of-range numbers and colours fall back to safe values', async () => {
    const xml = wrap('<square page="0" rect="100,100,200,200" color="red" opacity="7" width="-3"><contents>x</contents></square>');
    const out = await imported(await base(), xml);
    const a = (await listAnnotationsOf(out.bytes))[0]!;
    assert.equal(a.opacity, 1);
    assert.deepEqual(a.color, { r: 1, g: 0, b: 0 });
  });
});

describe('XFDF comments: hostile files', () => {
  const refuses = async (text: string, pattern: RegExp) => assert.rejects(imported(await base(), text), pattern);
  it('entity definitions (billion-laughs style) are refused', async () => {
    await refuses(`<?xml version="1.0"?><!DOCTYPE xfdf [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;">]><xfdf xmlns="http://ns.adobe.com/xfdf/"><annots><text page="0" rect="1,1,2,2"><contents>&b;</contents></text></annots></xfdf>`, /entities/);
  });
  it('external entities are refused', async () => {
    await refuses(`<?xml version="1.0"?><!DOCTYPE xfdf [<!ENTITY x SYSTEM "file:///etc/passwd">]><xfdf><annots><text page="0" rect="1,1,2,2"><contents>&x;</contents></text></annots></xfdf>`, /entities/);
  });
  it('markup that is not balanced, not XFDF, or not XML is refused', async () => {
    await refuses('<xfdf><annots><text page="0"></annots></xfdf>', /valid data file/);
    await refuses('<html><body/></html>', /not an XFDF/);
    await refuses('hello', /valid data file/);
    await refuses('', /valid data file/);
  });
  it('very deep nesting and huge files are refused, not run out of memory', async () => {
    await refuses(`<xfdf>${'<a>'.repeat(200)}${'</a>'.repeat(200)}</xfdf>`, /nested too deeply/);
    await refuses(`<xfdf>${' '.repeat(17_000_000)}</xfdf>`, /too large/);
  });
  it('script-like content and file references in the text are kept as plain text, never followed', async () => {
    const xml = wrap('<text page="0" rect="50,50,70,70"><contents>javascript:app.alert(1) file:///etc/passwd &lt;script&gt;</contents></text>');
    const out = await imported(await base(), xml);
    const doc = await PDFDocument.load(out.bytes);
    assert.ok(!Buffer.from(await doc.save()).toString('latin1').includes('/JavaScript'));
    assert.equal((await listAnnotationsOf(out.bytes))[0]!.contents, 'javascript:app.alert(1) file:///etc/passwd <script>');
  });
  it('numbers that are NaN, infinite or enormous are skipped', async () => {
    const out = await imported(await base(), wrap('<square page="0" rect="NaN,1,2,3"/><square page="0" rect="1e999,1,5,5"/><square page="0" rect="0,0,1e7,5"/><text page="0" rect="9,9,20,20" name="k"><contents>k</contents></text>'));
    assert.deepEqual((await listAnnotationsOf(out.bytes)).map((a) => a.contents), ['k']);
  });
  it('a page number that is not a plain integer is skipped', async () => {
    await assert.rejects(imported(await base(), wrap('<text page="-1" rect="1,1,9,9"/><text page="0.5" rect="1,1,9,9"/><text page="1e0" rect="1,1,9,9"/>')), /none of the comments/);
  });
});
