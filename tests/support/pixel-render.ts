import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Draws a page (1-based, default the first) at 72 dpi (one pixel per point) and returns a function that reads a pixel (x, y from the top-left of what is displayed). */
export function render(bytes: Uint8Array, pageNumber = 1): { size: [number, number]; at(x: number, y: number): [number, number, number] } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-img-'));
  try {
    fs.writeFileSync(path.join(dir, 'in.pdf'), bytes);
    execFileSync('pdftoppm', ['-r', '72', '-f', String(pageNumber), '-l', String(pageNumber), '-png', path.join(dir, 'in.pdf'), path.join(dir, 'out')]);
    const png = fs.readdirSync(dir).find((f) => f.startsWith('out') && f.endsWith('.png'))!;
    const script = 'import sys\nfrom PIL import Image\nim=Image.open(sys.argv[1]).convert("RGB")\nsys.stdout.buffer.write(im.size[0].to_bytes(4,"big")+im.size[1].to_bytes(4,"big")+im.tobytes())\n';
    const out = execFileSync('python3', ['-I', '-c', script, path.join(dir, png)], { maxBuffer: 64 * 1024 * 1024 });
    const width = out.readUInt32BE(0);
    const height = out.readUInt32BE(4);
    return {
      size: [width, height],
      at(x, y) {
        assert.ok(x >= 0 && y >= 0 && x < width && y < height, `pixel ${x},${y} is outside the ${width}×${height} drawing`);
        const i = 8 + (y * width + x) * 3;
        return [out[i]!, out[i + 1]!, out[i + 2]!];
      },
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}


export const near = (actual: number[], expected: number[], what: string, tolerance = 40): void => assert.ok(actual.every((v, i) => Math.abs(v - expected[i]!) <= tolerance), `${what}: expected about ${expected} but the page shows ${actual}`);
