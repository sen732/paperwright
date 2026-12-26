import { PDFDocument, StandardFonts } from 'pdf-lib';
import { applyOperation } from '../../src/engine/edit/operations';
import type { EditOperation } from '../../src/engine/edit/types';

const text = (s: string): Uint8Array => new TextEncoder().encode(s);
const run = async (bytes: Uint8Array, ops: EditOperation[]): Promise<Uint8Array> => {
  let out = bytes;
  for (const op of ops) out = (await applyOperation(out, op)).bytes;
  return out;
};

/** Two revisions with the same words on the pages; the second has one page more, in front, and other comments, fields, bookmarks and files. */
export async function extrasPair(): Promise<{ a: Uint8Array; b: Uint8Array }> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const font = await doc.embedFont(StandardFonts.Helvetica);
  ['The first chapter speaks about rivers and lakes', 'Second chapter, all about mountains and snow'].forEach((line) => doc.addPage([612, 792]).drawText(line, { x: 72, y: 700, size: 14, font }));
  const form = doc.getForm();
  const page = doc.getPage(1);
  for (const [i, n] of ['name', 'city', 'secret'].entries()) {
    const f = form.createTextField(n);
    f.setText(n === 'secret' ? 'hunter2' : n === 'city' ? 'Cebu' : 'Ana');
    if (n === 'secret') f.enablePassword();
    f.addToPage(page, { x: 72, y: 500 - i * 40, width: 200, height: 24 });
  }
  doc.setTitle('Draft');
  const base = await doc.save();
  const note = (p: number, y: number, contents: string): EditOperation => ({ kind: 'annotate', page: p, specs: [{ kind: 'note', color: { r: 1, g: 1, b: 0 }, opacity: 1, contents, author: 'Ana', rects: [{ x: 300, y, width: 20, height: 20 }] }] });
  const a = await run(base, [
    note(1, 200, 'Check the height'),
    note(1, 300, 'Stays as it is'),
    note(0, 200, 'Remove me'),
    { kind: 'bookmarks', tree: [{ title: 'Rivers', page: 0, open: true, children: [] }, { title: 'Mountains', page: 1, open: true, children: [] }] },
    { kind: 'attachment-add', name: 'prices.csv', bytes: text('a,1') },
    { kind: 'attachment-add', name: 'same.txt', bytes: text('same') },
  ]);
  const first = await PDFDocument.create({ updateMetadata: false });
  first.addPage([612, 792]).drawText('A completely new opening page with thanks to everyone', { x: 72, y: 700, size: 14 });
  const b = await run(base, [
    note(1, 200, 'Check the height again'),
    note(1, 300, 'Stays as it is'),
    note(0, 400, 'New here'),
    { kind: 'fill-form', values: { city: 'Davao', secret: 'hunter3' } },
    { kind: 'delete-form-field', name: 'name' },
    { kind: 'bookmarks', tree: [{ title: 'Rivers', page: 0, open: true, children: [] }, { title: 'High mountains', page: 1, open: true, children: [] }] },
    { kind: 'attachment-add', name: 'prices.csv', bytes: text('a,2') },
    { kind: 'attachment-add', name: 'same.txt', bytes: text('same') },
    { kind: 'insert-pages', at: 0, source: await first.save() },
  ]);
  const titled = await PDFDocument.load(b, { updateMetadata: false });
  titled.setTitle('Final');
  return { a, b: await titled.save({ updateFieldAppearances: false }) };
}
