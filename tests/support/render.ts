/** Page rendering by poppler (independent of the application's own renderer) and pixel counting. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface Rendered {
  width: number;
  height: number;
  px: Uint8Array;
}

export function renderPage(bytes: Uint8Array, page = 1, dpi = 72): Rendered {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-render-'));
  try {
    const pdf = path.join(dir, 'in.pdf');
    fs.writeFileSync(pdf, bytes);
    const r = spawnSync('pdftoppm', ['-r', String(dpi), '-f', String(page), '-l', String(page), pdf, path.join(dir, 'out')], { encoding: 'utf8' });
    assert.equal(r.status, 0, `pdftoppm failed: ${r.stderr}`);
    const file = fs.readdirSync(dir).find((f) => f.startsWith('out') && f.endsWith('.ppm'));
    assert.ok(file, 'pdftoppm wrote a PPM file');
    const raw = fs.readFileSync(path.join(dir, file));
    const m = /^P6\s+(\d+)\s+(\d+)\s+255\s/.exec(raw.subarray(0, 40).toString('latin1'));
    assert.ok(m, 'a binary PPM');
    return { width: Number(m[1]), height: Number(m[2]), px: new Uint8Array(raw.subarray(m[0].length)) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Pixels in the box (pixels from the top-left) for which `test(r, g, b)` holds. */
export function countPixels(img: Rendered, box: { x0: number; y0: number; x1: number; y1: number }, test: (r: number, g: number, b: number) => boolean): number {
  let n = 0;
  for (let y = Math.max(0, Math.floor(box.y0)); y < Math.min(img.height, Math.ceil(box.y1)); y++)
    for (let x = Math.max(0, Math.floor(box.x0)); x < Math.min(img.width, Math.ceil(box.x1)); x++) {
      const i = (y * img.width + x) * 3;
      if (test(img.px[i] as number, img.px[i + 1] as number, img.px[i + 2] as number)) n++;
    }
  return n;
}
export const isRed = (r: number, g: number, b: number): boolean => r > 180 && g < 90 && b < 90;
export const isBlue = (r: number, g: number, b: number): boolean => b > 150 && r < 90 && g < 120;
export const isWhite = (r: number, g: number, b: number): boolean => r > 245 && g > 245 && b > 245;
export const isInk = (r: number, g: number, b: number): boolean => !isWhite(r, g, b);
