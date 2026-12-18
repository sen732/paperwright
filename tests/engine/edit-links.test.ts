/**
 * Creating, re-pointing and removing web and page links. Results are read back with pdf.js (an independent reader of
 * link annotations) and checked with qpdf; links that do something else must be left exactly as they were.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PDFDocument, PDFName, PDFRef } from 'pdf-lib';
import { readLinks, normalizeUri } from '../../src/engine/edit/links';
import { applyOperation } from '../../src/engine/edit/operations';
import type { LinkInput } from '../../src/engine/edit/types';
import { createNodePdfEngine } from '../../src/engine/node/node-engine';
import { PaperwrightError } from '../../src/shared/errors';
import { assertValidPdf } from '../support/edit-assertions';
import { makeFeatureDoc, haveQpdf, qpdfCheck } from '../support/edit-fixtures';

const engine = createNodePdfEngine();
const rect = (x: number) => ({ x0: x, y0: 700, x1: x + 100, y1: 720 });

async function seenByPdfJs(bytes: Uint8Array, page: number): Promise<Array<{ url?: string; dest?: unknown; rect: number[] }>> {
  const session = await engine.open(bytes);
  try {
    const proxy = (session as unknown as { proxy: any }).proxy;
    const p = await proxy.getPage(page + 1);
    const annots = (await p.getAnnotations()).filter((a: any) => a.subtype === 'Link');
    const out = [];
    for (const a of annots) {
      let dest: unknown;
      if (Array.isArray(a.dest) && a.dest[0] && typeof a.dest[0] === 'object') dest = await proxy.getPageIndex(a.dest[0]);
      out.push({ ...(a.url ? { url: a.url as string } : {}), ...(dest !== undefined ? { dest } : {}), rect: a.rect as number[] });
    }
    return out;
  } finally {
    await session.destroy();
  }
}

const apply = async (bytes: Uint8Array, page: number, links: LinkInput[]): Promise<Uint8Array> =>
  (await applyOperation(bytes, { kind: 'links', page, links })).bytes;

const links = async (bytes: Uint8Array, page: number) => readLinks(await PDFDocument.load(bytes), page);

describe('hyperlink editing', () => {
  it('creates web and page links that another reader opens as written, and the file stays valid', async () => {
    const original = await makeFeatureDoc({ pages: 4 });
    const out = await apply(original, 0, [
      { rect: rect(50), target: { type: 'uri', uri: 'https://example.org/a b'.replace(' ', '%20') }, border: false },
      { rect: rect(200), target: { type: 'uri', uri: 'mailto:someone@example.org' }, border: true },
      { rect: rect(350), target: { type: 'page', page: 2 } },
    ]);
    await assertValidPdf(out, 4, 'with links');
    const mine = await links(out, 0);
    assert.deepEqual(mine.map((l) => l.kind), ['uri', 'uri', 'page']);
    assert.equal(mine[2]!.page, 2);
    const theirs = await seenByPdfJs(out, 0);
    assert.deepEqual(theirs.map((t) => t.url ?? t.dest), ['https://example.org/a%20b', 'mailto:someone@example.org', 2]);
    assert.deepEqual(theirs[0]!.rect.map(Math.round), [50, 700, 150, 720]);
    if (haveQpdf()) assert.equal(qpdfCheck(out).status === 0 || qpdfCheck(out).status === 3, true, qpdfCheck(out).output);
  });

  it('edits a link in place: new address, new target kind, moved rectangle; other keys on the annotation survive', async () => {
    const doc = await PDFDocument.load(await makeFeatureDoc({ pages: 3 }));
    const first = await apply(await doc.save(), 1, [{ rect: rect(60), target: { type: 'uri', uri: 'https://one.example/' }, border: true }]);
    // Give the annotation a key this editor does not know about.
    const d2 = await PDFDocument.load(first);
    const ref = d2.getPage(1).node.Annots()!.get(0) as PDFRef;
    (d2.context.lookup(ref) as any).set(PDFName.of('Contents'), d2.context.obj('kept'));
    const marked = await d2.save();
    const id = (await links(marked, 1))[0]!.id;

    const changed = await apply(marked, 1, [{ id, rect: rect(300), target: { type: 'uri', uri: 'https://two.example/x' } }]);
    const after = await links(changed, 1);
    assert.equal(after.length, 1);
    assert.equal(after[0]!.uri, 'https://two.example/x');
    assert.equal(after[0]!.rect.x0, 300);
    assert.equal(after[0]!.border, true, 'the border is kept when the edit does not mention it');
    assert.equal(after[0]!.id, id, 'the same annotation object');
    const kept = await PDFDocument.load(changed);
    assert.ok(String((kept.context.lookup(ref) as any).get(PDFName.of('Contents'))).includes('kept'));

    const toPage = await apply(changed, 1, [{ id, rect: rect(300), target: { type: 'page', page: 0 }, border: false }]);
    const onward = await links(toPage, 1);
    assert.deepEqual([onward[0]!.kind, onward[0]!.page, onward[0]!.border, onward[0]!.uri], ['page', 0, false, undefined]);
    assert.deepEqual((await seenByPdfJs(toPage, 1)).map((t) => t.dest), [0]);
  });

  it('removes links that are left out and drops the empty annotation list', async () => {
    const one = await apply(await makeFeatureDoc({ pages: 2 }), 0, [{ rect: rect(10), target: { type: 'uri', uri: 'https://a.example' } }, { rect: rect(150), target: { type: 'uri', uri: 'https://b.example' } }]);
    const [a, b] = await links(one, 0);
    const kept = await apply(one, 0, [{ id: b!.id, rect: b!.rect }]);
    assert.deepEqual((await links(kept, 0)).map((l) => l.uri), ['https://b.example']);
    assert.notEqual(a!.id, b!.id);
    const none = await apply(kept, 0, []);
    assert.equal((await links(none, 0)).length, 0);
    assert.equal((await PDFDocument.load(none)).getPage(0).node.Annots(), undefined);
  });

  it('never touches links that do something else, and refuses to edit them', async () => {
    const base = await PDFDocument.load(await makeFeatureDoc({ pages: 2 }));
    const ctx = base.context;
    const risky = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [10, 10, 80, 30], A: { S: 'JavaScript', JS: ctx.obj('app.alert(1)') } }));
    const launch = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [10, 40, 80, 60], A: { S: 'GoToR', F: ctx.obj('other.pdf'), D: [0, PDFName.of('Fit')] } }));
    base.getPage(0).node.set(PDFName.of('Annots'), ctx.obj([risky, launch]));
    const bytes = await base.save();
    const listed = await links(bytes, 0);
    assert.deepEqual(listed.map((l) => l.kind), ['other', 'other']);
    assert.match(listed[0]!.description!, /JavaScript/);

    const out = await apply(bytes, 0, [{ rect: rect(200), target: { type: 'uri', uri: 'https://new.example' } }]);
    const after = await links(out, 0);
    assert.deepEqual(after.map((l) => l.kind), ['other', 'other', 'uri'], 'the others are still there, in order');
    await assert.rejects(apply(bytes, 0, [{ id: listed[0]!.id, rect: rect(0), target: { type: 'uri', uri: 'https://x.example' } }]), (e: unknown) => e instanceof PaperwrightError && /cannot be edited/.test(e.message));
  });

  it('refuses unsafe or malformed input without changing anything', async () => {
    const bytes = await makeFeatureDoc({ pages: 2 });
    const bad: Array<[LinkInput[], RegExp]> = [
      [[{ rect: rect(0), target: { type: 'uri', uri: 'javascript:alert(1)' } }], /not allowed/],
      [[{ rect: rect(0), target: { type: 'uri', uri: 'file:///etc/passwd' } }], /not allowed/],
      [[{ rect: rect(0), target: { type: 'uri', uri: 'example.org' } }], /scheme/],
      [[{ rect: rect(0), target: { type: 'uri', uri: 'https://' } }], /no address/],
      [[{ rect: rect(0), target: { type: 'uri', uri: 'https://a b.example' } }], /spaces/],
      [[{ rect: { x0: 0, y0: 0, x1: 0.2, y1: 20 }, target: { type: 'uri', uri: 'https://a.example' } }], /smaller than one point/],
      [[{ rect: { x0: NaN, y0: 0, x1: 5, y1: 20 }, target: { type: 'uri', uri: 'https://a.example' } }], /no valid area/],
      [[{ rect: rect(0), target: { type: 'page', page: 9 } }], /does not exist/],
      [[{ rect: rect(0) }], /no target/],
      [[{ id: '99 0 R', rect: rect(0) }], /no longer on the page/],
    ];
    for (const [input, message] of bad) await assert.rejects(apply(bytes, 0, input), (e: unknown) => e instanceof PaperwrightError && message.test(e.message), message.source);
    await assert.rejects(apply(bytes, 7, []), /does not exist/);
    assert.equal(normalizeUri('  HTTPS://Example.org/ü '), 'HTTPS://Example.org/%C3%BC');
    assert.equal(normalizeUri('tel:+63555'), 'tel:+63555');
  });
});
