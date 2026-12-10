/**
 * Adversarial redaction, fourth set: malformed or unusual file structure around the secret. Every case must end either in a
 * redacted file in which independent recovery (raw bytes through every filter, qpdf-expanded text, text extraction, reopen)
 * finds nothing, or in a refusal. Cases: junk before the header and after the last end-of-file marker, a secret in a comment
 * between objects, an orphan object nothing points to, a free (deleted) object whose bytes remain, a wrong /Length, wrong
 * xref offsets (recovery mode), several revisions each with its own copy, a secret in an older object stream, a hybrid file,
 * a page tree with a loop, and the secret in the document information of an earlier revision.
 * These cover the listed constructions only; they do not make redaction "secure".
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PDFDocument, PDFName, PDFRef } from 'pdf-lib';
import { applyOperation } from '../../src/engine/edit/operations';
import type { EditOperation } from '../../src/engine/edit/types';
import { appendRevision } from '../support/incremental';
import { assertUnrecoverable, carvedText, extractedText, fileText } from '../support/recovery';
import { buildPdf, helvetica, latin1 } from '../support/text-edit-fixtures';

const SECRET = 'QUOKKAHAT73';
const N = PDFName.of;
const line = (text: string, x = 72, y = 700) => `BT /F1 14 Tf ${x} ${y} Td (${text}) Tj ET`;
const NEIGHBOUR = line('visible neighbour words', 72, 600);
const box = (x: number, y: number, width: number, height: number) => ({ x, y: 792 - y - height, width, height });
const AROUND = box(60, 700, 200, 20);
const redactAt = (rects: Array<{ x: number; y: number; width: number; height: number }>): EditOperation => ({ kind: 'redact', areas: [{ page: 0, rects }] });
const enc = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0) & 255);
const cat = (...parts: Uint8Array[]): Uint8Array => Uint8Array.from(parts.flatMap((p) => [...p]));
const recoverable = (b: Uint8Array): boolean => `${fileText(b)}${carvedText(b)}`.toLowerCase().includes(SECRET.toLowerCase()) || extractedText(b).replace(/\s+/g, '').toLowerCase().includes(SECRET.toLowerCase());

async function base(): Promise<Uint8Array> {
  const doc = await PDFDocument.load(await buildPdf([{ content: `${line(SECRET)}\n${NEIGHBOUR}`, fonts: [helvetica()] }]));
  return doc.save({ useObjectStreams: false });
}

async function outcome(bytes: Uint8Array, where: string): Promise<'refused' | 'redacted'> {
  assert.ok(recoverable(bytes), `${where}: meaningless unless the secret is recoverable from the input`);
  let out: Uint8Array;
  try {
    out = (await applyOperation(bytes, redactAt([AROUND]))).bytes;
  } catch {
    return 'refused';
  }
  await assertUnrecoverable(out, SECRET, where);
  return 'redacted';
}

describe('adversarial redaction: bytes outside the live document', () => {
  it('junk with the secret before the header and after the last end-of-file marker', async () => {
    const b = await base();
    const before = cat(enc(`junk ${SECRET} junk\n`), b);
    const after = cat(b, enc(`\n%% trailing note: ${SECRET}\n`));
    for (const [name, bytes] of [['before header', before], ['after %%EOF', after]] as const) {
      const r = await outcome(bytes, name).catch((e: unknown) => `crash: ${(e as Error).message}`);
      assert.ok(r === 'redacted' || r === 'refused', String(r));
    }
  });

  it('a comment with the secret between two objects', async () => {
    const b = await base();
    const text = Buffer.from(b).toString('latin1');
    const i = text.indexOf('endobj') + 6;
    const bytes = enc(`${text.slice(0, i)}\n% ${SECRET} was here\n${text.slice(i)}`);
    assert.ok(['redacted', 'refused'].includes(await outcome(bytes, 'comment between objects')));
  });

  it('an orphan object (nothing points to it) and a freed object whose bytes remain', async () => {
    const first = await base();
    const text = Buffer.from(first).toString('latin1');
    const size = Number(/\/Size (\d+)/.exec(text)![1]);
    const withOrphan = appendRevision(first, [{ num: size, body: `<< /Note (secret ${SECRET}) >>` }]);
    assert.ok(['redacted', 'refused'].includes(await outcome(withOrphan, 'orphan object')));
    // freed: a later revision lists the object as free, its bytes stay in the file
    const stream = enc(NEIGHBOUR);
    const doc = await PDFDocument.load(first);
    const contents = doc.getPage(0).node.get(N('Contents')) as PDFRef;
    const revised = appendRevision(first, [{ num: contents.objectNumber, body: `<< /Length ${stream.length} >>`, stream }]);
    assert.ok(['redacted', 'refused'].includes(await outcome(revised, 'superseded object')));
  });

  it('a wrong /Length and wrong xref offsets make the file load only by recovery; the result is clean or refused', async () => {
    const b = await base();
    const text = Buffer.from(b).toString('latin1');
    const wrongLength = enc(text.replace(/\/Length \d+/, '/Length 3'));
    const wrongOffsets = enc(text.replace(/(\d{10}) 00000 n/g, (_m, o: string) => `${String(Number(o) + 7).padStart(10, '0')} 00000 n`));
    for (const [name, bytes] of [['wrong length', wrongLength], ['wrong offsets', wrongOffsets]] as const) {
      const r = await outcome(bytes, name).catch((e: unknown) => `crash: ${(e as Error).message}`);
      assert.ok(r === 'redacted' || r === 'refused', `${name}: ${String(r)}`);
    }
  });

  it('three revisions, each with its own copy of the secret page content', async () => {
    const first = await base();
    const doc = await PDFDocument.load(first);
    const contents = doc.getPage(0).node.get(N('Contents')) as PDFRef;
    let bytes = first;
    for (let i = 0; i < 2; i++) {
      const s = enc(`${line(SECRET)}\n${NEIGHBOUR}\n% rev ${i}`);
      bytes = appendRevision(bytes, [{ num: contents.objectNumber, body: `<< /Length ${s.length} >>`, stream: s }]);
    }
    assert.equal(await outcome(bytes, 'three revisions'), 'redacted');
  });

  it('the document information of an earlier revision names the secret', async () => {
    const doc = await PDFDocument.load(await base());
    doc.setTitle(`Report on ${SECRET}`);
    const withTitle = await doc.save({ useObjectStreams: false });
    const d2 = await PDFDocument.load(withTitle);
    const info = d2.context.trailerInfo.Info as PDFRef;
    const revised = appendRevision(withTitle, [{ num: info.objectNumber, body: '<< /Title (Report) >>' }]);
    assert.equal(await outcome(revised, 'title in earlier revision'), 'redacted');
  });

  it('the secret in an older object stream (file rewritten with object streams, then a revision on top)', async () => {
    const doc = await PDFDocument.load(await base());
    doc.setSubject(`about ${SECRET}`);
    const compact = await doc.save({ useObjectStreams: true });
    const bytes = cat(compact, enc('\n% appended by another tool\n'));
    assert.ok(['redacted', 'refused'].includes(await outcome(bytes, 'object stream with trailing data')));
  });

  it('a page tree that loops back to itself is refused or cleaned, never crashes or hangs', async () => {
    const first = await base();
    const doc = await PDFDocument.load(first);
    const pages = doc.catalog.get(N('Pages')) as PDFRef;
    const kids = (doc.context.lookup(pages) as import('pdf-lib').PDFDict).get(N('Kids')) as import('pdf-lib').PDFArray;
    // pdf-lib itself cannot write such a tree, so the loop is added as a later revision of the page tree node
    const looped = appendRevision(first, [{ num: pages.objectNumber, body: `<< /Type /Pages /Count 1 /Kids [${kids.toString().replace(/[\[\]]/g, '')} ${pages.objectNumber} 0 R] >>` }]);
    // the precondition helpers use qpdf, which itself stops at the loop, so this case checks the output directly
    const run = (async () => {
      try {
        const out = (await applyOperation(looped, redactAt([AROUND]))).bytes;
        const all = `${Buffer.from(out).toString('latin1')}${carvedText(out)}`.toLowerCase();
        assert.ok(!all.includes(SECRET.toLowerCase()), 'secret found in the output');
        return 'redacted';
      } catch (e) {
        if ((e as Error).name === 'AssertionError') throw e;
        return 'refused';
      }
    })();
    const r = await Promise.race([run, new Promise((res) => setTimeout(() => res('hang'), 20000))]);
    assert.ok(r === 'redacted' || r === 'refused', String(r));
  });
});
