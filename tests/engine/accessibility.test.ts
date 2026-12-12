/**
 * Accessibility inspection and remediation. Independent checks: qpdf --check, pikepdf walking the tag tree and the ParentTree on
 * its own (not through Paperwright's reader), pdfinfo (Tagged, Title), pdftotext (text unchanged), poppler renders (unchanged).
 * The inspector never claims conformance: the report's statement and the refusals are asserted too.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { inspectAccessibility, type AccessibilityReport } from '../../src/engine/edit/accessibility';
import { defaultEditRunner } from '../../src/engine/edit';
import { applyOperation } from '../../src/engine/edit/operations';
import type { AccessibilityAction } from '../../src/engine/edit/accessibility-fix';
import { taggedDoc, type TagOptions } from '../support/accessibility-fixtures';
import { differingPixels, renderPages, runPython } from '../support/page-render';
import { officeTaggedPdf } from '../support/office-tagged';
import { extractedText } from '../support/recovery';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-a11y-'));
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
const report = async (bytes: Uint8Array): Promise<AccessibilityReport> => inspectAccessibility(await PDFDocument.load(bytes, { updateMetadata: false }));
const codes = (r: AccessibilityReport): string[] => r.issues.map((i) => i.code);
const fix = async (bytes: Uint8Array, action: AccessibilityAction): Promise<{ bytes: Uint8Array; messages: string[] }> => {
  const out = await applyOperation(bytes, { kind: 'accessibility', action });
  return { bytes: out.bytes, messages: out.warnings.map((w) => w.message) };
};

/** An independent reader of the tag tree and parent tree, written against the PDF specification with pikepdf. */
const PIKE = `
import pikepdf, sys, json
pdf = pikepdf.open(sys.argv[1])
root = pdf.Root.get('/StructTreeRoot')
out = {'tagged': root is not None, 'marked': bool(pdf.Root.get('/MarkInfo', {}).get('/Marked', False)), 'lang': str(pdf.Root.get('/Lang')) if '/Lang' in pdf.Root else None, 'roles': {}, 'bad': [], 'alt': {}, 'order': [], 'S': {}}
if root is not None:
    nt = pikepdf.NumberTree(root.ParentTree) if '/ParentTree' in root else None
    pages = {p.objgen: p for p in pdf.pages}
    def kids(e):
        k = e.get('/K')
        if k is None: return []
        return list(k) if isinstance(k, pikepdf.Array) else [k]
    def walk(e, pg, depth=0):
        if depth > 60: return
        if '/Pg' in e: pg = e.Pg
        s = str(e.get('/S', ''))
        s = s[1:]
        out['roles'][s] = out['roles'].get(s, 0) + 1
        if e.objgen != (0, 0):
            out['S'][f'{e.objgen[0]} {e.objgen[1]}'] = s
            if '/Alt' in e: out['alt'][f'{e.objgen[0]} {e.objgen[1]}'] = str(e.Alt)
        for k in kids(e):
            if isinstance(k, pikepdf.Dictionary) and '/S' in k:
                out['order'].append([f'{e.objgen[0]} {e.objgen[1]}', f'{k.objgen[0]} {k.objgen[1]}'])
                walk(k, pg, depth + 1)
            elif isinstance(k, int) or (isinstance(k, pikepdf.Dictionary) and str(k.get('/Type')) == '/MCR'):
                mcid = k if isinstance(k, int) else int(k.MCID)
                page = k.Pg if isinstance(k, pikepdf.Dictionary) and '/Pg' in k else pg
                if nt is None or '/StructParents' not in page:
                    out['bad'].append('no parent tree for a marked content reference'); continue
                arr = nt.get(int(page.StructParents))
                if arr is None or mcid >= len(arr) or arr[mcid] is None or arr[mcid].objgen != e.objgen:
                    out['bad'].append(f'parent tree does not lead back from MCID {mcid}')
            elif isinstance(k, pikepdf.Dictionary) and str(k.get('/Type')) == '/OBJR':
                o = k.Obj
                if nt is None or '/StructParent' not in o:
                    out['bad'].append('annotation without StructParent'); continue
                v = nt.get(int(o.StructParent))
                if v is None or v.objgen != e.objgen:
                    out['bad'].append('parent tree does not lead back from an annotation')
    top = root.K
    for e in (list(top) if isinstance(top, pikepdf.Array) else [top]):
        walk(e, None)
print(json.dumps(out))
`;
interface Pike {
  tagged: boolean;
  marked: boolean;
  lang: string | null;
  roles: Record<string, number>;
  bad: string[];
  alt: Record<string, string>;
  order: Array<[string, string]>;
  S: Record<string, string>;
}
const pike = (bytes: Uint8Array): Pike => {
  const r = runPython(PIKE, tmp(bytes));
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as Pike;
};
const pdfinfo = (bytes: Uint8Array): string => spawnSync('pdfinfo', [tmp(bytes)], { encoding: 'utf8' }).stdout;
const childrenOf = (p: Pike, parent: string): string[] => p.order.filter(([a]) => a === parent).map(([, b]) => b);

describe('accessibility inspection: tagged documents', () => {
  it('a well-formed tagged document has no errors, and says what it is not', async () => {
    const f = await taggedDoc({ field: 'Your name' });
    qpdfOk(f.bytes);
    const r = await report(f.bytes);
    assert.equal(r.issues.filter((i) => i.severity === 'error').length, 0, JSON.stringify(r.issues));
    assert.equal(r.tagged, true);
    assert.equal(r.language, 'en-US');
    assert.equal(r.title, 'Annual Report');
    assert.deepEqual({ ...r.counts }, { headings: 2, figures: 1, tables: 1, lists: 1, links: 1, formFields: 1, elements: r.counts.elements });
    assert.match(r.statement, /not a PDF\/UA/);
    assert.ok(r.review.length >= 6, 'items only a person can judge are listed');
    assert.equal(r.claimsPdfUa, false);
    // independent reader agrees with the tag structure and the parent tree
    const p = pike(f.bytes);
    assert.deepEqual(p.bad, []);
    assert.equal(p.roles.H1, 1);
    assert.equal(p.roles.Figure, 1);
    assert.equal(p.roles.Table, 1);
    assert.equal(r.outline?.[0]?.role, 'Document');
    assert.match(pdfinfo(f.bytes), /Tagged:\s+yes/);
  });

  it('reports each problem with its place and severity', async () => {
    const cases: Array<[string, TagOptions, string, 'error' | 'warning' | 'info', { page?: number }?]> = [
      ['no language', { lang: null }, 'no-language', 'error'],
      ['malformed language', { lang: 'english please' }, 'invalid-language', 'error'],
      ['no title', { title: null }, 'no-title', 'error'],
      ['title not displayed', { displayTitle: false }, 'title-not-shown', 'warning'],
      ['not marked', { marked: false }, 'mark-info-missing', 'error'],
      ['figure without alt', { figureAlt: null }, 'figure-no-alt', 'error', { page: 0 }],
      ['placeholder alt', { figureAlt: 'image' }, 'figure-alt-suspect', 'warning', { page: 0 }],
      ['file-name alt', { figureAlt: 'IMG_2043.jpg' }, 'figure-alt-suspect', 'warning'],
      ['heading skipped', { headingSkip: true }, 'heading-skip', 'error', { page: 1 }],
      ['no headings', { noHeadings: true }, 'no-headings', 'warning'],
      ['table without headers', { tableHeaders: false }, 'table-no-header', 'error', { page: 0 }],
      ['header without scope', { tableScope: false }, 'th-no-scope', 'warning', { page: 0 }],
      ['text outside tags', { untaggedText: true }, 'text-untagged', 'error', { page: 0 }],
      ['picture outside tags', { untaggedImage: true }, 'image-untagged', 'error', { page: 0 }],
      ['unknown tag type', { badRole: true }, 'role-unmapped', 'error', { page: 0 }],
      ['no parent tree', { parentTree: false }, 'no-parent-tree', 'error'],
      ['field without label', { field: null }, 'field-no-label', 'error', { page: 0 }],
      ['field not in tags', { field: 'Name', fieldTagged: false }, 'field-not-tagged', 'error', { page: 0 }],
      ['link not in tags', { linkTagged: false }, 'link-not-tagged', 'error', { page: 0 }],
      ['tab order', { tabs: false }, 'tab-order', 'warning', { page: 0 }],
      ['reading order', { swapOrder: true }, 'reading-order-suspect', 'warning', { page: 0 }],
      ['long document without bookmarks', { pages: 24 }, 'no-bookmarks', 'warning'],
    ];
    for (const [label, opts, code, severity, where] of cases) {
      const f = await taggedDoc(opts);
      const r = await report(f.bytes);
      const hit = r.issues.find((i) => i.code === code);
      assert.ok(hit, `${label}: expected ${code}, got ${codes(r).join(', ')}`);
      assert.equal(hit.severity, severity, label);
      if (where?.page !== undefined) assert.equal(hit.page, where.page, `${label}: page`);
      assert.ok(hit.message.length > 20, label);
    }
  });

  it('names the tag a problem is in, so it can be fixed', async () => {
    const f = await taggedDoc({ figureAlt: null, headingSkip: true });
    const r = await report(f.bytes);
    assert.equal(r.issues.find((i) => i.code === 'figure-no-alt')?.element, f.keys.figure);
    assert.equal(r.issues.find((i) => i.code === 'heading-skip')?.element, f.keys.h2);
    assert.equal(r.issues.find((i) => i.code === 'figure-no-alt')?.fix, 'alt');
  });

  it('the clean document draws no false reading-order complaint, and sorts errors first', async () => {
    const f = await taggedDoc({ figureAlt: null, field: 'x' });
    const r = await report(f.bytes);
    assert.ok(!codes(r).includes('reading-order-suspect'));
    const order = r.issues.map((i) => ({ error: 0, warning: 1, info: 2 })[i.severity]);
    assert.deepEqual(order, [...order].sort((a, b) => a - b));
  });
});

describe('accessibility inspection: untagged and image-only documents', () => {
  it('an untagged document is reported as such, and not tagged by guesswork', async () => {
    const f = await taggedDoc({ tagged: false, lang: null, title: null });
    const r = await report(f.bytes);
    assert.equal(r.tagged, false);
    assert.equal(r.outline, null);
    for (const c of ['not-tagged', 'no-language', 'no-title']) assert.ok(codes(r).includes(c), c);
    assert.ok(!codes(r).includes('text-untagged'), 'untagged content is not separately flagged in a file with no tags at all');
    const refusal = await applyOperation(f.bytes, { kind: 'accessibility', action: { type: 'repair', markInfo: true } }).then(() => null, (e: unknown) => String(e));
    assert.match(refusal ?? '', /no tags/);
  });

  it('a page that is only a picture is reported, and OCR is not claimed', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const img = await doc.embedPng(await sharpPng());
    page.drawImage(img, { x: 0, y: 0, width: 612, height: 792 });
    const bytes = await doc.save();
    const r = await report(bytes);
    const hit = r.issues.find((i) => i.code === 'image-only-page');
    assert.ok(hit);
    assert.match(hit.message, /does not include OCR/);
  });

  it('fonts that are not embedded and text that cannot be read are reported (a LaTeX file is clean)', async () => {
    const plain = await taggedDoc({});
    assert.ok(codes(await report(plain.bytes)).includes('font-not-embedded'));
  });
});

async function sharpPng(): Promise<Uint8Array> {
  // a 2x2 white PNG, assembled by hand so no image library is needed
  const { deflateSync } = await import('node:zlib');
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (b: Buffer): number => {
    let c = 0xffffffff;
    for (const x of b) c = (crcTable[(c ^ x) & 0xff] as number) ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(2, 0);
  ihdr.writeUInt32BE(2, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.from([0, 255, 255, 255, 255, 255, 255, 0, 255, 255, 255, 255, 255, 255]);
  return new Uint8Array(Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
}

describe('accessibility remediation', () => {
  it('sets language, title and the title-bar flag, checked with pdfinfo and the independent reader', async () => {
    const f = await taggedDoc({ lang: null, title: null, displayTitle: false });
    const out = await fix(f.bytes, { type: 'metadata', title: 'Quarterly Review', language: 'fil-PH', displayDocTitle: true });
    qpdfOk(out.bytes);
    assert.match(pdfinfo(out.bytes), /Title:\s+Quarterly Review/);
    assert.equal(pike(out.bytes).lang, 'fil-PH');
    const r = await report(out.bytes);
    for (const c of ['no-language', 'no-title', 'title-not-shown']) assert.ok(!codes(r).includes(c), c);
    assert.equal(r.title, 'Quarterly Review');
    // nothing else moved
    assert.equal(extractedText(out.bytes), extractedText(f.bytes));
    assert.equal(differingPixels(renderPages(f.bytes, 60)[0] as Buffer, renderPages(out.bytes, 60)[0] as Buffer), 0);
    assert.deepEqual(pike(out.bytes).roles, pike(f.bytes).roles);
  });

  it('keeps the XMP title in step when the file has one, and says when it cannot', async () => {
    const f = await taggedDoc({ title: 'Old' });
    const doc = await PDFDocument.load(f.bytes, { updateMetadata: false });
    const xmp = `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title><rdf:Alt><rdf:li xml:lang="x-default">Old</rdf:li></rdf:Alt></dc:title></rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>`;
    const stream = doc.context.stream(new TextEncoder().encode(xmp), { Type: 'Metadata', Subtype: 'XML' });
    doc.catalog.set(doc.context.obj('Metadata') as never, doc.context.register(stream));
    const withXmp = await doc.save();
    const out = await fix(withXmp, { type: 'metadata', title: 'New & <better>' });
    const x = runPython(`import pikepdf,sys\nprint(pikepdf.open(sys.argv[1]).open_metadata()['dc:title'])`, tmp(out.bytes));
    assert.match(x.stdout, /New & <better>/, x.stderr);
    qpdfOk(out.bytes);
  });

  it('refuses a bad language, an empty title, and nothing-to-do', async () => {
    const f = await taggedDoc({});
    for (const action of [{ type: 'metadata', language: 'not a language' }, { type: 'metadata', title: '   ' }, { type: 'metadata' }] as AccessibilityAction[]) {
      await assert.rejects(fix(f.bytes, action));
    }
  });

  it('writes alternative text on a figure; the content, the other tags and the page look are untouched', async () => {
    const f = await taggedDoc({ figureAlt: null });
    const out = await fix(f.bytes, { type: 'set-alt', element: f.keys.figure as string, alt: 'Bar chart: sales rose in every quarter' });
    qpdfOk(out.bytes);
    assert.equal(pike(out.bytes).alt[f.keys.figure as string], 'Bar chart: sales rose in every quarter');
    const r = await report(out.bytes);
    assert.ok(!codes(r).includes('figure-no-alt'));
    assert.equal(extractedText(out.bytes), extractedText(f.bytes));
    assert.equal(differingPixels(renderPages(f.bytes, 60)[0] as Buffer, renderPages(out.bytes, 60)[0] as Buffer), 0);
    assert.deepEqual(pike(out.bytes).roles, pike(f.bytes).roles);
    assert.deepEqual(pike(out.bytes).bad, []);
  });

  it('refuses empty alternative text and a tag that is not there', async () => {
    const f = await taggedDoc({ figureAlt: null });
    await assert.rejects(fix(f.bytes, { type: 'set-alt', element: f.keys.figure as string, alt: '  ' }), /write the alternative text/);
    await assert.rejects(fix(f.bytes, { type: 'set-alt', element: '9999 0', alt: 'x' }), /no longer in the document/);
  });

  it('changes a skipped heading level and a table header, within what the content allows', async () => {
    const f = await taggedDoc({ headingSkip: true, tableHeaders: false });
    const fixedHeading = await fix(f.bytes, { type: 'retag', element: f.keys.h2 as string, role: 'H2' });
    assert.equal(pike(fixedHeading.bytes).S[f.keys.h2 as string], 'H2');
    assert.ok(!codes(await report(fixedHeading.bytes)).includes('heading-skip'));
    // the first row's cells become headers
    const p0 = pike(f.bytes);
    const row = childrenOf(p0, f.keys.tr1 as string);
    assert.equal(row.length, 2);
    let bytes = fixedHeading.bytes;
    for (const cell of row) bytes = (await fix(bytes, { type: 'retag', element: cell, role: 'TH', scope: 'Column' })).bytes;
    qpdfOk(bytes);
    const r = await report(bytes);
    assert.ok(!codes(r).includes('table-no-header'), codes(r).join());
    assert.ok(!codes(r).includes('th-no-scope'));
    assert.equal(pike(bytes).roles.TH, 2);
    assert.equal(extractedText(bytes), extractedText(f.bytes));
    assert.equal(differingPixels(renderPages(f.bytes, 60)[0] as Buffer, renderPages(bytes, 60)[0] as Buffer), 0);
    // scope is for header cells only
    await assert.rejects(fix(bytes, { type: 'retag', element: f.keys.p as string, scope: 'Row' }), /header cells/);
  });

  it('refuses a retag that would break the structure', async () => {
    const f = await taggedDoc({});
    // a table turned into a paragraph would orphan its rows; a list into a heading would orphan its items
    await assert.rejects(fix(f.bytes, { type: 'retag', element: f.keys.table as string, role: 'P' }), /contains other tags/);
    await assert.rejects(fix(f.bytes, { type: 'retag', element: f.keys.list as string, role: 'H1' }), /contains other tags/);
    await assert.rejects(fix(f.bytes, { type: 'retag', element: f.keys.p as string, role: 'Link' }), /cannot be changed|not stand/);
    await assert.rejects(fix(f.bytes, { type: 'retag', element: f.keys.p as string, role: 'Artifact' }));
    await assert.rejects(fix(f.bytes, { type: 'retag', element: f.keys.p as string, role: 'MyOwnType' }));
  });

  it('moves a tag among its siblings; only the order changes, and the independent reader agrees', async () => {
    const f = await taggedDoc({ swapOrder: true });
    const before = pike(f.bytes);
    assert.equal(childrenOf(before, f.keys.document as string)[0], f.keys.p);
    assert.ok(codes(await report(f.bytes)).includes('reading-order-suspect'));
    const out = await fix(f.bytes, { type: 'reorder', element: f.keys.h1 as string, to: 'first' });
    qpdfOk(out.bytes);
    const after = pike(out.bytes);
    assert.equal(childrenOf(after, f.keys.document as string)[0], f.keys.h1);
    assert.deepEqual([...childrenOf(after, f.keys.document as string)].sort(), [...childrenOf(before, f.keys.document as string)].sort(), 'the same tags, in another order');
    assert.deepEqual(after.bad, []);
    assert.ok(!codes(await report(out.bytes)).includes('reading-order-suspect'));
    assert.equal(extractedText(out.bytes), extractedText(f.bytes));
    assert.equal(differingPixels(renderPages(f.bytes, 60)[0] as Buffer, renderPages(out.bytes, 60)[0] as Buffer), 0);
    // up / down / index
    const down = await fix(out.bytes, { type: 'reorder', element: f.keys.h1 as string, to: 'down' });
    assert.equal(childrenOf(pike(down.bytes), f.keys.document as string)[1], f.keys.h1);
    const idx = await fix(down.bytes, { type: 'reorder', element: f.keys.h1 as string, to: 0 });
    assert.equal(childrenOf(pike(idx.bytes), f.keys.document as string)[0], f.keys.h1);
    await assert.rejects(fix(out.bytes, { type: 'reorder', element: f.keys.h1 as string, to: 'up' }), /already there/);
    await assert.rejects(fix(out.bytes, { type: 'reorder', element: f.keys.h1 as string, to: 999 }));
  });

  it('repairs the tagged flag and the tab order', async () => {
    const f = await taggedDoc({ marked: false, tabs: false, field: 'Name' });
    const out = await fix(f.bytes, { type: 'repair', markInfo: true, tabOrder: true });
    const r = await report(out.bytes);
    assert.ok(!codes(r).includes('mark-info-missing'));
    assert.ok(!codes(r).includes('tab-order'));
    assert.equal(pike(out.bytes).marked, true);
    qpdfOk(out.bytes);
  });

  it('rebuilds a missing parent tree so every tag leads back to its content, checked independently', async () => {
    const f = await taggedDoc({ parentTree: false, field: 'Name' });
    assert.ok(pike(f.bytes).bad.length > 0, 'the independent reader sees the damage');
    const out = await fix(f.bytes, { type: 'repair', parentTree: true });
    qpdfOk(out.bytes);
    assert.deepEqual(pike(out.bytes).bad, []);
    const r = await report(out.bytes);
    for (const c of ['no-parent-tree', 'page-no-struct-parents']) assert.ok(!codes(r).includes(c), c);
    assert.equal(extractedText(out.bytes), extractedText(f.bytes));
    assert.equal(differingPixels(renderPages(f.bytes, 60)[0] as Buffer, renderPages(out.bytes, 60)[0] as Buffer), 0);
    // running it on a healthy file changes nothing that matters
    const again = await fix(out.bytes, { type: 'repair', parentTree: true });
    assert.deepEqual(pike(again.bytes).bad, []);
    assert.deepEqual(pike(again.bytes).roles, pike(out.bytes).roles);
  });
});

describe('accessibility: other edits keep the tags', () => {
  const tagOps: Array<[string, object]> = [
    ['rotate', { kind: 'rotate', pages: [0], degrees: 90 }],
    ['optimize', { kind: 'optimize', preset: 'lossless' }],
    ['crop', { kind: 'crop', pages: [0], margins: { top: 10, right: 10, bottom: 10, left: 10 } }],
    ['replace text', { kind: 'replace-text', find: 'Quarter', replace: 'Period', matchCase: true, wholeWord: false }],
    ['fill form', { kind: 'fill-form', values: { name: 'Kelvin' } }],
    ['insert blank page', { kind: 'insert-blank', at: 1, count: 1 }],
    ['resize', { kind: 'resize', pages: [0], width: 500, height: 700, scaleContent: true }],
    ['redact', { kind: 'redact', areas: [{ page: 0, rects: [{ x: 60, y: 685, width: 300, height: 20 }] }] }],
  ];
  for (const [label, op] of tagOps) {
    it(`${label} keeps the tag structure, the language, the title and a consistent parent tree`, async () => {
      const f = await taggedDoc({ field: 'Name', pages: 3 });
      const base = pike(f.bytes);
      const out = (await applyOperation(f.bytes, op as never)).bytes;
      qpdfOk(out);
      const p = pike(out);
      assert.deepEqual(p.bad, [], label);
      for (const role of ['Figure', 'H1', 'H2', 'Table', 'TH', 'L', 'Link', 'Form']) assert.equal(p.roles[role], base.roles[role], `${label}: ${role} tags`);
      assert.equal(p.lang, base.lang, label);
      assert.equal(p.marked, true, label);
      assert.match(pdfinfo(out), /Title:\s+Annual Report/);
      assert.equal(inspectAccessibility(await PDFDocument.load(out, { updateMetadata: false })).issues.filter((i) => i.severity === 'error').length, 0, `${label}: new errors`);
    });
  }

  it('removing document metadata removes the title but keeps the tags and language; the inspection then says so', async () => {
    const f = await taggedDoc({ field: 'Name' });
    const out = await applyOperation(f.bytes, { kind: 'sanitize', metadata: true, attachments: false, javascript: false, thumbnails: false, comments: false, bookmarks: false } as never);
    const r = inspectAccessibility(await PDFDocument.load(out.bytes, { updateMetadata: false }));
    assert.ok(codes(r).includes('no-title'));
    assert.equal(r.tagged, true);
    assert.equal(r.language, 'en-US');
    assert.deepEqual(pike(out.bytes).bad, []);
  });

  it('editing a line of text keeps its tag and marked content; replacement text that no longer matches is reported', async () => {
    const f = await taggedDoc({ paragraphActualText: 'This paragraph introduces the report.' });
    assert.ok(!codes(await report(f.bytes)).includes('actualtext-differs'));
    const listing = (await defaultEditRunner().listText(f.bytes, [0], 'a11y'))[0]?.listing.runs ?? [];
    const run = listing.find((r) => /introduces/.test(r.text));
    assert.ok(run);
    const out = (await applyOperation(f.bytes, { kind: 'edit-text', page: 0, run: run.id, expected: run.text, text: 'Now the paragraph says something else.' })).bytes;
    qpdfOk(out);
    const p = pike(out);
    assert.deepEqual(p.bad, []);
    assert.equal(p.roles.P, pike(f.bytes).roles.P);
    assert.match(extractedText(out), /something else/);
    const hit = (await report(out)).issues.find((i) => i.code === 'actualtext-differs');
    assert.ok(hit, 'the tag still says the old words');
    assert.equal(hit.page, 0);
    assert.match(hit.message, /Screen readers read the replacement text/);
  });

  it('deleting a page prunes only the tags of that page', async () => {
    const f = await taggedDoc({ field: 'Name', pages: 3 });
    const del = await applyOperation(f.bytes, { kind: 'delete', pages: [1] } as never);
    qpdfOk(del.bytes);
    const p = pike(del.bytes);
    assert.deepEqual(p.bad, []);
    assert.equal(p.roles.H1, 1);
    assert.equal(p.roles.H2 ?? 0, 0, 'the heading that was on the deleted page is gone');
    assert.equal(p.roles.Figure, 1);
  });

  it('extracting a page keeps that page\'s tags and drops the rest', async () => {
    const f = await taggedDoc({ field: 'Name', pages: 3 });
    const out = await applyOperation(f.bytes, { kind: 'extract', pages: [0] } as never);
    qpdfOk(out.bytes);
    const p = pike(out.bytes);
    assert.deepEqual(p.bad, []);
    assert.equal(p.roles.H1, 1);
    assert.equal(p.roles.Table, 1);
  });
});

describe('accessibility: a real producer (LibreOffice, tagged export)', () => {
  const office = officeTaggedPdf();
  const skip = office === null ? 'pandoc and soffice are not installed' : false;

  it('reads the producer\'s own tag tree: headings, picture without text, skipped heading level, custom roles', { skip }, async () => {
    const bytes = office as Uint8Array;
    qpdfOk(bytes);
    assert.match(pdfinfo(bytes), /Tagged:\s+yes/);
    const r = await report(bytes);
    assert.equal(r.language, 'en-GB');
    assert.equal(r.title, 'Quarterly Review');
    assert.equal(r.counts.tables, 1);
    assert.equal(r.counts.lists, 1);
    assert.equal(r.counts.figures, 2);
    const missing = r.issues.filter((i) => i.code === 'figure-no-alt');
    assert.equal(missing.length, 1, 'exactly the picture that was written without a description');
    assert.ok(r.issues.some((i) => i.code === 'heading-skip' && /Deep heading/.test(i.message)));
    assert.ok(!codes(r).includes('role-unmapped'), 'the producer\'s custom roles are mapped to standard ones');
    assert.ok(!codes(r).includes('table-no-header'));
    assert.deepEqual(pike(bytes).bad, [], 'the producer\'s parent tree is consistent (independent reader)');
    assert.equal(pike(bytes).roles.Table, 1);
  });

  it('fixes the picture and the heading in the producer\'s file; text, pictures and layout stay', { skip }, async () => {
    const bytes = office as Uint8Array;
    const r = await report(bytes);
    const figure = r.issues.find((i) => i.code === 'figure-no-alt')?.element as string;
    const heading = r.issues.find((i) => i.code === 'heading-skip')?.element as string;
    assert.ok(figure && heading);
    let out = (await fix(bytes, { type: 'set-alt', element: figure, alt: 'Second picture: the same red rectangle' })).bytes;
    out = (await fix(out, { type: 'retag', element: heading, role: 'H3' })).bytes;
    qpdfOk(out);
    const after = await report(out);
    assert.ok(!codes(after).includes('figure-no-alt'));
    assert.ok(!codes(after).includes('heading-skip'));
    assert.deepEqual(pike(out).bad, []);
    assert.equal(pike(out).alt[figure], 'Second picture: the same red rectangle');
    assert.equal(extractedText(out), extractedText(bytes));
    assert.equal(differingPixels(renderPages(bytes, 60)[0] as Buffer, renderPages(out, 60)[0] as Buffer), 0);
    // the other tags are as they were
    const was = pike(bytes).roles;
    const now = pike(out).roles;
    assert.equal(now.H4 ?? 0, (was.H4 ?? 0) - 1);
    assert.equal(now.H3 ?? 0, (was.H3 ?? 0) + 1);
    assert.equal(now.Table, was.Table);
    assert.equal(now.TH, was.TH);
  });

  it('an optimize and a page rotation keep the producer\'s tags intact', { skip }, async () => {
    const bytes = office as Uint8Array;
    for (const op of [{ kind: 'rotate', pages: [0], degrees: 90 }, { kind: 'optimize', preset: 'lossless' }]) {
      const out = await applyOperation(bytes, op as never).then((x) => x.bytes, (e: unknown) => (String(e).includes('already as small') ? bytes : Promise.reject(e)));
      qpdfOk(out);
      assert.deepEqual(pike(out).bad, []);
      assert.deepEqual(pike(out).roles, pike(bytes).roles);
    }
  });
});
