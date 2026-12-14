"""Builds a realistic multi-page agreement in several revisions (reportlab), for the comparison tests.
usage: compare-fixtures.py OUTDIR
Revisions: base.pdf; same.pdf (identical content, re-generated); edited.pdf (text, typeface, size, position, picture and shape changes);
reordered.pdf (one page inserted, one removed, one moved); shifted.pdf (all text moved 6 pt); big.pdf / big2.pdf (large document)."""
import sys, os, random, textwrap
from reportlab.pdfgen import canvas
from reportlab.lib.pagesizes import A4
from reportlab.lib.colors import Color
from PIL import Image

out = sys.argv[1]
W, H = A4
SENT = [
    "The Supplier shall deliver the goods to the Buyer within thirty days of the order date.",
    "Payment is due within fourteen days of receipt of a valid invoice, without set-off.",
    "Either party may terminate this agreement by giving ninety days written notice to the other.",
    "All intellectual property created in the course of the services remains with the Supplier.",
    "The Buyer shall keep confidential all technical and commercial information disclosed by the Supplier.",
    "Liability under this agreement is limited to the fees paid in the twelve months before the claim.",
    "Notices must be in writing and delivered by hand or by registered post to the address stated above.",
    "This agreement is governed by the laws of the Republic of the Philippines and its courts have jurisdiction.",
    "Neither party is liable for delay caused by events beyond its reasonable control, including flood and fire.",
    "Any amendment to this agreement is effective only if it is in writing and signed by both parties.",
]

def pic(path, colour):
    Image.new('RGB', (160, 100), colour).save(path)

def page(c, n, total, title, paras, opts):
    ox, oy = opts.get('shift', (0, 0))
    c.setFont(opts.get('head_font', 'Helvetica-Bold'), opts.get('head_size', 18))
    c.drawString(60 + ox, H - 70 - oy, title)
    y = H - 110 - oy
    c.setFont('Times-Roman', 11)
    for p in paras:
        for line in textwrap.wrap(p, 80):
            c.drawString(60 + ox, y, line)
            y -= 14
        y -= 8
    if opts.get('rect'):
        x, yy, w, h = opts['rect']
        c.setFillColor(Color(0.85, 0.9, 1)); c.rect(x, yy, w, h, fill=1, stroke=1); c.setFillColor(Color(0, 0, 0))
    if opts.get('image'):
        c.drawImage(opts['image'], 380, 120, 160, 100)
    c.setFont('Helvetica', 8)
    c.drawString(60, 40, f"Services Agreement - Page {n} of {total}")
    c.showPage()

def build(name, pages, **kw):
    c = canvas.Canvas(os.path.join(out, name), pagesize=A4, invariant=1)
    c.setTitle(name)
    total = len(pages)
    for i, (title, paras, opts) in enumerate(pages, 1):
        page(c, i, total, title, paras, opts)
    c.save()

pic(os.path.join(out, 'red.png'), (200, 30, 30))
pic(os.path.join(out, 'blue.png'), (30, 30, 200))
red, blue = os.path.join(out, 'red.png'), os.path.join(out, 'blue.png')

def base_pages():
    pages = []
    for i in range(6):
        paras = [" ".join(SENT[(i + k) % 10] for k in range(3)) for _ in range(1)] + [SENT[(i * 3 + 1) % 10] + " " + SENT[(i * 3 + 2) % 10]]
        opts = {}
        if i == 0: opts['image'] = red
        if i == 3: opts['rect'] = (60, 300, 200, 40)
        pages.append((f"{i + 1}. Clause {chr(65 + i)} - {['Delivery', 'Payment', 'Termination', 'Intellectual property', 'Confidentiality', 'Liability'][i]}", paras, opts))
    return pages

base = base_pages()
build('base.pdf', base)
build('same.pdf', base_pages())

# edited: a changed word, a deleted paragraph, an added paragraph, a heading in another typeface, larger heading, shifted page, new picture, moved shape
e = base_pages()
e[1][1][0] = e[1][1][0].replace('fourteen days', 'thirty days')
del e[2][1][1]
e[3][1].append("The parties agree that this clause was added during the second review of the draft.")
e[3][2]['rect'] = (60, 330, 200, 40)
e[4][2].update({'head_font': 'Times-Bold'})
e[5][2].update({'head_size': 24})
e[0][2]['image'] = blue
build('edited.pdf', e)

# reordered: page 6 moved to the front, a new page inserted after page 3, page 5 removed
r = base_pages()
newp = ("Schedule of fees", ["Fees are charged monthly in arrears at the rates in the schedule attached to this agreement.", "Expenses are reimbursed at cost when approved in advance and supported by receipts."], {})
order = [r[5], r[0], r[1], r[2], newp, r[3]]
build('reordered.pdf', order)

s = base_pages()
for p in s: p[2]['shift'] = (6, 4)
build('shifted.pdf', s)

random.seed(7)
def big(n, change):
    pages = []
    for i in range(n):
        paras = [" ".join(random.Random(i * 31 + k).choice(SENT) for k in range(6)) for k in range(2)]
        if change and i % 40 == 7: paras[0] += " Additional wording inserted in this revision."
        pages.append((f"Section {i + 1}", paras, {}))
    return pages
build('big.pdf', big(300, False))
build('big2.pdf', big(300, True))
print('ok')
