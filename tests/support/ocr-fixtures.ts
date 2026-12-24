/** Scanned-page fixtures: text pages are drawn, rasterized by poppler, and put back as picture-only pages (optionally turned or tilted). */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import sharp from 'sharp';
import { engineStatus } from '../../src/main/ocr/tesseract';

export const LINES = ['Settlement agreement between Northwind and Wingtip', 'Payment is due on delivery of the goods.', 'Signed in Manila on 14 December 2026.', 'Reference number 48151623 applies to all parties.'];
export const haveTesseract = (async () => (await engineStatus()).available)();
export const have = (cmd: string): boolean => spawnSync(process.platform === 'win32' ? 'where' : 'which', [cmd]).status === 0;

export const scratch = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'pw-ocr-t-'));

export async function textPage(lines: string[] = LINES, size = 16): Promise<Uint8Array> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const page = doc.addPage([612, 792]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  lines.forEach((l, i) => page.drawText(l, { x: 72, y: 700 - i * 30, size, font, color: rgb(0, 0, 0) }));
  return new Uint8Array(await doc.save());
}

export function rasterize(pdf: string, dpi: number, out: string): string {
  const r = spawnSync('pdftoppm', ['-r', String(dpi), '-cropbox', '-png', '-singlefile', pdf, out]);
  if (r.status !== 0) throw new Error('pdftoppm failed');
  return `${out}.png`;
}

/** A picture-only PDF of `png` filling a page of `width` × `height` points (the PDF holds no text). */
export async function scanPdf(png: Uint8Array, width: number, height: number, extra?: (page: import('pdf-lib').PDFPage) => void): Promise<Uint8Array> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const page = doc.addPage([width, height]);
  const img = await doc.embedPng(png);
  page.drawImage(img, { x: 0, y: 0, width, height });
  extra?.(page);
  return new Uint8Array(await doc.save());
}

export async function grayOf(png: string | Uint8Array): Promise<{ width: number; height: number; data: Uint8Array }> {
  const { data, info } = await sharp(png).flatten({ background: '#ffffff' }).greyscale().raw().toBuffer({ resolveWithObject: true });
  return { width: info.width, height: info.height, data: new Uint8Array(data) };
}

export async function pngOfGray(g: { width: number; height: number; data: Uint8Array }): Promise<Uint8Array> {
  return new Uint8Array(await sharp(Buffer.from(g.data), { raw: { width: g.width, height: g.height, channels: 1 } }).png().toBuffer());
}

export function bbox(pdf: string): Array<{ text: string; x0: number; y0: number; x1: number; y1: number }> {
  const r = spawnSync('pdftotext', ['-enc', 'UTF-8', '-cropbox', '-bbox', pdf, '-'], { encoding: 'utf8' });
  return [...r.stdout.matchAll(/<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">([^<]*)<\/word>/g)].map((m) => ({ text: (m[5] as string).replace(/&amp;/g, '&'), x0: Number(m[1]), y0: Number(m[2]), x1: Number(m[3]), y1: Number(m[4]) }));
}

export function text(pdf: string): string {
  // -enc UTF-8: poppler's Windows build writes Latin-1 by default, which turned ü into U+FFFD here
  return (spawnSync('pdftotext', ['-enc', 'UTF-8', pdf, '-'], { encoding: 'utf8' }).stdout ?? '').replace(/\f/g, '').replace(/\s+/g, ' ').trim();
}
