/** Comparison of what documents carry besides their pages: comments, form fields, bookmarks, attached files, properties. */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { compareDocuments } from '../../src/engine/compare/compare';
import { reportHtml, reportJson, reportPdf } from '../../src/engine/compare/report';
import { extrasPair } from '../support/extras-fixtures';
import { extractedText } from '../support/recovery';

describe('comparison: comments, fields, bookmarks, files and properties', () => {
  it('finds each difference once, on the right pages although a page was added in front, and nothing that stayed', async () => {
    const { a, b } = await extrasPair();
    const r = await compareDocuments(a, b);
    assert.deepEqual(
      r.extras.map((x) => [x.group, x.change, x.pageA, x.pageB, x.detail]),
      [
        ['comment', 'removed', 1, null, 'Note by Ana: “Remove me”'],
        ['comment', 'added', null, 2, 'Note by Ana: “New here”'],
        ['comment', 'changed', 2, 3, 'Note by Ana: the words changed from “Check the height” to “Check the height again”'],
        ['field', 'removed', 2, null, 'Field “name” (text)'],
        ['field', 'changed', 2, 3, 'Field “city”: its value changed from “Cebu” to “Davao”'],
        ['field', 'changed', 2, 3, 'Field “secret”: its value changed (a password field, so it is not shown)'],
        ['bookmark', 'changed', 2, 3, 'Bookmark renamed from “Mountains” to “High mountains”'],
        ['file', 'changed', null, null, 'Attached file “prices.csv” has other content (3 and 3 bytes)'],
        ['property', 'changed', null, null, 'Title: “Draft” in the first, “Final” in the second'],
      ],
    );
    assert.equal(r.summary.total, r.changes.length, 'the count of page differences does not include them');
    const json = JSON.stringify(r);
    assert.ok(!json.includes('hunter'), 'the value of a password field is nowhere in the result');
  });

  it('is silent for the same file and when switched off, and the reports list it', async () => {
    const { a, b } = await extrasPair();
    assert.deepEqual((await compareDocuments(a, a)).extras, []);
    const off = await compareDocuments(a, b, { extras: false });
    assert.deepEqual(off.extras, []);
    const result = await compareDocuments(a, b);
    const input = { result, nameA: 'a.pdf', nameB: 'b.pdf', when: 'now' };
    assert.match(reportHtml(input), /<h3>Attached files<\/h3>.*prices\.csv/s);
    assert.equal((JSON.parse(reportJson(input)) as { otherDifferences: unknown[] }).otherDifferences.length, 9);
    const pdf = await reportPdf(input);
    await PDFDocument.load(pdf.bytes);
    assert.match(extractedText(pdf.bytes).replace(/\s+/g, ' '), /Form fields \(3\).*"Cebu" to "Davao"/);
    assert.doesNotMatch(reportHtml({ ...input, result: off }), /<h2>Comments, form fields/);
  });
});
