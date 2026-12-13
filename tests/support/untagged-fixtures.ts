/** An untagged document like an office export: sized headings, two paragraphs of several lines, a picture, rules and boxes, a link and a field. */

import { PDFDocument, PDFName, PDFString, StandardFonts, rgb } from 'pdf-lib';

export interface UntaggedOptions {
  link?: boolean;
  field?: boolean;
  image?: boolean;
  pages?: number;
}

export async function untaggedDoc(o: UntaggedOptions = {}): Promise<Uint8Array> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const png = await doc.embedPng(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEklEQVR4nGP4z8Dwn4GBgQEAFgYC/ZYmV9YAAAAASUVORK5CYII=', 'base64'));
  for (let p = 0; p < (o.pages ?? 1); p++) {
    const page = doc.addPage([612, 792]);
    page.drawRectangle({ x: 0, y: 740, width: 612, height: 52, color: rgb(0.9, 0.93, 1) });
    page.drawText(`Annual Report ${p + 1}`, { x: 72, y: 750, size: 24, font: bold });
    page.drawLine({ start: { x: 72, y: 735 }, end: { x: 540, y: 735 }, thickness: 1, color: rgb(0.3, 0.3, 0.3) });
    const para1 = ['This paragraph introduces the report and', 'continues over a second line and then', 'a third line of ordinary body text.'];
    para1.forEach((t, i) => page.drawText(t, { x: 72, y: 700 - i * 14, size: 11, font }));
    page.drawText('Results', { x: 72, y: 630, size: 16, font: bold });
    const para2 = ['The second paragraph comes after a heading', 'and also has two lines.'];
    para2.forEach((t, i) => page.drawText(t, { x: 72, y: 605 - i * 14, size: 11, font }));
    if (o.image !== false) page.drawImage(png, { x: 72, y: 480, width: 100, height: 100 });
    page.drawText('Visit the Paperwright site', { x: 72, y: 440, size: 11, font, color: rgb(0, 0, 0.8) });
    if (o.link && p === 0) {
      const ctx = doc.context;
      const annot = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [72, 436, 200, 452], Border: [0, 0, 0], A: { S: 'URI', URI: PDFString.of('https://example.org/') }, Contents: PDFString.of('Example site') }));
      page.node.set(PDFName.of('Annots'), ctx.obj([annot]));
    }
    page.drawText('Page footer', { x: 72, y: 40, size: 9, font });
  }
  if (o.field) {
    const form = doc.getForm();
    const f = form.createTextField('name');
    f.addToPage(doc.getPage(0), { x: 72, y: 380, width: 200, height: 20 });
    // a tooltip
    f.acroField.dict.set(PDFName.of('TU'), PDFString.of('Your name'));
  }
  return doc.save({ useObjectStreams: false });
}
