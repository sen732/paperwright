/**
 * A tagged PDF made by LibreOffice from a Markdown file (through pandoc and a Word file): a real producer's tag tree, with its
 * own role map, captions, a table with header cells, a list and two pictures (one with alternative text, one without).
 * Needs pandoc and soffice; null when either is missing.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const have = (cmd: string): boolean => spawnSync(process.platform === 'win32' ? 'where' : 'which', [cmd], { encoding: 'utf8' }).status === 0;
export const officeToolsAvailable = (): boolean => have('pandoc') && have('soffice');

let cached: Uint8Array | null | undefined;

export function officeTaggedPdf(): Uint8Array | null {
  if (cached !== undefined) return cached;
  if (!officeToolsAvailable()) return (cached = null);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-office-'));
  // a 120x80 red PNG written by hand (no image library needed)
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAGCAIAAABxZ0isAAAAEklEQVR4nGP8z8Dwn4EIwDjyFQMAvXkH+bBrSDcAAAAASUVORK5CYII=', 'base64');
  fs.writeFileSync(path.join(dir, 'pic.png'), png);
  fs.writeFileSync(
    path.join(dir, 't.md'),
    `---\ntitle: Quarterly Review\nlang: en-GB\n---\n\n# Overview\n\nFirst paragraph of the review.\n\n![Red rectangle showing the target area](pic.png)\n\n![](pic.png)\n\n## Results\n\n| Quarter | Sales |\n|---------|-------|\n| Q1      | 100   |\n| Q2      | 120   |\n\n- first item\n- second item\n\n#### Deep heading\n`,
  );
  const a = spawnSync('pandoc', ['t.md', '-o', 't.docx'], { cwd: dir, encoding: 'utf8' });
  const b = spawnSync('soffice', [`-env:UserInstallation=${pathToFileURL(path.join(dir, 'profile')).href}`, '--headless', '--convert-to', 'pdf:writer_pdf_Export:{"UseTaggedPDF":{"type":"boolean","value":"true"}}', 't.docx'], { cwd: dir, encoding: 'utf8', timeout: 120000 });
  const out = path.join(dir, 't.pdf');
  cached = a.status === 0 && b.status === 0 && fs.existsSync(out) ? new Uint8Array(fs.readFileSync(out)) : null;
  fs.rmSync(dir, { recursive: true, force: true });
  return cached;
}

const multi = new Map<boolean, Uint8Array | null>();

/** A LibreOffice export (tagged or not) whose document language is English and which holds Russian and Greek paragraphs. */
export function officeMultilingualPdf(tagged: boolean): Uint8Array | null {
  if (multi.has(tagged)) return multi.get(tagged) ?? null;
  if (!officeToolsAvailable()) return null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-office-ml-'));
  fs.writeFileSync(
    path.join(dir, 't.md'),
    `---\ntitle: Multilingual\nlang: en-GB\n---\n\n# Overview\n\nThis paragraph is written in English and says nothing special.\n\nЭто абзац на русском языке, и он не должен читаться по-английски.\n\nΑυτή η παράγραφος είναι γραμμένη στα ελληνικά.\n`,
  );
  const a = spawnSync('pandoc', ['t.md', '-o', 't.docx'], { cwd: dir, encoding: 'utf8' });
  const b = spawnSync('soffice', [`-env:UserInstallation=${pathToFileURL(path.join(dir, 'profile')).href}`, '--headless', '--convert-to', `pdf:writer_pdf_Export:{"UseTaggedPDF":{"type":"boolean","value":"${tagged}"}}`, 't.docx'], { cwd: dir, encoding: 'utf8', timeout: 120000 });
  const out = path.join(dir, 't.pdf');
  const bytes = a.status === 0 && b.status === 0 && fs.existsSync(out) ? new Uint8Array(fs.readFileSync(out)) : null;
  fs.rmSync(dir, { recursive: true, force: true });
  multi.set(tagged, bytes);
  return bytes;
}
