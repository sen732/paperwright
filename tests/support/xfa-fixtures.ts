import { PDFBool, PDFDocument, PDFName, PDFString } from 'pdf-lib';

export const XFA_MARK = 'xfa-old-value';

/** A form with ordinary fields and an XFA copy of it, or one whose form exists only in the XFA. */
export async function xfaForm(kind: 'copy' | 'only' | 'needs-rendering'): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  page.drawText(kind === 'copy' ? 'Application form' : 'Please wait...', { x: 72, y: 740, size: 14 });
  const form = doc.getForm();
  if (kind !== 'only') {
    const field = form.createTextField('name');
    field.setText('Old');
    field.addToPage(page, { x: 72, y: 690, width: 200, height: 24 });
    form.updateFieldAppearances();
  }
  const ctx = doc.context;
  const part = (xml: string) => ctx.register(ctx.stream(xml));
  form.acroForm.dict.set(
    PDFName.of('XFA'),
    ctx.obj([
      PDFString.of('template'),
      part('<template xmlns="http://www.xfa.org/schema/xfa-template/3.0/"><subform name="form1"><field name="name"/></subform></template>'),
      PDFString.of('datasets'),
      part(`<xfa:datasets xmlns:xfa="http://www.xfa.org/schema/xfa-data/1.0/"><xfa:data><form1><name>${XFA_MARK}</name></form1></xfa:data></xfa:datasets>`),
    ]),
  );
  if (kind === 'needs-rendering') doc.catalog.set(PDFName.of('NeedsRendering'), PDFBool.True);
  return doc.save({ useObjectStreams: false, updateFieldAppearances: false });
}
