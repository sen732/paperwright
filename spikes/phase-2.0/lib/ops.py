#!/usr/bin/env python3
"""Spike operations through pikepdf (qpdf C++ library) and pypdf. Usage: ops.py <engine> <op> <in> <out> [password]"""
import sys, pikepdf
engine, op, src, dst = sys.argv[1:5]; pw = sys.argv[5] if len(sys.argv) > 5 else ''
if engine == 'pikepdf':
    pdf = pikepdf.open(src, password=pw)
    enc = None
    if op == 'noop': pass
    elif op == 'rotate': pdf.pages[0].rotate(90, relative=True)
    elif op == 'delete': del pdf.pages[1]
    elif op == 'reorder': pdf.pages.reverse()
    elif op == 'merge':
        other = pikepdf.open(src, password=pw); pdf.pages.extend(other.pages)
    elif op == 'metadata': pdf.docinfo['/Title'] = 'Edited title'
    elif op == 'addtext':
        pg = pdf.pages[0]
        pg.contents_add(pikepdf.Stream(pdf, b'q BT /Helv0 14 Tf 72 100 Td (Added by Paperwright spike) Tj ET Q'), prepend=False)
        res = pg.Resources
        if '/Font' not in res: res.Font = pikepdf.Dictionary()
        res.Font.Helv0 = pdf.make_indirect(pikepdf.Dictionary(Type=pikepdf.Name.Font, Subtype=pikepdf.Name.Type1, BaseFont=pikepdf.Name.Helvetica))
    else: raise SystemExit(f'unsupported op {op}')
    # Preserve encryption exactly like qpdf's --copy-encryption semantics when the source was encrypted
    pdf.save(dst, encryption=True if pdf.is_encrypted else None)
elif engine == 'pypdf-incremental':
    import shutil
    from pypdf import PdfWriter
    shutil.copy(src, dst)
    w = PdfWriter(dst, incremental=True)
    if pw and w.is_encrypted: w.decrypt(pw)
    if op == 'metadata': w.add_metadata({'/Title': 'Edited title'})
    elif op == 'rotate': w.pages[0].rotate(90)
    elif op == 'noop': pass
    else: raise SystemExit(f'unsupported op {op}')
    w.write(dst)
