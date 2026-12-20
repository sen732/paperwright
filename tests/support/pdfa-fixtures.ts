/** Files for the PDF/A tests: pdfTeX output made with the pdfx package (controls) and hand-built files with chosen defects. */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PDFDict, PDFDocument, PDFHexString, PDFName, PDFString, StandardFonts, rgb } from 'pdf-lib';

const cache = new Map<string, Uint8Array | null>();

/** A PDF/A-labelled file written by pdfTeX's pdfx package; null when pdflatex or its profiles are missing. */
export function pdfaLatex(kind: 'a-1b' | 'a-2b' | 'a-2u' | 'a-3b'): Uint8Array | null {
  if (cache.has(kind)) return cache.get(kind) ?? null;
  if (spawnSync(process.platform === 'win32' ? 'where' : 'which', ['pdflatex'], { encoding: 'utf8' }).status !== 0) return null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-pdfa-'));
  fs.writeFileSync(path.join(dir, 't.xmpdata'), '\\Title{PDFA test}\n\\Author{Test Author}\n\\Subject{Subject line}\n\\Keywords{one\\sep two}\n');
  fs.writeFileSync(path.join(dir, 't.tex'), `\\documentclass{article}\n\\usepackage[${kind}]{pdfx}\n\\begin{document}\nHello PDF/A.\n\\end{document}\n`);
  spawnSync('pdflatex', ['-interaction=nonstopmode', 't.tex'], { cwd: dir, encoding: 'utf8', timeout: 120000 });
  const out = path.join(dir, 't.pdf');
  const bytes = fs.existsSync(out) ? new Uint8Array(fs.readFileSync(out)) : null;
  fs.rmSync(dir, { recursive: true, force: true });
  cache.set(kind, bytes);
  return bytes;
}

export interface DefectOptions {
  /** Embedded file attached. */
  attachment?: boolean;
  javascript?: boolean;
  launch?: boolean;
  transparency?: boolean;
  field?: boolean;
  needAppearances?: boolean;
  noInfo?: boolean;
}

/** An office-like file with standard (unembedded) fonts, RGB colour, document information and no XMP. */
export async function pdfaDefective(o: DefectOptions = {}): Promise<Uint8Array> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const ctx = doc.context;
  if (!o.noInfo) {
    doc.setTitle('Quarterly report');
    doc.setAuthor('A. Writer');
    doc.setSubject('Numbers');
    doc.setKeywords(['alpha', 'beta']);
    doc.setProducer('Test producer');
    doc.setCreator('Test creator');
    doc.setCreationDate(new Date('2024-03-04T10:20:30Z'));
    doc.setModificationDate(new Date('2024-03-05T11:21:31Z'));
  }
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([612, 792]);
  page.drawText('Quarterly report', { x: 72, y: 720, size: 20, font, color: rgb(0.1, 0.2, 0.6) });
  page.drawRectangle({ x: 72, y: 600, width: 200, height: 60, color: rgb(0.9, 0.3, 0.2) });
  if (o.transparency) page.drawRectangle({ x: 150, y: 580, width: 200, height: 60, color: rgb(0.2, 0.6, 0.3), opacity: 0.5 });
  const annots: unknown[] = [];
  if (o.launch) {
    annots.push(ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [72, 500, 200, 520], A: { S: 'Launch', F: PDFString.of('calc.exe') } })));
  }
  if (annots.length > 0) page.node.set(PDFName.of('Annots'), ctx.obj(annots as never));
  if (o.javascript) {
    doc.catalog.set(PDFName.of('OpenAction'), ctx.obj({ S: 'JavaScript', JS: PDFString.of('app.alert("hi")') }));
    const names = ctx.obj({}) as PDFDict;
    names.set(PDFName.of('JavaScript'), ctx.obj({ Names: [PDFString.of('x'), ctx.obj({ S: 'JavaScript', JS: PDFString.of('1+1') })] }));
    doc.catalog.set(PDFName.of('Names'), names);
  }
  if (o.field) {
    const form = doc.getForm();
    const f = form.createTextField('name');
    f.setText('Kelvin');
    f.addToPage(page, { x: 72, y: 440, width: 200, height: 20 });
  }
  if (o.needAppearances) {
    const acro = doc.catalog.lookup(PDFName.of('AcroForm'), PDFDict);
    acro?.set(PDFName.of('NeedAppearances'), ctx.obj(true));
  }
  if (o.attachment) await doc.attach(new TextEncoder().encode('hello'), 'notes.txt', { mimeType: 'text/plain', description: 'Notes' });
  void PDFHexString;
  return doc.save({ useObjectStreams: false });
}
