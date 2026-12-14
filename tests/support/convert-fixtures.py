import sys
from reportlab.lib.pagesizes import letter
from reportlab.lib.styles import getSampleStyleSheet, ParagraphStyle
from reportlab.lib import colors
from reportlab.platypus import SimpleDocTemplate, Paragraph, Spacer, Table, TableStyle, PageBreak, Image
from reportlab.lib.enums import TA_CENTER
from PIL import Image as PI
out, img = sys.argv[1], sys.argv[2]
PI.new('RGB', (120, 60), (200, 30, 30)).save(img)
ss = getSampleStyleSheet()
doc = SimpleDocTemplate(out, pagesize=letter, leftMargin=72, rightMargin=72, topMargin=72, bottomMargin=72, title='Quarterly review')
body = ss['BodyText']
center = ParagraphStyle('c', parent=body, alignment=TA_CENTER, fontName='Helvetica-Oblique')
st = [
  Paragraph('Quarterly review', ParagraphStyle('t', parent=ss['Title'], fontSize=26, leading=30)),
  Paragraph('The northern region exceeded its plan while the southern region lagged. ' * 4, body),
  Spacer(1, 12),
  Paragraph('<b>Key figures</b> are listed below.', body),
  Spacer(1, 6),
  Table([['Region', 'Units', 'Revenue'], ['North', '1,250', '48000.50'], ['South', '980', '31250.00'], ['East', '1,100', '40100.25']], colWidths=[120, 100, 100], style=TableStyle([('ALIGN', (1, 0), (-1, -1), 'RIGHT'), ('FONTNAME', (0, 0), (-1, 0), 'Helvetica-Bold')])),
  Spacer(1, 12),
  Image(img, width=120, height=60),
  PageBreak(),
  Paragraph('Appendix', ParagraphStyle('h', parent=ss['Heading1'], fontSize=20)),
  Paragraph('Centered closing remarks in italics.', center),
  Paragraph('Final paragraph with accents: café, naïve, Zürich.', body),
]
doc.build(st)
