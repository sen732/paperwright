/**
 * Real-world test documents made by other PDF producers (wkhtmltopdf/Qt, LibreOffice, XeLaTeX, pdfLaTeX, cairo, ReportLab), each
 * with embedded subset fonts and their own text encodings. The words in SECRET sit on the first page of every document; the
 * independent tool `pdftotext -bbox` locates them, so the tests never rely on Paperwright to find what to redact.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const CORPUS_SECRET = 'QUOKKAHAT73';
export const FIRST = 'Alpha beta gamma delta. The account holder is';
export const SECOND = 'Second page words and numbers 12345.';

export interface CorpusDoc {
  name: string;
  producer: string;
  bytes: Uint8Array;
}

function run(cmd: string, args: string[], cwd: string, env: Record<string, string> = {}): void {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', timeout: 120_000, env: { ...process.env, XDG_RUNTIME_DIR: cwd, HOME: cwd, ...env } });
  assert.equal(r.status, 0, `${cmd} ${args.join(' ')} failed: ${r.stdout}${r.stderr}`);
}
const have = (cmd: string): boolean => spawnSync(process.platform === 'win32' ? 'where' : 'which', [cmd], { encoding: 'utf8' }).status === 0;

export function buildCorpus(): CorpusDoc[] {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-corpus-'));
  const docs: CorpusDoc[] = [];
  const take = (name: string, producer: string, file: string): void => {
    docs.push({ name, producer, bytes: new Uint8Array(fs.readFileSync(path.join(dir, file))) });
  };
  const body = `${FIRST} ${CORPUS_SECRET} and the balance is high.`;
  if (have('wkhtmltopdf')) {
    fs.writeFileSync(path.join(dir, 'a.html'), `<html><body style="font-family: serif"><h1>Quarterly report</h1><p>${body}</p><p style="page-break-before: always">${SECOND} Another paragraph about nothing important.</p></body></html>`);
    run('wkhtmltopdf', ['-q', 'a.html', 'wk.pdf'], dir);
    take('wkhtmltopdf', 'Qt / CID TrueType, Identity-H', 'wk.pdf');
    if (have('pdftocairo')) {
      run('pdftocairo', ['-pdf', 'wk.pdf', 'cairo.pdf'], dir);
      take('cairo', 'cairo / TrueType + CID subsets', 'cairo.pdf');
    }
  }
  if (have('soffice') && have('pandoc')) {
    fs.writeFileSync(path.join(dir, 'b.md'), `# Quarterly report\n\n${body}\n\n${SECOND} Another paragraph about nothing important.\n`);
    run('pandoc', ['b.md', '-o', 'b.docx'], dir);
    run('soffice', ['--headless', '--convert-to', 'pdf', 'b.docx'], dir);
    take('libreoffice', 'LibreOffice / TrueType subsets, WinAnsi', 'b.pdf');
  }
  if (have('xelatex')) {
    fs.writeFileSync(path.join(dir, 'c.tex'), `\\documentclass{article}\\usepackage{fontspec}\\begin{document}\nQuarterly report. ${FIRST} \\mbox{${CORPUS_SECRET}} and the balance is high.\n\\newpage ${SECOND} Another paragraph about nothing important.\n\\end{document}\n`);
    run('xelatex', ['-interaction=nonstopmode', 'c.tex'], dir);
    take('xelatex', 'XeTeX / CID Type 0C (CFF), Identity-H', 'c.pdf');
  }
  if (have('pdflatex')) {
    fs.writeFileSync(path.join(dir, 'd.tex'), `\\documentclass{article}\\usepackage[T1]{fontenc}\\usepackage{lmodern}\\begin{document}\nQuarterly report. ${FIRST} \\mbox{${CORPUS_SECRET}} and the balance is high.\n\\newpage ${SECOND} Another paragraph about nothing important.\n\\end{document}\n`);
    run('pdflatex', ['-interaction=nonstopmode', 'd.tex'], dir);
    take('pdflatex', 'pdfTeX / Type 1 subsets, custom encoding', 'd.pdf');
  }
  const py = spawnSync('python3', ['-c', 'import reportlab'], { encoding: 'utf8' });
  if (py.status === 0) {
    const script = `
from reportlab.pdfgen import canvas
from reportlab.lib.pagesizes import letter
c = canvas.Canvas("e.pdf", pagesize=letter)
c.setFont("Helvetica", 12)
c.drawString(72, 700, "Quarterly report")
c.drawString(72, 680, "${body}")
c.showPage()
c.setFont("Times-Roman", 12)
c.drawString(72, 700, "${SECOND}")
c.save()
`;
    fs.writeFileSync(path.join(dir, 'e.py'), script);
    run('python3', ['e.py'], dir);
    take('reportlab', 'ReportLab / standard fonts, not embedded', 'e.pdf');
  }
  fs.rmSync(dir, { recursive: true, force: true });
  assert.ok(docs.length >= 4, `only ${docs.length} corpus documents could be made on this machine`);
  return docs;
}

/** Where `pdftotext -bbox` sees the word on page 1: displayed points from the top-left, plus the page size. */
export function locateWord(bytes: Uint8Array, word: string): { x: number; y: number; width: number; height: number; pageWidth: number; pageHeight: number } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-bbox-'));
  try {
    const file = path.join(dir, 'in.pdf');
    fs.writeFileSync(file, bytes);
    const r = spawnSync('pdftotext', ['-enc', 'UTF-8', '-bbox', '-f', '1', '-l', '1', file, '-'], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const page = /<page width="([\d.]+)" height="([\d.]+)"/.exec(r.stdout);
    assert.ok(page, 'page size from pdftotext');
    const m = new RegExp(`<word xMin="([\\d.]+)" yMin="([\\d.]+)" xMax="([\\d.]+)" yMax="([\\d.]+)">${word}</word>`).exec(r.stdout);
    assert.ok(m, `${word} found on page 1 by pdftotext`);
    const [x0, y0, x1, y1] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
    return { x: x0, y: y0, width: x1 - x0, height: y1 - y0, pageWidth: Number(page[1]), pageHeight: Number(page[2]) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
