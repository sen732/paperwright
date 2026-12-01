#!/usr/bin/env python3
"""Builds malformed / unusual-structure variants from a clean PDF. Usage: make-malformed.py <clean.pdf> <outdir>"""
import sys, re, os, pikepdf
src, out = sys.argv[1], sys.argv[2]
b = open(src, 'rb').read()
def w(n, d): open(os.path.join(out, n), 'wb').write(d)
w('truncated-tail.pdf', b[:-60])                                   # lost startxref/EOF
w('bad-startxref.pdf', re.sub(rb'startxref\s+\d+', b'startxref\n999999', b))
w('junk-prefix.pdf', b'GARBAGE-BEFORE-HEADER\n' * 5 + b)            # header not at byte 0
w('no-eof.pdf', b.replace(b'%%EOF', b''))
w('xref-offsets-shifted.pdf', b.replace(b'%PDF-1.7', b'%PDF-1.7\n%shift', 1) if b.startswith(b'%PDF-1.7') else b.replace(b'%PDF-1.', b'%PDF-1.\n%shift', 1))
w('missing-endobj.pdf', b.replace(b'endobj', b'', 3))
w('stream-length-wrong.pdf', re.sub(rb'/Length (\d+)', lambda m: b'/Length ' + str(int(m.group(1)) + 7).encode(), b, count=1))
w('two-revisions-trailing-junk.pdf', b + b'\n%trailing garbage after EOF\n' + b'\x00' * 2000)
# object generation numbers > 0 and free-list reuse via qpdf round trip is covered by corpus; hostile: deep nesting / huge array
deep = b'%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /X ' + b'[' * 20000 + b']' * 20000 + b' >>\nendobj\ntrailer\n<< /Root 1 0 R /Size 4 >>\n%%EOF\n'
w('deep-nesting-20000.pdf', deep)
loop = b'%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [2 0 R] /Count 1 >>\nendobj\ntrailer\n<< /Root 1 0 R /Size 3 >>\n%%EOF\n'
w('page-tree-cycle.pdf', loop)
w('empty-file.pdf', b'')
