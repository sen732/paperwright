/**
 * Shows how Paperwright reads the text of a PDF for Edit text: every text operation (and why it is locked), the lines and
 * paragraphs they form, and whether each paragraph can be re-wrapped. Nothing is changed or written.
 *
 *   npm run diagnose:text -- path\to\file.pdf [page-number] [--json]
 *
 * Send the output (or the --json file) when Edit text does something unexpected on a particular document.
 */

import { readFileSync } from 'node:fs';
import { PDFDocument } from 'pdf-lib';
import { listPageText } from '../src/engine/edit/text-edit';

const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const json = process.argv.includes('--json');
const file = args[0];
if (!file) {
  console.error('Usage: npm run diagnose:text -- <file.pdf> [page-number] [--json]');
  process.exit(2);
}
const doc = await PDFDocument.load(readFileSync(file), { ignoreEncryption: false, updateMetadata: false, throwOnInvalidObject: false });
const only = args[1] ? Number(args[1]) : null;
const pages = doc.getPageCount();
const report: unknown[] = [];
for (let i = 0; i < pages; i++) {
  if (only !== null && i + 1 !== only) continue;
  const rotation = doc.getPages()[i]?.getRotation().angle ?? 0;
  const l = listPageText(doc, i, rotation);
  const entry = {
    page: i + 1,
    size: [Math.round(l.pageWidth), Math.round(l.pageHeight)],
    problem: l.problem,
    hasFormObjects: l.hasFormObjects,
    runs: l.runs.map((r) => ({ id: r.id, text: r.text, editable: r.editable, reason: r.reason, font: r.fontName, size: Number(r.fontSize.toFixed(2)), rect: [r.rect.x, r.rect.y, r.rect.width, r.rect.height].map((n) => Math.round(n * 10) / 10) })),
    paragraphs: l.blocks.map((b) => ({ lines: b.lines.length, runsPerLine: b.lines.map((x) => x.runs.length), reflowable: b.reflowable, why: b.reason, text: b.text, rect: [b.rect.x, b.rect.y, b.rect.width, b.rect.height].map((n) => Math.round(n * 10) / 10), fontSize: Number(b.fontSize.toFixed(2)), leading: Number(b.leading.toFixed(2)), css: `${b.fontFamily}${b.bold ? ' bold' : ''}${b.italic ? ' italic' : ''} ${b.color ?? ''}` })),
  };
  report.push(entry);
}
if (json) console.log(JSON.stringify(report, null, 2));
else {
  for (const e of report as Array<{ page: number; size: number[]; problem: string | null; hasFormObjects: boolean; runs: Array<{ id: string; text: string; editable: boolean; reason: string | null; font: string }>; paragraphs: Array<{ lines: number; runsPerLine: number[]; reflowable: boolean; why: string | null; text: string; rect: number[] }> }>) {
    console.log(`\n=== Page ${e.page} (${e.size[0]} x ${e.size[1]} pt) ===`);
    if (e.problem) console.log(`PROBLEM: ${e.problem}`);
    if (e.hasFormObjects) console.log('Note: this page draws form objects; text inside them is not listed.');
    console.log(`${e.runs.length} text operations, ${e.runs.filter((r) => !r.editable).length} locked, ${e.paragraphs.length} paragraphs`);
    for (const r of e.runs.filter((x) => !x.editable)) console.log(`  LOCKED ${r.id} [${r.font}] “${r.text.slice(0, 40)}”: ${r.reason}`);
    e.paragraphs.forEach((p, i) => console.log(`  P${i + 1}: ${p.lines} line(s), runs per line ${p.runsPerLine.join('/')}, ${p.reflowable ? 're-wrappable' : `one line at a time (${p.why})`}, box ${p.rect.join(',')}\n      “${p.text.slice(0, 90)}${p.text.length > 90 ? '…' : ''}”`));
  }
}
