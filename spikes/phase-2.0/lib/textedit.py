#!/usr/bin/env python3
"""S2 spike: how far can existing-text editing go by rewriting content streams?
Classifies every text-showing run and, where safe, replaces text IN PLACE.
Usage: textedit.py scan <pdf>                      -> per-run classification
       textedit.py replace <in> <out> <old> <new>  -> replace when classified editable, else REPORT why not
Nothing here is production code; it exists to measure feasibility and to draft the supported matrix."""
import sys, json, pikepdf
from pikepdf import Name, Operator, PdfError

def font_info(page, fname):
    fonts = page.Resources.get('/Font', {})
    f = fonts.get(fname)
    if f is None: return {'kind': 'missing'}
    sub = str(f.get('/Subtype'))
    base = str(f.get('/BaseFont', '')).lstrip('/')
    d = {'subtype': sub, 'base': base, 'subset': len(base) > 7 and base[6] == '+' and base[:6].isupper(),
         'embedded': False, 'encoding': str(f.get('/Encoding', '')) if not isinstance(f.get('/Encoding'), pikepdf.Dictionary) else 'custom-dict',
         'has_tounicode': '/ToUnicode' in f}
    desc = f.get('/FontDescriptor')
    if sub == '/Type0':
        df = f.DescendantFonts[0]; desc = df.get('/FontDescriptor'); d['cid'] = str(df.get('/Subtype'))
    if desc is not None:
        d['embedded'] = any(k in desc for k in ('/FontFile', '/FontFile2', '/FontFile3'))
    return d

def classify(fi):
    """Return (class, reason). Classes: IN_PLACE (new text may use any glyph the font program has),
    LIMITED (only glyphs already in the subset / WinAnsi range), UNSUPPORTED."""
    if fi.get('kind') == 'missing': return 'UNSUPPORTED', 'font resource not found'
    st = fi['subtype']
    if st == '/Type3': return 'UNSUPPORTED', 'Type3 font: glyphs are drawing procedures, no text model'
    if st == '/Type0':
        if fi.get('embedded') and fi.get('subset'):
            return 'LIMITED', 'Identity-H subset CID font: only glyphs already present can be typed; others need font substitution of the whole run'
        return 'LIMITED', 'CID font: needs code<->unicode map (ToUnicode=%s)' % fi.get('has_tounicode')
    if st in ('/Type1', '/TrueType', '/MMType1'):
        if not fi['embedded'] and fi['base'] in ('Helvetica','Times-Roman','Courier','Helvetica-Bold','Times-Bold','Courier-Bold','Helvetica-Oblique','Times-Italic','Symbol','ZapfDingbats'):
            return 'IN_PLACE', 'standard-14 font, non-embedded: any WinAnsi/Standard glyph is available'
        if fi['subset']: return 'LIMITED', 'embedded subset simple font: only existing glyphs'
        return 'IN_PLACE', 'embedded full simple font (verify glyph coverage)'
    return 'UNSUPPORTED', f'unknown font subtype {st}'

import re
def tounicode(page, fname):
    """code(int) -> unicode str from the font's /ToUnicode CMap (bfchar + bfrange). None when absent."""
    f = page.Resources.get('/Font', {}).get(fname)
    if f is None or '/ToUnicode' not in f: return None, 1
    data = f.ToUnicode.read_bytes().decode('latin1')
    m = {}
    nbytes = 2 if str(f.get('/Subtype')) == '/Type0' else 1
    def u(h): return bytes.fromhex(h).decode('utf-16-be', 'replace')
    for blk in re.findall(r'beginbfchar(.*?)endbfchar', data, re.S):
        for a, b in re.findall(r'<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>', blk): m[int(a, 16)] = u(b)
    for blk in re.findall(r'beginbfrange(.*?)endbfrange', data, re.S):
        for a, b, c in re.findall(r'<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>', blk):
            base = u(c)
            for i in range(int(a, 16), int(b, 16) + 1): m[i] = base[:-1] + chr(ord(base[-1]) + i - int(a, 16))
    return m, nbytes

def decode(bs, m, nbytes):
    return ''.join(m.get(int.from_bytes(bs[i:i+nbytes], 'big'), '\ufffd') for i in range(0, len(bs), nbytes))

def encode(text, m, nbytes):
    inv = {v: k for k, v in m.items()}
    missing = sorted({c for c in text if c not in inv})
    if missing: return None, missing
    return b''.join(inv[c].to_bytes(nbytes, 'big') for c in text), []

def runs(pdf):
    out = []
    for pno, page in enumerate(pdf.pages):
        font = None; size = None
        try: ops = list(pikepdf.parse_content_stream(page))
        except PdfError as e:
            out.append({'page': pno, 'class': 'UNSUPPORTED', 'reason': f'content stream unparsable: {e}'}); continue
        for idx, (operands, op) in enumerate(ops):
            o = str(op)
            if o == 'Tf': font, size = str(operands[0]), float(operands[1])
            elif o in ('Tj', 'TJ', "'", '"'):
                fi = font_info(page, font) if font else {'kind': 'missing'}
                c, why = classify(fi)
                if o == 'TJ': text_bytes = b''.join(bytes(x) for x in operands[0] if isinstance(x, pikepdf.String))
                else: text_bytes = bytes(operands[-1])
                out.append({'page': pno, 'op': o, 'index': idx, 'font': font, 'font_info': fi, 'class': c, 'reason': why, 'raw_len': len(text_bytes),
                            'text_latin1': text_bytes.decode('latin1') if fi.get('subtype') != '/Type0' else None})
    return out

def replace(src, dst, old, new):
    pdf = pikepdf.open(src); done = 0; report = []
    for pno, page in enumerate(pdf.pages):
        ops = list(pikepdf.parse_content_stream(page)); font = None; changed = False; newops = []
        for operands, op in ops:
            o = str(op)
            if o == 'Tf': font = str(operands[0])
            if o in ('Tj', 'TJ'):
                fi = font_info(page, font) if font else {'kind': 'missing'}
                c, why = classify(fi)
                strs = [x for x in operands[0] if isinstance(x, pikepdf.String)] if o == 'TJ' else [operands[0]]
                joined = b''.join(bytes(s) for s in strs)
                tu, nb = tounicode(page, font) if font else (None, 1)
                if tu and (fi.get('subtype') == '/Type0' or fi.get('subset')):
                    text = decode(joined, tu, nb)
                    if old in text:
                        newtext = text.replace(old, new, 1)
                        enc, missing = encode(newtext, tu, nb)
                        if enc is None: report.append(f'p{pno+1}: REFUSED glyphs not in the embedded subset: {missing!r}'); newops.append((operands, op)); continue
                        if o == 'TJ' and len(operands[0]) > 1: report.append(f'p{pno+1}: NOTE TJ kerning dropped for this run')
                        newops.append(([pikepdf.String(enc)], Operator('Tj'))); done += 1; changed = True; continue
                    newops.append((operands, op)); continue
                if fi.get('subtype') != '/Type0' and old.encode('latin1') in joined:
                    if c == 'UNSUPPORTED': report.append(f'p{pno+1}: REFUSED {why}'); newops.append((operands, op)); continue
                    # glyph availability for LIMITED simple subset fonts: require every new char already present in this run
                    if c == 'LIMITED' and not set(new.encode('latin1')) <= set(joined): report.append(f'p{pno+1}: REFUSED new glyphs not in subset ({why})'); newops.append((operands, op)); continue
                    # TJ: collapse kerning pieces into one string (kerning of the edited run is lost: reported)
                    repl = joined.replace(old.encode('latin1'), new.encode('latin1'), 1)
                    if o == 'TJ' and len(operands[0]) > 1: report.append(f'p{pno+1}: NOTE TJ kerning adjustments dropped for this run')
                    newops.append(([pikepdf.String(repl)], Operator('Tj'))); done += 1; changed = True; continue
                if fi.get('subtype') == '/Type0': report.append(f'p{pno+1}: SKIPPED CID run (needs ToUnicode/glyph mapping): {why}')
            newops.append((operands, op))
        if changed: page.Contents = pdf.make_stream(pikepdf.unparse_content_stream(newops))
    if done == 0 and not report: report.append('NOT FOUND: no decodable run contains the text (may be split across runs, or fonts lack a usable ToUnicode map)')
    pdf.save(dst)
    return {'replaced': done, 'report': sorted(set(report))}

if __name__ == '__main__':
    cmd = sys.argv[1]
    if cmd == 'scan':
        pdf = pikepdf.open(sys.argv[2]); r = runs(pdf)
        from collections import Counter
        print(json.dumps({'runs': len(r), 'by_class': Counter(x['class'] for x in r), 'by_reason': Counter(x['reason'] for x in r)}, indent=1))
    elif cmd == 'replace':
        print(json.dumps(replace(*sys.argv[2:6]), indent=1))
