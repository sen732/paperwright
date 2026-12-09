/** Independent ways of looking for text in an output PDF: poppler, qpdf's uncompressed form, and a reopen/save round trip. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inflateSync } from 'node:zlib';
import { PDFDocument } from 'pdf-lib';

function inTemp<T>(bytes: Uint8Array, work: (file: string, dir: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-rec-'));
  try {
    const file = path.join(dir, 'in.pdf');
    fs.writeFileSync(file, bytes);
    return work(file, dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
export const extractedText = (bytes: Uint8Array, page?: number): string =>
  inTemp(bytes, (file) => {
    const args = page ? ['-raw', '-f', String(page), '-l', String(page), file, '-'] : ['-raw', file, '-'];
    const r = spawnSync('pdftotext', args, { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  });
/** The whole file with every stream decompressed and object streams opened, as latin1 text, plus the raw bytes. */
export const fileText = (bytes: Uint8Array): string =>
  inTemp(bytes, (file, dir) => {
    const out = path.join(dir, 'q.pdf');
    const r = spawnSync('qpdf', ['--qdf', '--object-streams=disable', '--stream-data=uncompress', file, out], { encoding: 'utf8' });
    assert.ok(r.status === 0 || r.status === 3, r.stderr);
    return `${fs.readFileSync(out).toString('latin1')}\n${Buffer.from(bytes).toString('latin1')}`;
  });
/**
 * File carving: every stream-looking span in the raw bytes, whether or not any live object points at it, is inflated when it
 * is zlib data. This is what an attacker does with a file that still holds earlier revisions or orphaned objects, which a
 * PDF reader (and qpdf's normalised output) does not show. Returns the raw bytes and all inflated spans as latin1 text.
 */
export function carvedText(bytes: Uint8Array): string {
  const raw = Buffer.from(bytes);
  const text = raw.toString('latin1');
  const out: string[] = [text];
  const re = /stream\r?\n/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const start = m.index + m[0].length;
    const end = text.indexOf('endstream', start);
    if (end < 0) break;
    const span = raw.subarray(start, end);
    for (const trim of [0, 1, 2]) {
      try {
        out.push(inflateSync(span.subarray(0, span.length - trim)).toString('latin1'));
        break;
      } catch {
        // not zlib data (or trailing newline); try a shorter span, then give up on this one
      }
    }
  }
  return out.join('\n');
}
/** The ways a string can sit in a PDF file: plain, hex, UTF-16 (either byte order, with or without a byte order mark, raw or as hex). */
const encodings = (s: string): string[] => {
  const be = Buffer.from(s, 'utf16le').swap16();
  const bom = Buffer.from([0xfe, 0xff]);
  return [
    s,
    Buffer.from(s, 'latin1').toString('hex'),
    Buffer.from(s, 'utf16le').toString('latin1'),
    be.toString('latin1'),
    be.toString('hex'),
    Buffer.concat([bom, be]).toString('latin1'),
    Buffer.concat([bom, be]).toString('hex'),
  ];
};

/** Fails when `secret` can be found anywhere in the file in any plain, hex or UTF-16 form, in extracted text, or after a reopen and save. */
export async function assertUnrecoverable(bytes: Uint8Array, secret: string, where: string): Promise<void> {
  const check = (b: Uint8Array, stage: string): void => {
    const all = `${fileText(b)}\n${carvedText(b)}`.toLowerCase();
    for (const form of encodings(secret)) assert.ok(!all.includes(form.toLowerCase()), `${where} (${stage}): "${secret}" found in the file (as ${JSON.stringify(form.slice(0, 40))})`);
    assert.ok(!extractedText(b).replace(/\s+/g, '').toLowerCase().includes(secret.replace(/\s+/g, '').toLowerCase()), `${where} (${stage}): "${secret}" found by text extraction`);
  };
  check(bytes, 'output');
  const reopened = await (await PDFDocument.load(bytes)).save({ useObjectStreams: false });
  check(reopened, 'reopened and saved');
  const q = inTemp(bytes, (file) => spawnSync('qpdf', ['--check', file], { encoding: 'utf8' }));
  assert.ok(q.status === 0 || q.status === 3, `${where}: qpdf --check: ${q.stdout}${q.stderr}`);
}
