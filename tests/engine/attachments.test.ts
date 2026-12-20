/**
 * Embedded files. Independent checks: pikepdf builds the fixtures and reads the results (its own attachment API), poppler's
 * pdfdetach lists and extracts what Paperwright wrote, qpdf --check validates the structure.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { extractAttachment, listAttachments } from '../../src/engine/edit';
import { applyOperation } from '../../src/engine/edit/operations';
import { runPython } from '../support/page-render';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-att-t-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
let n = 0;
const tmp = (bytes: Uint8Array, ext = 'pdf'): string => {
  const f = path.join(dir, `f${n++}.${ext}`);
  fs.writeFileSync(f, bytes);
  return f;
};
const qpdfOk = (bytes: Uint8Array): void => {
  const q = spawnSync('qpdf', ['--check', tmp(bytes)], { encoding: 'utf8' });
  assert.equal(q.status, 0, q.stdout + q.stderr);
};
const md5 = (b: Uint8Array | Buffer): string => crypto.createHash('md5').update(b).digest('hex');
const load = async (bytes: Uint8Array): Promise<PDFDocument> => PDFDocument.load(bytes, { updateMetadata: false });

const textBytes = Buffer.from('Quarterly figures,2026\nQ1,100\nQ2,140\n'.repeat(40));
const binBytes = Buffer.from(Array.from({ length: 5000 }, (_, i) => (i * 37 + 11) & 255));

/** pikepdf makes: two document attachments (one with a description and date) and a paper-clip note on page 2. */
function fixture(): Uint8Array {
  const out = path.join(dir, `fx${n++}.pdf`);
  fs.writeFileSync(path.join(dir, 'figures.csv'), textBytes);
  fs.writeFileSync(path.join(dir, 'blob.bin'), binBytes);
  const r = runPython(
    `
import pikepdf, sys, datetime
d = sys.argv[1]
pdf = pikepdf.new()
for _ in range(2): pdf.add_blank_page(page_size=(200, 200))
fs1 = pikepdf.AttachedFileSpec(pdf, open(d + '/figures.csv', 'rb').read(), mime_type='text/csv', description='Quarterly figures', filename='figures.csv', relationship=pikepdf.Name.Data)
fs2 = pikepdf.AttachedFileSpec(pdf, open(d + '/blob.bin', 'rb').read(), mime_type='application/octet-stream', description='Binary blob', filename='blob.bin')
pdf.attachments['figures.csv'] = fs1
pdf.attachments['blob.bin'] = fs2
note = pikepdf.AttachedFileSpec(pdf, b'hello from the note', mime_type='text/plain', filename='note.txt')
annot = pdf.make_indirect(pikepdf.Dictionary(Type=pikepdf.Name.Annot, Subtype=pikepdf.Name.FileAttachment, Rect=[10, 10, 30, 30], Name=pikepdf.Name.PushPin, Contents=pikepdf.String('A note'), FS=note.obj, F=4))
pdf.pages[1].Annots = pikepdf.Array([annot])
pdf.save(sys.argv[2])
`,
    dir,
    out,
  );
  assert.equal(r.status, 0, r.stderr);
  return new Uint8Array(fs.readFileSync(out));
}
const detach = (bytes: Uint8Array): string[] => {
  const r = spawnSync('pdfdetach', ['-list', tmp(bytes)], { encoding: 'utf8' });
  // Lists document-level attachments only. Older poppler shows a paper-clip note's file as "a file pinned to page N"; poppler 26
  // (the Windows test build) lists it by its file name, so the fixture's note (note.txt) is left out here too; tests check it
  // through pikepdf and listAttachments instead.
  return r.stdout.split(/\r?\n/).filter((l) => /^\d+:/.test(l)).map((l) => l.replace(/^\d+:\s*/, '').replace(/^'(.*)'$/, '$1')).filter((l) => !/^a file pinned to page/.test(l) && l !== 'note.txt');
};
/** An independent extraction (pypdf; this image's pdfdetach only lists): the bytes of the attachment with this name. */
const detachBytes = (bytes: Uint8Array, name: string): Buffer => {
  const out = path.join(dir, `d${n++}.out`);
  const r = runPython("import pypdf,sys\nfor f in pypdf.PdfReader(sys.argv[1]).attachment_list:\n    if f.name == sys.argv[3]:\n        open(sys.argv[2],'wb').write(f.content)\n        break\nelse:\n    sys.exit(3)", tmp(bytes), out, name);
  assert.equal(r.status, 0, `${name}: ${r.stderr}`);
  return fs.readFileSync(out);
};

describe('listing and extracting', () => {
  it('lists document attachments and the note, with sizes, types, descriptions, checksums and relationship', async () => {
    const list = listAttachments(await load(fixture()));
    assert.equal(list.length, 3);
    const csv = list.find((a) => a.fileName === 'figures.csv')!;
    assert.equal(csv.source, 'document');
    assert.equal(csv.description, 'Quarterly figures');
    assert.equal(csv.mime, 'text/csv');
    assert.equal(csv.declaredSize, textBytes.length);
    assert.equal(csv.actualSize, textBytes.length);
    assert.equal(csv.checksum, md5(textBytes));
    assert.equal(csv.checksumMatches, true);
    assert.equal(csv.relationship, 'Data');
    assert.equal(csv.risky, false);
    const note = list.find((a) => a.source === 'annotation')!;
    assert.equal(note.page, 2);
    assert.equal(note.fileName, 'note.txt');
    assert.equal(note.actualSize, 'hello from the note'.length);
    assert.equal(new Set(list.map((a) => a.id)).size, 3, 'ids are unique');
  });

  it('extracted bytes are identical to what pikepdf and pdfdetach read', async () => {
    const src = fixture();
    const doc = await load(src);
    const list = listAttachments(doc);
    for (const a of list.filter((x) => x.source === 'document')) {
      const got = extractAttachment(doc, a.id);
      const want = a.fileName === 'figures.csv' ? textBytes : binBytes;
      assert.equal(Buffer.compare(Buffer.from(got.bytes), want), 0, a.fileName);
    }
    const names = detach(src);
    assert.ok(names.includes('figures.csv') && names.includes('blob.bin'));
    assert.equal(Buffer.compare(detachBytes(src, 'blob.bin'), binBytes), 0);
    const note = extractAttachment(doc, list.find((x) => x.source === 'annotation')!.id);
    assert.equal(Buffer.from(note.bytes).toString(), 'hello from the note');
  });

  it('flags a checksum that does not match, an entry that holds no data, and a program-like name', async () => {
    const out = path.join(dir, `bad${n++}.pdf`);
    const r = runPython(
      `
import pikepdf, sys
pdf = pikepdf.new(); pdf.add_blank_page()
fs1 = pikepdf.AttachedFileSpec(pdf, b'payload', mime_type='text/plain', filename='setup.exe')
pdf.attachments['setup.exe'] = fs1
ef = pdf.attachments['setup.exe'].obj.EF.F
ef.Params.CheckSum = pikepdf.String(b'\\x00' * 16)
ext = pdf.make_indirect(pikepdf.Dictionary(Type=pikepdf.Name.Filespec, F=pikepdf.String('elsewhere.txt')))
pdf.Root.Names.EmbeddedFiles.Names.append(pikepdf.String('z-elsewhere.txt')); pdf.Root.Names.EmbeddedFiles.Names.append(ext)
pdf.save(sys.argv[1])
`,
      out,
    );
    assert.equal(r.status, 0, r.stderr);
    const doc = await load(new Uint8Array(fs.readFileSync(out)));
    const list = listAttachments(doc);
    const exe = list.find((a) => a.fileName === 'setup.exe')!;
    assert.equal(exe.checksumMatches, false);
    assert.equal(exe.risky, true);
    const ext = list.find((a) => a.fileName === 'elsewhere.txt')!;
    assert.equal(ext.external, true);
    assert.match(ext.problem ?? '', /elsewhere/);
    assert.throws(() => extractAttachment(doc, ext.id), /holds no data/);
  });
});

describe('adding and removing', () => {
  it('adds a file: pdfdetach and pikepdf read the same bytes, the existing ones stay, names are unique', async () => {
    const src = fixture();
    const payload = Buffer.from('%PDF-fake attachment\n'.repeat(500));
    const a = await applyOperation(src, { kind: 'attachment-add', name: 'figures.csv', bytes: new Uint8Array(payload), description: 'second copy', modified: Date.UTC(2026, 0, 5, 12, 30, 0) });
    qpdfOk(a.bytes);
    assert.match(a.warnings.map((w) => w.message).join('\n'), /Attached figures \(2\)\.csv/);
    const names = detach(a.bytes);
    assert.deepEqual([...names].sort(), ['blob.bin', 'figures (2).csv', 'figures.csv']);
    assert.equal(Buffer.compare(detachBytes(a.bytes, 'figures (2).csv'), payload), 0);
    assert.equal(Buffer.compare(detachBytes(a.bytes, 'figures.csv'), textBytes), 0, 'the earlier attachment is unchanged');
    const r = runPython("import pikepdf,sys,json\npdf=pikepdf.open(sys.argv[1])\nspec=pdf.attachments['figures (2).csv']\nf=spec.get_file()\nprint(json.dumps({'d':spec.description,'size':f.size,'cs':f.md5.hex() if f.md5 else f.checksum.hex() if f.checksum else '','mod':str(f.mod_date),'n':len(pdf.attachments),'keys':list(pdf.attachments.keys())}))", tmp(a.bytes));
    assert.equal(r.status, 0, r.stderr);
    const got = JSON.parse(r.stdout) as { d: string; size: number; cs: string; mod: string; n: number; keys: string[] };
    assert.equal(got.d, 'second copy');
    assert.equal(got.size, payload.length);
    assert.equal(got.cs, md5(payload));
    assert.equal(got.mod, '2026-01-05 12:30:00+00:00');
    assert.equal(got.n, 3);
    assert.deepEqual(got.keys, [...got.keys].sort(), 'the name tree is sorted');
    assert.equal((await load(a.bytes)).getPageCount(), 2);
  });

  it('adds to a file with no attachments, handles non-ASCII names, and writes valid PDF structure', async () => {
    const doc = await PDFDocument.create({ updateMetadata: false });
    doc.addPage([100, 100]);
    const src = new Uint8Array(await doc.save({ useObjectStreams: false }));
    const a = await applyOperation(src, { kind: 'attachment-add', name: 'Résumé – 日本語.txt', bytes: new Uint8Array(Buffer.from('héllo')) });
    qpdfOk(a.bytes);
    const list = listAttachments(await load(a.bytes));
    assert.equal(list.length, 1);
    assert.equal(list[0]!.fileName, 'Résumé – 日本語.txt');
    const got = extractAttachment(await load(a.bytes), list[0]!.id);
    assert.equal(Buffer.from(got.bytes).toString('utf8'), 'héllo');
    const r = runPython("import pikepdf,sys\npdf=pikepdf.open(sys.argv[1])\nprint(list(pdf.attachments.keys())[0]); print(len(pdf.attachments['Résumé – 日本語.txt'].get_file().read_bytes()))", tmp(a.bytes));
    assert.equal(r.stdout.trim().split('\n')[1], String(Buffer.from('héllo').length));
  });

  it('refuses an empty name or no data; paths in a name are cut to the file name', async () => {
    const doc = await PDFDocument.create({ updateMetadata: false });
    doc.addPage([100, 100]);
    const src = new Uint8Array(await doc.save({ useObjectStreams: false }));
    await assert.rejects(applyOperation(src, { kind: 'attachment-add', name: '  ', bytes: new Uint8Array([1]) }), /no file name/);
    await assert.rejects(applyOperation(src, { kind: 'attachment-add', name: 'x', bytes: 'nope' as never }));
    const a = await applyOperation(src, { kind: 'attachment-add', name: '..\\..\\Windows\\evil.txt', bytes: new Uint8Array([1]) });
    assert.equal(listAttachments(await load(a.bytes))[0]!.fileName, 'evil.txt');
  });

  it('removes a document attachment and a note; the others stay; the data is gone from the saved file', async () => {
    const src = fixture();
    const list = listAttachments(await load(src));
    const blob = list.find((x) => x.fileName === 'blob.bin')!;
    const note = list.find((x) => x.source === 'annotation')!;
    const out = await applyOperation(src, { kind: 'attachment-remove', ids: [blob.id, note.id] });
    qpdfOk(out.bytes);
    assert.deepEqual(detach(out.bytes), ['figures.csv']);
    const after = listAttachments(await load(out.bytes));
    assert.deepEqual(after.map((a) => a.fileName), ['figures.csv']);
    const r = runPython("import pikepdf,sys\npdf=pikepdf.open(sys.argv[1])\nn=sum(1 for o in pdf.objects if isinstance(o,pikepdf.Stream) and str(o.get('/Type'))=='/EmbeddedFile')\nprint(n, len(pdf.pages[1].get('/Annots', [])))", tmp(out.bytes));
    assert.equal(r.stdout.trim(), '1 0', 'only one embedded-file stream is left and the note is gone');
    assert.ok(out.bytes.length < src.length);
    await assert.rejects(applyOperation(src, { kind: 'attachment-remove', ids: ['d999999'] }), /none of the chosen/);
  });

  it('removing the last attachment removes the empty name tree entry', async () => {
    const src = fixture();
    const ids = listAttachments(await load(src)).filter((a) => a.source === 'document').map((a) => a.id);
    const out = await applyOperation(src, { kind: 'attachment-remove', ids });
    qpdfOk(out.bytes);
    const r = runPython("import pikepdf,sys\npdf=pikepdf.open(sys.argv[1])\nprint('/Names' in pdf.Root and '/EmbeddedFiles' in pdf.Root.Names, len(pdf.attachments))", tmp(out.bytes));
    assert.equal(r.stdout.trim(), 'False 0');
  });

  it('saves and reopens: add then remove returns to the original attachment list; a 20 MB file is attached in reasonable time', async () => {
    const src = fixture();
    const big = new Uint8Array(20 * 1024 * 1024).map((_, i) => (i * 31 + (i >> 7)) & 255);
    const t0 = performance.now();
    const a = await applyOperation(src, { kind: 'attachment-add', name: 'big.dat', bytes: big });
    const ms = performance.now() - t0;
    assert.ok(ms < 20_000, `${ms} ms`);
    const id = listAttachments(await load(a.bytes)).find((x) => x.fileName === 'big.dat')!;
    assert.equal(id.actualSize, big.length);
    assert.equal(id.checksumMatches, true);
    const b = await applyOperation(a.bytes, { kind: 'attachment-remove', ids: [id.id] });
    assert.deepEqual(listAttachments(await load(b.bytes)).map((x) => x.fileName).sort(), ['blob.bin', 'figures.csv', 'note.txt']);
    assert.ok(b.bytes.length < src.length * 1.2);
  });
});
