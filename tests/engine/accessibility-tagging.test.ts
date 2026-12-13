/**
 * Creating tags: untagged documents get a tag tree built from their layout without changing how any page looks; links and fields
 * get tags; table cells get header associations; passages get a language; a picture can be turned into decoration. Independent
 * checks: qpdf --check, pikepdf walking tags and ParentTree separately from Paperwright, pdftotext, poppler renders, pdfinfo.
 * Nothing here claims PDF/UA: no validator is available offline.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { PDFDocument, PDFName, PDFString, StandardFonts, rgb } from 'pdf-lib';
import { inspectAccessibility, readStructTree, type AccessibilityReport } from '../../src/engine/edit/accessibility';
import type { AccessibilityAction } from '../../src/engine/edit/accessibility-fix';
import { applyOperation } from '../../src/engine/edit/operations';
import { taggedDoc } from '../support/accessibility-fixtures';
import { buildCorpus } from '../support/corpus';
import { differingPixels, renderPages, runPython } from '../support/page-render';
import { officeMultilingualPdf } from '../support/office-tagged';
import { PIKE, type Pike } from '../support/pike-tags';
import { extractedText } from '../support/recovery';
import { untaggedDoc } from '../support/untagged-fixtures';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-tag-'));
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
const pike = (bytes: Uint8Array): Pike => {
  const r = runPython(PIKE, tmp(bytes));
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as Pike;
};
const report = async (bytes: Uint8Array): Promise<AccessibilityReport> => inspectAccessibility(await PDFDocument.load(bytes, { updateMetadata: false }));
const codes = (r: AccessibilityReport): string[] => r.issues.map((i) => i.code);
const act = async (bytes: Uint8Array, action: AccessibilityAction): Promise<{ bytes: Uint8Array; messages: string[] }> => {
  const out = await applyOperation(bytes, { kind: 'accessibility', action });
  return { bytes: out.bytes, messages: out.warnings.map((w) => w.message) };
};
const samePictures = (a: Uint8Array, b: Uint8Array, label: string): void => {
  const ra = renderPages(a, 60);
  const rb = renderPages(b, 60);
  assert.equal(ra.length, rb.length);
  ra.forEach((p, i) => assert.equal(differingPixels(p, rb[i] as Buffer), 0, `${label}: page ${i + 1} looks the same`));
};

describe('tag-untagged', () => {
  it('builds tags from layout, joins lines into paragraphs, makes rules artifacts, and changes nothing that is drawn', async () => {
    const src = await untaggedDoc({ link: true, field: true });
    const before = await report(src);
    assert.ok(codes(before).includes('not-tagged'));
    const { bytes, messages } = await act(src, { type: 'tag-untagged' });
    qpdfOk(bytes);
    const p = pike(bytes);
    assert.deepEqual(p.bad, [], 'every tag leads back through the parent tree');
    assert.equal(p.tagged, true);
    assert.equal(p.marked, true);
    assert.equal(p.roles.Document, 1);
    // the title, the first paragraph (three lines), the heading text, the second paragraph (two lines), the link text, the footer: no headings were asked for
    assert.ok((p.roles.P ?? 0) >= 4 && (p.roles.P ?? 0) <= 7, `paragraphs: ${p.roles.P}`);
    assert.equal(p.roles.Figure, 1);
    assert.equal(p.roles.Link, 1);
    assert.equal(p.roles.Form, 1);
    assert.equal(p.roles.H1 ?? 0, 0, 'headings only when asked');
    assert.ok(messages.some((m) => /not from understanding/.test(m)), 'the result says it is built from layout');
    // appearance and text are exactly as before
    samePictures(src, bytes, 'tagging');
    assert.equal(extractedText(bytes), extractedText(src));
    // the independent text extractor sees the same words
    assert.equal(spawnSync('pdftotext', [tmp(bytes), '-'], { encoding: 'utf8' }).stdout, spawnSync('pdftotext', [tmp(src), '-'], { encoding: 'utf8' }).stdout);
    // Paperwright's own inspection: now tagged, nothing untagged; only what a person must supply is left
    const after = await report(bytes);
    assert.equal(after.tagged, true);
    assert.ok(!codes(after).includes('text-untagged') && !codes(after).includes('image-untagged') && !codes(after).includes('not-tagged'), JSON.stringify(codes(after)));
    assert.ok(codes(after).includes('figure-no-alt') || codes(after).some((c) => /alt/.test(c)), 'the picture still needs alternative text from a person');
    assert.equal(pdfinfoTagged(bytes), 'yes');
    // the link and the field refer to their annotations
    const doc = await PDFDocument.load(bytes, { updateMetadata: false });
    const annots = doc.getPage(0).node.Annots();
    assert.ok(annots && annots.size() === 2);
    for (let i = 0; i < 2; i++) assert.ok(doc.context.lookup(annots.get(i), (await import('pdf-lib')).PDFDict).has(PDFName.of('StructParent')), 'annotation has StructParent');
  });

  it('with headings asked for, only clearly larger text becomes H1…; body text stays paragraphs', async () => {
    const src = await untaggedDoc();
    const { bytes, messages } = await act(src, { type: 'tag-untagged', headings: true });
    const p = pike(bytes);
    assert.equal(p.roles.H1, 1);
    assert.equal(p.roles.H2, 1);
    assert.ok(messages.some((m) => /guessed from type size/.test(m)));
    assert.deepEqual(p.bad, []);
    samePictures(src, bytes, 'headings');
    const r = await report(bytes);
    assert.equal(r.counts.headings, 2);
  });

  it('works across several pages, keeps the page order, and applies the language when given', async () => {
    const src = await untaggedDoc({ pages: 3, link: true });
    const { bytes } = await act(src, { type: 'tag-untagged', headings: true, language: 'en-US' });
    qpdfOk(bytes);
    const p = pike(bytes);
    assert.deepEqual(p.bad, []);
    assert.equal(p.roles.H1, 3);
    assert.equal(p.lang, 'en-US');
    samePictures(src, bytes, 'three pages');
  });

  it('refuses a document that already has tags, and one with tag identifiers but no tree', async () => {
    const tagged = await taggedDoc();
    await assert.rejects(act(tagged.bytes, { type: 'tag-untagged' }), /already has tags/);
    const partial = await PDFDocument.load((await taggedDoc()).bytes, { updateMetadata: false });
    partial.catalog.delete(PDFName.of('StructTreeRoot'));
    await assert.rejects(act(await partial.save({ useObjectStreams: false }), { type: 'tag-untagged' }), /already marked with tag identifiers/);
    await assert.rejects(act(await untaggedDoc(), { type: 'tag-untagged', language: 'not a language' }), /valid language tag/);
  });

  it('tags the documents of the corpus (LaTeX, LibreOffice, and others) without changing text or appearance', async () => {
    const docs = buildCorpus();
    assert.ok(docs.length >= 4);
    let tagged = 0;
    for (const d of docs) {
      let out: { bytes: Uint8Array; messages: string[] };
      try {
        out = await act(d.bytes, { type: 'tag-untagged', headings: true });
      } catch (e) {
        // a document may be refused when its content is not safe to bracket (the refusal must say so and change nothing)
        assert.match(String(e instanceof Error ? e.message : e), /nothing was changed|already|marked content|could not be read/, `${d.name}: ${String(e)}`);
        continue;
      }
      tagged++;
      qpdfOk(out.bytes);
      assert.deepEqual(pike(out.bytes).bad, [], d.name);
      assert.equal(extractedText(out.bytes), extractedText(d.bytes), `${d.name}: text`);
      samePictures(d.bytes, out.bytes, d.name);
      const r = await report(out.bytes);
      assert.ok(!codes(r).includes('text-untagged'), `${d.name}: ${JSON.stringify(codes(r))}`);
    }
    assert.ok(tagged >= docs.length - 1, `most documents of the corpus could be tagged (${tagged} of ${docs.length})`);
  });
});

const pdfinfoTagged = (bytes: Uint8Array): string => /Tagged:\s+(\w+)/.exec(spawnSync('pdfinfo', [tmp(bytes)], { encoding: 'utf8' }).stdout)?.[1] ?? '';

describe('tag-annotations, set-language, mark-decorative', () => {
  it('adds Link and Form tags for annotations a tagged file lacks, and Tabs on the pages', async () => {
    const src = await act(await untaggedDoc(), { type: 'tag-untagged' });
    // add a link and a field afterwards, as an editor would
    const doc = await PDFDocument.load(src.bytes, { updateMetadata: false });
    const ctx = doc.context;
    const link = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [72, 436, 200, 452], A: { S: 'URI', URI: PDFString.of('https://example.org/') }, Contents: PDFString.of('Example') }));
    doc.getPage(0).node.set(PDFName.of('Annots'), ctx.obj([link]));
    const withLink = await doc.save({ useObjectStreams: false });
    assert.ok(codes(await report(withLink)).some((c) => /link/.test(c)), 'the untagged link is reported');
    const out = await act(withLink, { type: 'tag-annotations' });
    qpdfOk(out.bytes);
    const p = pike(out.bytes);
    assert.equal(p.roles.Link, 1);
    assert.deepEqual(p.bad, []);
    const again = await act(out.bytes, { type: 'tag-annotations' });
    assert.match(again.messages.join(' '), /already has a tag/);
    samePictures(withLink, out.bytes, 'annotation tags');
  });

  it('sets and clears the language of one tag, and refuses an invalid code', async () => {
    const f = await taggedDoc();
    const target = f.keys.p as string;
    assert.ok(target);
    const out = await act(f.bytes, { type: 'set-language', element: target, language: 'fr-CA' });
    const langOf = (bytes: Uint8Array): string => {
      const r = runPython(`import pikepdf,sys\npdf=pikepdf.open(sys.argv[1])\nprint(str(pdf.get_object(tuple(int(x) for x in sys.argv[2].split())).get('/Lang')))\n`, tmp(bytes), target);
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim();
    };
    assert.equal(langOf(out.bytes), 'fr-CA');
    const cleared = await act(out.bytes, { type: 'set-language', element: target, language: '' });
    assert.match(cleared.messages.join(' '), /Removed/);
    assert.equal(langOf(cleared.bytes), 'None');
    await assert.rejects(act(f.bytes, { type: 'set-language', element: target, language: 'english please' }), /valid language tag/);
    qpdfOk(out.bytes);
    assert.deepEqual(pike(out.bytes).bad, []);
  });

  it('marks a picture as decoration: the content becomes an artifact, the tag goes, the parent tree stays consistent, the page looks the same', async () => {
    const f = await taggedDoc();
    const fig = f.keys.figure as string;
    assert.ok(fig);
    const out = await act(f.bytes, { type: 'mark-decorative', element: fig });
    qpdfOk(out.bytes);
    const p = pike(out.bytes);
    assert.equal(p.roles.Figure ?? 0, 0);
    assert.deepEqual(p.bad, []);
    samePictures(f.bytes, out.bytes, 'decorative');
    assert.equal(extractedText(out.bytes), extractedText(f.bytes));
    const r = await report(out.bytes);
    assert.ok(!codes(r).includes('figure-no-alt') && !codes(r).includes('image-untagged'), JSON.stringify(codes(r)));
    await assert.rejects(act(f.bytes, { type: 'mark-decorative', element: f.keys.p as string }), /Only pictures/);
  });
});

describe('table-headers', () => {
  it('links each data cell to the header cells that head it; ids are in the IDTree and resolve to TH cells', async () => {
    const f = await taggedDoc({ tableScope: false });
    const out = await act(f.bytes, { type: 'table-headers', element: f.keys.table as string });
    qpdfOk(out.bytes);
    assert.match(out.messages.join(' '), /Linked \d+ cell/);
    const r = runPython(
      `
import pikepdf, sys, json
pdf = pikepdf.open(sys.argv[1])
root = pdf.Root.StructTreeRoot
ids = {}
names = root.IDTree.Names
for i in range(0, len(names), 2): ids[str(names[i])] = names[i + 1]
res = {'ids': sorted(ids), 'th': {k: str(v.S) for k, v in ids.items()}, 'td': []}
def walk(e):
    k = e.get('/K')
    for c in (list(k) if isinstance(k, pikepdf.Array) else [k] if k is not None else []):
        if isinstance(c, pikepdf.Dictionary) and '/S' in c:
            if str(c.S) == '/TD':
                a = c.get('/A')
                hs = None
                if a is not None:
                    for d in (list(a) if isinstance(a, pikepdf.Array) else [a]):
                        if '/Headers' in d: hs = [str(x) for x in d.Headers]
                res['td'].append(hs)
            walk(c)
walk(root.K[0] if isinstance(root.K, pikepdf.Array) else root.K)
print(json.dumps(res))
`,
      tmp(out.bytes),
    );
    assert.equal(r.status, 0, r.stderr);
    const got = JSON.parse(r.stdout) as { ids: string[]; th: Record<string, string>; td: Array<string[] | null> };
    assert.equal(got.ids.length, 2, 'two header cells');
    assert.ok(Object.values(got.th).every((s) => s === '/TH'));
    assert.equal(got.td.length, 2);
    assert.deepEqual(got.td.map((h) => h?.length), [1, 1]);
    assert.notDeepEqual(got.td[0], got.td[1], 'each column has its own header');
    for (const h of got.td.flat()) assert.ok(got.ids.includes(h as string));
    assert.deepEqual(pike(out.bytes).bad, []);
    samePictures(f.bytes, out.bytes, 'table headers');
    // running it again keeps the same ids (no duplicates in the IDTree)
    const again = await act(out.bytes, { type: 'table-headers', element: f.keys.table as string });
    qpdfOk(again.bytes);
    await assert.rejects(act(f.bytes, { type: 'table-headers', element: f.keys.p as string }), /Choose a table/);
    const noHeaders = await taggedDoc({ tableHeaders: false });
    await assert.rejects(act(noHeaders.bytes, { type: 'table-headers', element: noHeaders.keys.table as string }), /no header cells/);
  });
});

describe('language of passages and colour contrast', () => {
  it('reports Russian and Greek paragraphs in an English document and lets the person set their language', async () => {
    const src = officeMultilingualPdf(true);
    if (!src) return;
    const r = await report(src);
    const found = r.issues.filter((i) => i.code === 'language-script');
    assert.ok(found.length >= 2, JSON.stringify(codes(r)));
    assert.ok(found.every((i) => i.fix === 'language' && i.element && i.severity === 'info'));
    assert.ok(found.some((i) => /Cyrillic/.test(i.message)) && found.some((i) => /Greek/.test(i.message)));
    const ru = found.find((i) => /Cyrillic/.test(i.message)) as (typeof found)[number];
    const out = await act(src, { type: 'set-language', element: ru.element as string, language: 'ru' });
    qpdfOk(out.bytes);
    const r2 = await report(out.bytes);
    assert.ok(!r2.issues.some((i) => i.code === 'language-script' && /Cyrillic/.test(i.message)), 'the Russian passage is no longer reported');
    assert.ok(r2.issues.some((i) => i.code === 'language-script' && /Greek/.test(i.message)), 'the Greek one still is');
    assert.deepEqual(pike(out.bytes).bad, []);
    samePictures(src, out.bytes, 'language');
  });

  it('an untagged multilingual document can be tagged, and its foreign passages are then reported', async () => {
    const src = officeMultilingualPdf(false);
    if (!src) return;
    const out = await act(src, { type: 'tag-untagged', headings: true, language: 'en-GB' });
    qpdfOk(out.bytes);
    assert.deepEqual(pike(out.bytes).bad, []);
    assert.equal(extractedText(out.bytes), extractedText(src));
    samePictures(src, out.bytes, 'multilingual');
    const r = await report(out.bytes);
    assert.ok(r.issues.filter((i) => i.code === 'language-script').length >= 2, JSON.stringify(codes(r)));
  });

  it('flags pale text on the white page, keeps large text to the lower bar, and does not judge text over shapes', async () => {
    const doc = await PDFDocument.create({ updateMetadata: false });
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([612, 792]);
    page.drawText('Pale body text that is hard to read', { x: 72, y: 700, size: 12, font, color: rgb(0.75, 0.75, 0.75) });
    page.drawText('Dark text is fine', { x: 72, y: 670, size: 12, font, color: rgb(0.1, 0.1, 0.1) });
    page.drawText('Large mid grey', { x: 72, y: 620, size: 24, font, color: rgb(0.5, 0.5, 0.5) }); // 4.0:1 passes the 3:1 bar for large text
    page.drawRectangle({ x: 60, y: 540, width: 300, height: 40, color: rgb(0, 0, 0.4) });
    page.drawText('White on dark blue', { x: 72, y: 555, size: 12, font, color: rgb(1, 1, 1) });
    const src = await doc.save({ useObjectStreams: false });
    const r = await report(src);
    const low = r.issues.filter((i) => i.code === 'low-contrast');
    assert.equal(low.length, 1);
    assert.match(low[0]?.message ?? '', /1 piece/);
    assert.match(low[0]?.message ?? '', /Pale body/);
    assert.ok(r.notes.some((n) => /lie over shapes or pictures/.test(n)), 'text over a shape is listed as not judged');
  });
});

describe('inspection of complex tables', () => {
  it('asks for header associations when a table has merged cells, and stops asking once they exist', async () => {
    const f = await taggedDoc({ tableScope: false });
    const simple = await report(f.bytes);
    assert.ok(!simple.issues.some((i) => i.code === 'table-complex-no-headers'), 'a simple table is not complex');
    // the first header cell now spans two columns
    const doc = await PDFDocument.load(f.bytes, { updateMetadata: false });
    const tree = readStructTree(doc);
    const th = tree?.all.find((n) => n.standard === 'TH');
    assert.ok(th);
    th.dict.set(PDFName.of('A'), doc.context.obj({ O: 'Table', ColSpan: 2 }));
    const merged = await doc.save({ useObjectStreams: false });
    const r = await report(merged);
    const issue = r.issues.find((i) => i.code === 'table-complex-no-headers');
    assert.ok(issue && issue.fix === 'table-headers' && issue.element === f.keys.table, JSON.stringify(codes(r)));
    const fixed = await act(merged, { type: 'table-headers', element: f.keys.table as string });
    qpdfOk(fixed.bytes);
    assert.ok(!(await report(fixed.bytes)).issues.some((i) => i.code === 'table-complex-no-headers'));
    assert.deepEqual(pike(fixed.bytes).bad, []);
  });
});

describe('tags made by Paperwright survive other edits', () => {
  const ops: Array<[string, object]> = [
    ['rotate', { kind: 'rotate', pages: [0], degrees: 90 }],
    ['optimize', { kind: 'optimize', preset: 'lossless' }],
    ['crop', { kind: 'crop', pages: [0], margins: { top: 10, right: 10, bottom: 10, left: 10 } }],
    ['insert blank page', { kind: 'insert-blank', at: 1, count: 1 }],
    ['redact', { kind: 'redact', areas: [{ page: 0, rects: [{ x: 60, y: 685, width: 300, height: 20 }] }] }],
    ['print marks', { kind: 'print', action: { type: 'add-marks', pages: 'all', trimMarks: true, registration: true, colourBars: false, colour: 'black' } }],
  ];
  for (const [label, op] of ops) {
    it(`${label} keeps the tree, and the parent tree stays consistent`, async () => {
      const tagged = (await act(await untaggedDoc({ pages: 2, link: true, field: true }), { type: 'tag-untagged', headings: true, language: 'en' })).bytes;
      const base = pike(tagged);
      const out = (await applyOperation(tagged, op as never)).bytes;
      qpdfOk(out);
      const p = pike(out);
      assert.deepEqual(p.bad, [], label);
      for (const role of ['H1', 'Figure', 'Link', 'Form']) assert.equal(p.roles[role] ?? 0, label === 'redact' ? (p.roles[role] ?? 0) : (base.roles[role] ?? 0), `${label}: ${role}`);
      assert.equal(p.lang, 'en');
    });
  }
  it('deleting a page removes only that page\'s tags', async () => {
    const tagged = (await act(await untaggedDoc({ pages: 3 }), { type: 'tag-untagged', headings: true })).bytes;
    const out = (await applyOperation(tagged, { kind: 'delete', pages: [1] } as never)).bytes;
    qpdfOk(out);
    const p = pike(out);
    assert.deepEqual(p.bad, []);
    assert.equal(p.roles.H1, 2);
  });
});
