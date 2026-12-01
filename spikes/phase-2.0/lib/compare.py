#!/usr/bin/env python3
"""Independent preservation comparator. Never uses the writer under test.
Usage: compare.py <original.pdf> <output.pdf> [--pw PASSWORD] [--expect-pages N] [--page-map 0,2,1]
Prints one JSON object with four SEPARATE dimensions plus independent validation:
  byte        - hashes, original bytes kept as exact prefix (incremental), raw stream bytes equal
  structural  - qpdf --check, object-graph facts (Encrypt, StructTreeRoot, AcroForm, Annots counts, xref kind)
  semantic    - text per page, metadata, annotations, form fields, outlines, tagged, page labels
  visual      - poppler render pixel difference per page
  signatures  - openssl check of every /ByteRange signature in the OUTPUT (is the signed revision intact?)
"""
import sys, json, hashlib, subprocess, tempfile, os, re, argparse
import pikepdf
from PIL import Image, ImageChops
import numpy as np

ap = argparse.ArgumentParser()
ap.add_argument('a'); ap.add_argument('b'); ap.add_argument('--pw', default='')
ap.add_argument('--pw-b', default=None); ap.add_argument('--page-map', default=None)
args = ap.parse_args()
pw_b = args.pw if args.pw_b is None else args.pw_b

def sh(cmd, **kw):
    return subprocess.run(cmd, capture_output=True, text=True, **kw)

def open_pdf(path, pw):
    try:
        return pikepdf.open(path, password=pw), None
    except Exception as e:  # noqa
        return None, f'{type(e).__name__}: {e}'

def sha(path):
    return hashlib.sha256(open(path, 'rb').read()).hexdigest()

def qpdf_check(path, pw):
    r = sh(['qpdf', '--check', f'--password={pw}', path])
    return {'exit': r.returncode, 'ok': r.returncode in (0, 3),  # 3 = warnings only
            'warnings': r.returncode == 3, 'tail': (r.stdout + r.stderr).strip().splitlines()[-3:]}

def facts(pdf):
    root = pdf.Root
    f = {'pages': len(pdf.pages), 'encrypted': pdf.is_encrypted,
         'tagged': '/StructTreeRoot' in root, 'markinfo': '/MarkInfo' in root,
         'lang': str(root.get('/Lang', '')), 'acroform': '/AcroForm' in root,
         'outlines': '/Outlines' in root, 'pagelabels': '/PageLabels' in root,
         'names': '/Names' in root, 'metadata_xml': '/Metadata' in root,
         'annots_per_page': [len(p.get('/Annots', [])) for p in pdf.pages],
         'sig_fields': 0, 'sigflags': int(root.AcroForm.get('/SigFlags', 0)) if '/AcroForm' in root else 0}
    if '/AcroForm' in root:
        f['sig_fields'] = sum(1 for x in root.AcroForm.get('/Fields', []) if str(x.get('/FT', '')) == '/Sig')
    f['struct_elems'] = 0
    if f['tagged']:
        seen = set()
        def walk(n):
            if isinstance(n, pikepdf.Dictionary) or isinstance(n, pikepdf.Stream):
                og = n.objgen
                if og != (0, 0):
                    if og in seen: return
                    seen.add(og)
                if '/S' in n: f['struct_elems'] += 1
                if '/K' in n: walk(n.K)
            elif isinstance(n, pikepdf.Array):
                for x in n: walk(x)
        walk(root.StructTreeRoot)
    return f

def semantic(path, pw, pdf):
    n = len(pdf.pages)
    texts = []
    for i in range(1, n + 1):
        r = sh(['pdftotext', '-f', str(i), '-l', str(i), '-layout', '-upw', pw, '-opw', pw, path, '-'])
        texts.append(re.sub(r'\s+', ' ', r.stdout).strip())
    info = {k: str(v) for k, v in (pdf.docinfo or {}).items()}
    annots = []
    for p in pdf.pages:
        annots.append(sorted(f"{a.get('/Subtype')}|{[round(float(x),1) for x in a.get('/Rect',[])]}|{a.get('/Contents','')}" for a in p.get('/Annots', [])))
    fields = {}
    if '/AcroForm' in pdf.Root:
        for fl in pdf.Root.AcroForm.get('/Fields', []):
            fields[str(fl.get('/T'))] = str(fl.get('/V', ''))
    return {'text': texts, 'docinfo': info, 'annots': annots, 'fields': fields,
            'rotations': [int(p.get('/Rotate', 0)) for p in pdf.pages]}

def render(path, pw, tag):
    d = tempfile.mkdtemp()
    sh(['pdftoppm', '-r', '60', '-png', '-upw', pw, path, f'{d}/p'])
    return [os.path.join(d, f) for f in sorted(os.listdir(d))]

def visual(pa, pwa, pb, pwb, pagemap):
    A = render(pa, pwa, 'a'); B = render(pb, pwb, 'b')
    out = {'pages_a': len(A), 'pages_b': len(B), 'per_page_diff_pct': [], 'identical_pages': 0}
    idx = pagemap if pagemap else list(range(min(len(A), len(B))))
    for bi, ai in enumerate(idx):
        if ai >= len(A) or bi >= len(B): out['per_page_diff_pct'].append(None); continue
        x, y = Image.open(A[ai]).convert('RGB'), Image.open(B[bi]).convert('RGB')
        rot = None
        if x.size != y.size:
            # a rotation edit legitimately swaps width/height: compare after rotating back, and say so
            for ang in (90, -90):
                z = y.rotate(ang, expand=True)
                if z.size == x.size:
                    d = np.asarray(ImageChops.difference(x, z)).max(axis=2)
                    p_ = round(float((d > 24).mean() * 100), 4)
                    if rot is None or p_ < rot[0]: rot = (p_, ang)
            if rot is None: out['per_page_diff_pct'].append('size-differs'); continue
            out['per_page_diff_pct'].append(rot[0]); out.setdefault('rotated_back_pages', []).append(bi)
            if rot[0] == 0: out['identical_pages'] += 1
            continue
        diff = np.asarray(ImageChops.difference(x, y)).max(axis=2)
        pct = round(float((diff > 24).mean() * 100), 4)
        out['per_page_diff_pct'].append(pct)
        if pct == 0: out['identical_pages'] += 1
    return out

def signatures(path):
    b = open(path, 'rb').read()
    res = []
    for m in re.finditer(rb'/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]', b):
        o1, l1, o2, l2 = map(int, m.groups())
        if o2 + l2 > len(b):
            res.append({'verified': False, 'reason': 'ByteRange exceeds file (file was truncated or rewritten)'}); continue
        content = b[o1:o1 + l1] + b[o2:o2 + l2]
        gap = b[o1 + l1:o2]
        hx = gap.strip()[1:-1].rstrip(b'0')
        if len(hx) % 2: hx += b'0'
        try:
            der = bytes.fromhex(hx.decode())
        except Exception:
            res.append({'verified': False, 'reason': 'unreadable /Contents gap'}); continue
        d = tempfile.mkdtemp()
        open(f'{d}/c', 'wb').write(content); open(f'{d}/s', 'wb').write(der)
        r = sh(['openssl', 'cms', '-verify', '-inform', 'DER', '-in', f'{d}/s', '-content', f'{d}/c', '-binary', '-noverify', '-out', '/dev/null'])
        res.append({'verified': r.returncode == 0, 'covers_to_byte': o2 + l2, 'file_size': len(b),
                    'covers_whole_file': (o2 + l2) == len(b)})
    return res

A, errA = open_pdf(args.a, args.pw)
B, errB = open_pdf(args.b, pw_b)
out = {'input': os.path.basename(args.a), 'output': os.path.basename(args.b),
       'open_errors': {'a': errA, 'b': errB}}
ba, bb = open(args.a, 'rb').read(), open(args.b, 'rb').read()
byte = {'size_a': len(ba), 'size_b': len(bb), 'identical': ba == bb,
        'original_is_exact_prefix_of_output': bb.startswith(ba) and len(bb) > len(ba)}
if A and B:
    # raw (still-encoded) stream bytes equal for pages' content streams, same index
    eq = 0; tot = 0
    for pa, pb in zip(A.pages, B.pages):
        ca = pa.get('/Contents'); cb = pb.get('/Contents')
        if ca is None or cb is None: continue
        la = list(ca) if isinstance(ca, pikepdf.Array) else [ca]
        lb = list(cb) if isinstance(cb, pikepdf.Array) else [cb]
        tot += 1
        if b''.join(s.read_raw_bytes() for s in la) == b''.join(s.read_raw_bytes() for s in lb): eq += 1
    byte['content_streams_raw_equal'] = f'{eq}/{tot} pages'
out['byte'] = byte
st = {'qpdf_check_output': qpdf_check(args.b, pw_b)}
if A and B:
    fa, fb = facts(A), facts(B)
    st['facts_a'] = fa; st['facts_b'] = fb
    st['facts_changed'] = {k: [fa[k], fb[k]] for k in fa if fa[k] != fb[k]}
st['header_b'] = bb[:8].decode('latin1').strip()
st['xref_stream'] = b'/Type /XRef' in bb or b'/Type/XRef' in bb
out['structural'] = st
if A and B:
    sa, sb = semantic(args.a, args.pw, A), semantic(args.b, pw_b, B)
    out['semantic'] = {'changed': {k: [sa[k], sb[k]] for k in sa if sa[k] != sb[k]}, 'unchanged_keys': [k for k in sa if sa[k] == sb[k]]}
    pm = [int(x) for x in args.page_map.split(',')] if args.page_map else None
    out['visual'] = visual(args.a, args.pw, args.b, pw_b, pm)
out['signatures_a'] = signatures(args.a)
out['signatures_b'] = signatures(args.b)
print(json.dumps(out, indent=1, default=str))
