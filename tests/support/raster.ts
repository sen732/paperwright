/** Renders a page with poppler (independent of the engine) to raw RGB pixels, one pixel per point at 72 dpi unless asked otherwise. */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface Raster {
  width: number;
  height: number;
  /** RGB bytes, rows from the top. */
  data: Uint8Array;
  at(x: number, y: number): [number, number, number];
}

export function render(bytes: Uint8Array, page = 1, dpi = 72): Raster {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-render-'));
  try {
    fs.writeFileSync(path.join(dir, 'in.pdf'), bytes);
    const r = spawnSync('pdftoppm', ['-r', String(dpi), '-f', String(page), '-l', String(page), '-singlefile', path.join(dir, 'in.pdf'), path.join(dir, 'out')], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`pdftoppm: ${r.stderr}`);
    const ppm = fs.readFileSync(path.join(dir, 'out.ppm'));
    const header = /^P6\s+(\d+)\s+(\d+)\s+255\s/.exec(ppm.subarray(0, 40).toString('latin1'));
    if (!header) throw new Error('unreadable raster');
    const width = Number(header[1]);
    const height = Number(header[2]);
    const data = new Uint8Array(ppm.subarray(ppm.length - width * height * 3));
    const scale = dpi / 72;
    return { width, height, data, at: (x, y) => { const i = (Math.floor(y * scale) * width + Math.floor(x * scale)) * 3; return [data[i] as number, data[i + 1] as number, data[i + 2] as number]; } };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** The bounding box (in points) of the pixels that are not white, or null when the page is blank. */
export function inkBounds(r: Raster, within?: { x: number; y: number; width: number; height: number }, dpi = 72): { x: number; y: number; width: number; height: number } | null {
  const s = dpi / 72;
  const x0 = Math.max(0, Math.floor((within?.x ?? 0) * s));
  const y0 = Math.max(0, Math.floor((within?.y ?? 0) * s));
  const x1 = Math.min(r.width, Math.ceil(((within?.x ?? 0) + (within?.width ?? r.width / s)) * s));
  const y1 = Math.min(r.height, Math.ceil(((within?.y ?? 0) + (within?.height ?? r.height / s)) * s));
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -1;
  let maxY = -1;
  for (let y = y0; y < y1; y++)
    for (let x = x0; x < x1; x++) {
      const i = (y * r.width + x) * 3;
      if ((r.data[i] as number) < 235 || (r.data[i + 1] as number) < 235 || (r.data[i + 2] as number) < 235) {
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        maxX = Math.max(maxX, x);
        maxY = Math.max(maxY, y);
      }
    }
  return maxX < 0 ? null : { x: minX / s, y: minY / s, width: (maxX - minX + 1) / s, height: (maxY - minY + 1) / s };
}

export const near = (a: [number, number, number], b: [number, number, number], tolerance = 40): boolean => a.every((v, i) => Math.abs(v - (b[i] as number)) <= tolerance);
