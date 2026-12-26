/** The JPEG encoder, read back by Pillow (libjpeg) and compared with libjpeg's own encoder at the same quality. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { decodeJpeg } from '../../src/engine/colour/jpeg';
import { encodeJpeg } from '../../src/engine/image/jpeg-encode';
import { samples } from '../support/optimize-fixtures';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-jpeg-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

/** A picture with edges, gradients and saturated colour. */
function scene(w: number, h: number, comps: number): Uint8Array {
  const out = samples(w, h, comps);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const inside = (x - w / 2) ** 2 + (y - h / 2) ** 2 < (Math.min(w, h) / 3) ** 2;
      if (inside) for (let c = 0; c < comps; c++) out[(y * w + x) * comps + c] = c === 0 ? 230 : Math.floor((255 * x) / w);
    }
  return out;
}

const PY = `
import sys, json, io
from PIL import Image
import numpy as np
raw, jpg, w, h, n, q = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4]), int(sys.argv[5]), int(sys.argv[6])
mode = {1:'L',3:'RGB',4:'CMYK'}[n]
src = np.frombuffer(open(raw,'rb').read(), 'uint8').reshape((h, w, n) if n > 1 else (h, w))
im = Image.open(jpg); im.load()
got = np.asarray(im)
if n == 4: got = 255 - got  # Pillow takes every four-colour JPEG as Adobe's inverted kind
b = io.BytesIO(); Image.fromarray(src, mode).save(b, 'JPEG', quality=q, optimize=True)
ref = np.asarray(Image.open(io.BytesIO(b.getvalue())))
rms = lambda a: float(np.sqrt(np.mean((a.astype(float) - src) ** 2)))
print(json.dumps({'mode': im.mode, 'size': list(im.size), 'rms': rms(got), 'ref': rms(ref), 'bytes': len(b.getvalue())}))
`;

function check(w: number, h: number, n: 1 | 3 | 4, quality: number): { mode: string; size: number[]; rms: number; ref: number; bytes: number; mine: number } {
  const raw = scene(w, h, n);
  const jpg = encodeJpeg(raw, w, h, n, quality);
  fs.writeFileSync(path.join(dir, 'raw'), raw);
  fs.writeFileSync(path.join(dir, 'a.jpg'), jpg);
  const r = spawnSync('python3', ['-I', '-W', 'ignore', '-c', PY, path.join(dir, 'raw'), path.join(dir, 'a.jpg'), String(w), String(h), String(n), String(quality)], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return { ...(JSON.parse(r.stdout) as { mode: string; size: number[]; rms: number; ref: number; bytes: number }), mine: jpg.length };
}

describe('JPEG encoder', () => {
  for (const [n, mode] of [[1, 'L'], [3, 'RGB'], [4, 'CMYK']] as const) {
    it(`${mode}: as close to the picture and as small as libjpeg at the same quality`, () => {
      for (const q of [30, 60, 80, 95]) {
        const r = check(320, 200, n, q);
        assert.equal(r.mode, mode);
        assert.deepEqual(r.size, [320, 200]);
        assert.ok(r.rms <= r.ref * 1.1 + 0.3, `quality ${q}: error ${r.rms} against ${r.ref}`);
        // Pillow keeps colour at half resolution at every quality; from 90 on this encoder does not
        if (!(n === 3 && q >= 90)) assert.ok(r.mine <= r.bytes * 1.05 + 200, `quality ${q}: ${r.mine} bytes against ${r.bytes}`);
      }
    });
  }

  it('sizes that are not whole blocks, down to one pixel', () => {
    for (const [w, h] of [[1, 1], [7, 9], [8, 8], [16, 17], [33, 15]] as const) for (const n of [1, 3] as const) assert.deepEqual(check(w, h, n, 80).size, [w, h]);
  });

  it('is read by the decoder of the engine too, and refuses what JPEG cannot hold', () => {
    const src = scene(100, 60, 3);
    const back = decodeJpeg(encodeJpeg(src, 100, 60, 3, 95));
    assert.ok(back && back.width === 100 && back.height === 60 && back.components === 3);
    let sum = 0;
    for (let i = 0; i < src.length; i++) sum += (src[i]! - back.data[i]!) ** 2;
    assert.ok(Math.sqrt(sum / src.length) < 6);
    assert.throws(() => encodeJpeg(new Uint8Array(3), 70000, 1, 3, 80));
    assert.throws(() => encodeJpeg(new Uint8Array(3), 2, 2, 3, 80));
  });
});
