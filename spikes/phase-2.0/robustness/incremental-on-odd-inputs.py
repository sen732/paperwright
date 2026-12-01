#!/usr/bin/env python3
"""Does an incremental append onto unusual/damaged inputs give output that independent readers accept?
Usage: incremental-on-odd-inputs.py <indir> <outdir>   (appends a /Subject change with pypdf; no repair is attempted)"""
import sys, os, shutil, subprocess, json
from pypdf import PdfWriter
ind, outd = sys.argv[1:3]
rows = []
for f in sorted(os.listdir(ind)):
    src = os.path.join(ind, f); dst = os.path.join(outd, f)
    shutil.copy(src, dst); rec = {'file': f}
    try:
        w = PdfWriter(dst, incremental=True); w.add_metadata({'/Subject': 'appended'}); w.write(dst); rec['write'] = 'wrote'
    except Exception as e:
        rec['write'] = 'REFUSED/ERR: ' + type(e).__name__; rows.append(rec); continue
    a, b = open(src, 'rb').read(), open(dst, 'rb').read()
    rec['prefix_kept'] = b.startswith(a) and len(b) > len(a)
    q = subprocess.run(['qpdf', '--check', dst], capture_output=True, text=True)
    rec['qpdf'] = {0: 'ok', 3: 'ok+warn'}.get(q.returncode, 'REJECT')
    t = subprocess.run(['pdfinfo', dst], capture_output=True, text=True)
    rec['subject_visible_to_poppler'] = 'appended' in t.stdout
    l = subprocess.run(['qpdf', '--check-linearization', src], capture_output=True, text=True)
    rec['input_linearized'] = l.returncode == 0 and 'no linearization' not in (l.stdout + l.stderr).lower()
    rows.append(rec)
print(json.dumps(rows, indent=0))
json.dump(rows, open(os.path.join(os.path.dirname(__file__), '../results/incremental-on-odd-inputs.json'), 'w'), indent=1)
