"""Builds a genuinely signed PDF (PKCS#7 detached, self-signed test cert) with openssl. Usage: make-signed.py <outdir>"""
import subprocess, sys, os, re, tempfile
out = sys.argv[1]
d = tempfile.mkdtemp()
subprocess.run(['openssl','req','-x509','-newkey','rsa:2048','-nodes','-keyout',f'{d}/k.pem','-out',f'{d}/c.pem','-days','30','-subj','/CN=Paperwright Spike Test'],check=True,capture_output=True)
PLACE = 8192
def build():
    objs = {}
    objs[1] = b'<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [5 0 R] /SigFlags 3 >> >>'
    objs[2] = b'<< /Type /Pages /Kids [3 0 R] /Count 1 >>'
    objs[3] = b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 7 0 R >> >> /Annots [5 0 R] >>'
    objs[4] = None
    objs[5] = b'<< /Type /Annot /Subtype /Widget /FT /Sig /T (Signature1) /Rect [0 0 0 0] /F 132 /P 3 0 R /V 6 0 R >>'
    objs[6] = 'SIG'
    objs[7] = b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
    content = b'BT /F1 18 Tf 72 700 Td (Signed document: do not alter) Tj ET'
    objs[4] = b'<< /Length %d >>\nstream\n' % len(content) + content + b'\nendstream'
    buf = bytearray(b'%PDF-1.7\n%\xe2\xe3\xcf\xd3\n'); offs = {}
    sigpos = {}
    for n in range(1,8):
        offs[n] = len(buf)
        if objs[n] == 'SIG':
            pre = b'6 0 obj\n<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /adbe.pkcs7.detached /ByteRange [0 0000000000 0000000000 0000000000] /Contents <'
            buf += pre; sigpos['c'] = len(buf); buf += b'0'*(PLACE*2); buf += b'> /M (D:20261130000000Z) /Name (Spike) >>\nendobj\n'
        else:
            buf += b'%d 0 obj\n' % n + objs[n] + b'\nendobj\n'
    xref = len(buf)
    buf += b'xref\n0 8\n0000000000 65535 f \n' + b''.join(b'%010d 00000 n \n' % offs[n] for n in range(1,8))
    buf += b'trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n' % xref
    c0 = sigpos['c']; c1 = c0 + PLACE*2
    br = b'[0 %010d %010d %010d]' % (c0-1, c1+1, len(buf)-(c1+1))
    i = buf.index(b'/ByteRange [') + len(b'/ByteRange ')
    buf[i:i+len(br)] = br
    signed = bytes(buf[:c0-1]) + bytes(buf[c1+1:])
    open(f'{d}/data','wb').write(signed)
    subprocess.run(['openssl','cms','-sign','-binary','-in',f'{d}/data','-signer',f'{d}/c.pem','-inkey',f'{d}/k.pem','-outform','DER','-out',f'{d}/sig.der','-md','sha256','-keyid'],check=True)
    sig = open(f'{d}/sig.der','rb').read().hex().encode()
    assert len(sig) <= PLACE*2
    buf[c0:c0+len(sig)] = sig
    return bytes(buf)
open(os.path.join(out,'signed.pdf'),'wb').write(build())
