/**
 * Generates real PDF fixtures at test time with pdf-lib, each with known,
 * checkable content (text strings, solid-colour regions, rotations, boxes).
 * Nothing here is a mock: the bytes are genuine PDF files.
 */

import { deflateSync, crc32 } from 'node:zlib';
import { PDFDocument, StandardFonts, degrees, rgb } from 'pdf-lib';

export const LETTER = { width: 612, height: 792 } as const;
export const A4 = { width: 595.28, height: 841.89 } as const;

// ---------------------------------------------------------------------------
// Minimal PNG encoder (truecolor RGB, no filtering) so fixtures need no image library.
// ---------------------------------------------------------------------------

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body) >>> 0);
  return Buffer.concat([length, body, crc]);
}

export function encodePng(
  width: number,
  height: number,
  pixel: (x: number, y: number) => [number, number, number],
): Uint8Array {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // colour type: truecolor RGB
  const rows: Buffer[] = [];
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + width * 3);
    row[0] = 0; // filter: none
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixel(x, y);
      row[1 + x * 3] = r;
      row[2 + x * 3] = g;
      row[3 + x * 3] = b;
    }
    rows.push(row);
  }
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk('IHDR', header),
      pngChunk('IDAT', deflateSync(Buffer.concat(rows))),
      pngChunk('IEND', Buffer.alloc(0)),
    ]),
  );
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** One Letter page of Helvetica text, one line per entry. */
export async function makeTextPdf(lines: string[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle('Text Fixture');
  doc.setAuthor('Paperwright Tests');
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([LETTER.width, LETTER.height]);
  lines.forEach((line, i) => {
    page.drawText(line, { x: 72, y: 700 - i * 30, size: 24, font, color: rgb(0, 0, 0) });
  });
  return doc.save();
}

/** `count` pages of alternating Letter / A4 / landscape sizes, each labelled "Page N of count". */
export async function makeMultiPagePdf(count: number): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.HelveticaBold);
  for (let i = 1; i <= count; i++) {
    const size: [number, number] =
      i % 3 === 1 ? [LETTER.width, LETTER.height] : i % 3 === 2 ? [A4.width, A4.height] : [792, 612];
    const page = doc.addPage(size);
    page.drawText(`Page ${i} of ${count}`, { x: 72, y: size[1] - 100, size: 36, font });
  }
  return doc.save();
}

/** Left half red, right half blue image drawn at a known place on a Letter page. */
export async function makeImagePdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const png = encodePng(64, 64, (x) => (x < 32 ? [255, 0, 0] : [0, 0, 255]));
  const image = await doc.embedPng(png);
  const page = doc.addPage([LETTER.width, LETTER.height]);
  // Occupies x 100..300, y 400..600 in PDF space => top-origin y 192..392.
  page.drawImage(image, { x: 100, y: 400, width: 200, height: 200 });
  return doc.save();
}

/**
 * A Letter page with its own /Rotate and a green marker square in the
 * unrotated top-left corner, so orientation can be checked from pixels.
 */
export async function makeRotatedPdf(rotate: 0 | 90 | 180 | 270): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([LETTER.width, LETTER.height]);
  page.drawText('Rotation fixture', { x: 120, y: 400, size: 28, font });
  page.drawRectangle({ x: 0, y: LETTER.height - 50, width: 50, height: 50, color: rgb(0, 1, 0) });
  page.setRotation(degrees(rotate));
  return doc.save();
}

/** MediaBox Letter, CropBox [100,100,400,500] (300x400), red marker at the crop's bottom-left. */
export async function makeCropBoxPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([LETTER.width, LETTER.height]);
  page.drawRectangle({ x: 100, y: 100, width: 40, height: 40, color: rgb(1, 0, 0) });
  page.setCropBox(100, 100, 300, 400);
  return doc.save();
}

// ---------------------------------------------------------------------------
// Corrupted inputs
// ---------------------------------------------------------------------------

export function truncate(bytes: Uint8Array, fraction: number): Uint8Array {
  return bytes.slice(0, Math.max(1, Math.floor(bytes.length * fraction)));
}

/** A file that starts like a PDF but contains no usable structure. */
export function headerOnlyPdf(): Uint8Array {
  return new TextEncoder().encode('%PDF-1.7\n%âãÏÓ\n');
}

export function garbageAfterHeader(): Uint8Array {
  const body = new Uint8Array(2048);
  for (let i = 0; i < body.length; i++) body[i] = (i * 31 + 7) & 0xff;
  const head = new TextEncoder().encode('%PDF-1.4\n');
  const out = new Uint8Array(head.length + body.length);
  out.set(head, 0);
  out.set(body, head.length);
  return out;
}

export function plainTextFile(): Uint8Array {
  return new TextEncoder().encode('This is just a text file, not a PDF.\n');
}
