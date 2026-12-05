import assert from 'node:assert/strict';
import { PDFDocument } from 'pdf-lib';
import { LOAD_OPTIONS } from '../../src/engine/edit/analyze';
import { N, refKey, walkReachable } from '../../src/engine/edit/pdf-objects';
import { validateEditedDocument } from '../../src/engine/edit/validate';
import { popplerPageCount, qpdfCheck } from './edit-fixtures';
import { flattenOutline, inspect, pageNumbers, type Inspection } from './edit-inspect';

/** Label expected for fixture page k (see makeFeatureDoc's `labels` option). */
export function expectedLabel(k: number): string {
  if (k === 1) return 'i';
  if (k === 2) return 'ii';
  if (k <= 5) return String(k - 2);
  return `App-${k - 5}`;
}

/**
 * Independent validity: the bytes pass qpdf's structural check with no warnings,
 * poppler agrees on the page count, pdf.js can open every page, and the
 * engine's own validator accepts them. Returns the pdf.js inspection.
 */
export async function assertValidPdf(bytes: Uint8Array, expectedPages: number, what = 'document'): Promise<Inspection> {
  // Both independent checks are mandatory: a missing tool throws with setup instructions (never a silent skip).
  const check = qpdfCheck(bytes);
  assert.equal(check.status, 0, `${what}: qpdf --check reported problems:\n${check.output}`);
  assert.equal(popplerPageCount(bytes), expectedPages, `${what}: poppler page count`);
  const ins = await inspect(bytes);
  assert.equal(ins.numPages, expectedPages, `${what}: pdf.js page count`);
  await validateEditedDocument(bytes, { pageCount: expectedPages });
  return ins;
}

/** Every indirect object in the file is reachable from the catalog (nothing deleted pages left behind). */
export async function assertNoGarbageObjects(bytes: Uint8Array, what = 'document'): Promise<void> {
  const doc = await PDFDocument.load(bytes, LOAD_OPTIONS);
  const ctx = doc.context;
  const reachable = new Set<string>();
  const roots = [ctx.trailerInfo.Root, ctx.trailerInfo.Info].filter((r) => r !== undefined);
  walkReachable(ctx, roots as never, (_o, ref) => {
    if (ref) reachable.add(refKey(ref));
  });
  const unreachable = ctx.enumerateIndirectObjects().filter(([ref]) => !reachable.has(refKey(ref))).length;
  assert.equal(unreachable, 0, `${what}: ${unreachable} unreachable object(s) in the file`);
}

export async function catalogHas(bytes: Uint8Array, key: string): Promise<boolean> {
  const doc = await PDFDocument.load(bytes, LOAD_OPTIONS);
  return doc.catalog.get(N(key)) !== undefined;
}

export interface ConsistencyOptions {
  total: number;
  label?: string;
  /** Fixture features that are present in the document. */
  links?: boolean;
  outlines?: boolean;
  forms?: boolean;
  labels?: boolean;
}

/**
 * Checks, by page identity, that every feature of a makeFeatureDoc document
 * still refers to the right page after edits: link N goes to the page showing
 * the right number (or is inert if that page is gone), bookmarks open their
 * page, page labels travelled with their pages, and form fields exist exactly
 * for the pages that are present.
 */
export function assertFeaturesConsistent(ins: Inspection, o: ConsistencyOptions): void {
  const label = o.label ?? '';
  const numbers = pageNumbers(ins, label);
  const indexOfNumber = (k: number): number[] => numbers.flatMap((n, i) => (n === k ? [i] : []));
  const present = new Set(numbers.filter((n) => n > 0));

  if (o.links) {
    numbers.forEach((p, i) => {
      if (p < 0) return; // a blank page has no links
      const next = (p % o.total) + 1;
      const prev = ((p + o.total - 2) % o.total) + 1;
      const expected = [next, prev, next];
      const links = ins.links[i] ?? [];
      assert.equal(links.length, 3, `page ${i + 1} (number ${p}) should keep its 3 links`);
      expected.forEach((target, k) => {
        const got = links[k]?.page ?? null;
        if (present.has(target)) {
          assert.ok(got !== null && indexOfNumber(target).includes(got), `link ${k} on page number ${p}: expected a page showing number ${target}, got index ${String(got)}`);
        } else {
          assert.equal(got, null, `link ${k} on page number ${p} points at deleted page ${target}; it must be inert`);
        }
      });
    });
  }
  if (o.outlines) {
    const nodes = flattenOutline(ins.outline);
    for (const node of nodes) {
      const m = new RegExp(`^${label}Bookmark (\\d+)$`).exec(node.title);
      assert.ok(m, `unexpected bookmark "${node.title}"`);
      const k = Number(m[1]);
      if (!present.has(k)) {
        // Only allowed as a heading that keeps live children: it must not open anything.
        assert.equal(node.page, null, `heading "${node.title}" must not open a page`);
        assert.ok(flattenOutline(node.items).length > 0, `bookmark "${node.title}" survived although its page is gone and it has no children`);
        continue;
      }
      assert.ok(node.page !== null && indexOfNumber(k).includes(node.page), `bookmark "${node.title}" opens index ${String(node.page)}, expected a page showing ${k}`);
    }
    for (const k of present) {
      if (k > 0) assert.ok(nodes.some((n) => n.title === `${label}Bookmark ${k}`), `bookmark for page ${k} is missing`);
    }
  }
  if (o.labels) {
    assert.ok(ins.labels, 'page labels were lost');
    const seen = new Set<number>();
    numbers.forEach((p, i) => {
      // A duplicate continues the numbering run of the page it copies, so only the first copy is checked.
      if (p > 0 && !seen.has(p)) assert.equal(ins.labels?.[i], expectedLabel(p), `page label at index ${i} (number ${p})`);
      seen.add(p);
    });
  }
  if (o.forms) {
    const expected = [...present].map((k) => `${label}field-${k}`).sort();
    assert.deepEqual(ins.fieldNames.filter((f) => f.startsWith(`${label}field-`)), expected, 'form fields must exist exactly for the pages present');
  }
}
