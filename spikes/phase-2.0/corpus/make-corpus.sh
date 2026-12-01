#!/usr/bin/env bash
# Builds the Phase 2.0 spike corpus from independent producers. Usage: make-corpus.sh <outdir>
set -euo pipefail
OUT="$1"; mkdir -p "$OUT/src"; cd "$OUT"
cat > src/doc.html <<'H'
<html lang="en"><head><title>Spike Doc</title></head><body>
<h1>Quarterly Report</h1><p>Revenue grew by twelve percent. Naïve café résumé — ünïcödé text.</p>
<ul><li>First item</li><li>Second item</li></ul>
<table border=1><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>
<p><a href="https://example.com">A link</a></p></body></html>
H
python3 - <<'P'
import pathlib
from playwright.sync_api import sync_playwright
with sync_playwright() as p:
    b=p.chromium.launch(); pg=b.new_page()
    pg.goto(pathlib.Path('src/doc.html').resolve().as_uri())
    pg.pdf(path='chromium-tagged.pdf', tagged=True, outline=True, print_background=True)
    b.close()
P
soffice --headless --convert-to pdf --outdir lo src/doc.html >/dev/null 2>&1 || true
[ -f lo/doc.pdf ] && cp lo/doc.pdf libreoffice-text.pdf || true
python3 - <<'P'
import pikepdf
from pikepdf import Pdf, Dictionary, Name, Array, String
# multipage, annotated, form
pdf=Pdf.new()
font=pdf.make_indirect(Dictionary(Type=Name.Font,Subtype=Name.Type1,BaseFont=Name.Helvetica))
for i in range(4):
    c=pikepdf.Stream(pdf,f"BT /F1 18 Tf 72 700 Td (Page {i+1} of four: Hello Paperwright) Tj ET\nBT /F1 12 Tf 72 650 Td [(Kern)-120(ed te)30(xt)] TJ ET".encode())
    pg=pdf.add_blank_page(page_size=(612,792)); pg.Contents=pdf.make_indirect(c); pg.Resources=Dictionary(Font=Dictionary(F1=font))
pdf.Root.PageLabels=Dictionary(Nums=Array([0,Dictionary(S=Name.r)]))
pdf.open_metadata().__enter__()
pdf.docinfo['/Title']='Multi'; pdf.docinfo['/Author']='Spike'
pdf.save('multipage.pdf')
# annotations: link, highlight, text note, freetext
pdf=Pdf.open('multipage.pdf')
pg=pdf.pages[0]
ann=[
 Dictionary(Type=Name.Annot,Subtype=Name.Link,Rect=[72,690,300,712],Border=[0,0,1],A=Dictionary(S=Name.URI,URI=String('https://example.com'))),
 Dictionary(Type=Name.Annot,Subtype=Name.Highlight,Rect=[72,695,250,715],QuadPoints=[72,715,250,715,72,695,250,695],C=[1,1,0],Contents=String('hl')),
 Dictionary(Type=Name.Annot,Subtype=Name.Text,Rect=[400,700,420,720],Contents=String('Note'),Name=Name.Comment,Open=False),
]
pg.Annots=pdf.make_indirect(Array([pdf.make_indirect(a) for a in ann]))
pdf.save('annotated.pdf')
# AcroForm: text field + checkbox
pdf=Pdf.open('multipage.pdf'); pg=pdf.pages[0]
helv=pdf.make_indirect(Dictionary(Type=Name.Font,Subtype=Name.Type1,BaseFont=Name.Helvetica,Encoding=Name.WinAnsiEncoding))
tf=pdf.make_indirect(Dictionary(Type=Name.Annot,Subtype=Name.Widget,FT=Name.Tx,T=String('name'),V=String('Ada'),Rect=[72,500,300,525],DA=String('/Helv 12 Tf 0 g'),F=4,P=pg.obj))
cb=pdf.make_indirect(Dictionary(Type=Name.Annot,Subtype=Name.Widget,FT=Name.Btn,T=String('agree'),V=Name.Off,AS=Name.Off,Rect=[72,450,90,468],F=4,P=pg.obj))
pg.Annots=Array([tf,cb])
pdf.Root.AcroForm=Dictionary(Fields=Array([tf,cb]),DA=String('/Helv 0 Tf 0 g'),DR=Dictionary(Font=Dictionary(Helv=helv)),NeedAppearances=True)
pdf.save('form.pdf')
# encrypted AES-256 (user pw 'user', owner 'owner') and RC4/permissions
pdf=Pdf.open('multipage.pdf')
pdf.save('encrypted-aes256.pdf',encryption=pikepdf.Encryption(user='user',owner='owner',R=6))
pdf.save('encrypted-aes128-owner-only.pdf',encryption=pikepdf.Encryption(user='',owner='owner',R=4,allow=pikepdf.Permissions(modify_other=False,modify_annotation=False,extract=False)))
# incremental-update PDF (appended revision) and object-stream/xref-stream compressed
pdf=Pdf.open('multipage.pdf'); pdf.save('objstm.pdf',object_stream_mode=pikepdf.ObjectStreamMode.generate,compress_streams=True)
P
# incremental update: a real appended revision (original bytes kept, new section appended)
cp multipage.pdf incremental.pdf
python3 - <<'P'
from pypdf import PdfWriter
w=PdfWriter('incremental.pdf', incremental=True)
w.add_metadata({'/Subject':'revision 2'})
w.write('incremental.pdf')
P
qpdf --linearize multipage.pdf linearized.pdf
ls -la
