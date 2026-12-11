/**
 * Adversarial variants of a one-page document whose last text block is the line to be redacted: the whole page is also drawn
 * (moved 250 pt down, so the redaction rectangle does not touch it) by a form XObject, by an annotation appearance, or the font
 * is named by the AcroForm default resources. Used to prove that redaction never empties a glyph that other drawing still needs.
 */

import { runPython } from './page-render';

const SCRIPT = String.raw`
import sys, pikepdf
src, dst, mode, y0, y1 = sys.argv[1], sys.argv[2], sys.argv[3], float(sys.argv[4]), float(sys.argv[5])
SHIFT = 250
pdf = pikepdf.open(src)
page = pdf.pages[0]
content = b''.join(s.read_bytes() for s in (page.Contents if isinstance(page.Contents, pikepdf.Array) else [page.Contents]))
fonts = page.Resources.Font
bbox = [0, y0, 595, y1]
if mode in ('form', 'annot', 'nested'):
    form = pdf.make_stream(content)
    form['/Type'] = pikepdf.Name.XObject; form['/Subtype'] = pikepdf.Name.Form
    form['/BBox'] = bbox
    form['/Resources'] = pikepdf.Dictionary(Font=fonts)
    if mode == 'nested':
        outer = pdf.make_stream(b'q /In Do Q')
        outer['/Type'] = pikepdf.Name.XObject; outer['/Subtype'] = pikepdf.Name.Form
        outer['/BBox'] = bbox
        outer['/Resources'] = pikepdf.Dictionary(XObject=pikepdf.Dictionary(In=form))
        form = outer
    if mode == 'annot':
        annot = pdf.make_indirect(pikepdf.Dictionary(Type=pikepdf.Name.Annot, Subtype=pikepdf.Name.Stamp, Rect=[0, y0 - SHIFT, 595, y1 - SHIFT], F=4, AP=pikepdf.Dictionary(N=form)))
        page.Annots = pikepdf.Array([annot])
    else:
        xo = page.Resources.get('/XObject') or pikepdf.Dictionary()
        xo['/Fm1'] = form
        page.Resources.XObject = xo
        page.Contents = pdf.make_stream(content + b'\nq 1 0 0 1 0 -250 cm /Fm1 Do Q')
elif mode == 'dr':
    first = list(fonts.keys())[0]
    pdf.Root.AcroForm = pikepdf.Dictionary(Fields=pikepdf.Array([]), DR=pikepdf.Dictionary(Font=pikepdf.Dictionary({first: fonts[first]})))
pdf.save(dst)
`;

/** `band` is the vertical extent (page coordinates) holding the text lines of the source document. */
export function withVariant(srcPath: string, dstPath: string, mode: 'form' | 'annot' | 'nested' | 'dr', band: [number, number]): void {
  const r = runPython(SCRIPT, srcPath, dstPath, mode, String(band[0]), String(band[1]));
  if (r.status !== 0) throw new Error(`variant ${mode} failed: ${r.stderr}`);
}
