/** The JPEG decoder against PIL (libjpeg): baseline and progressive, several samplings and a greyscale file. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { decodeJpeg } from '../../src/engine/colour/jpeg';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-jpeg-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const make = spawnSync('python3', ['-I', '-c', `
from PIL import Image
import numpy as np
w,h=77,53
y,x=np.mgrid[0:h,0:w]
a=np.stack([(x*3)%256,(y*5)%256,((x+y)*2)%256],-1).astype('uint8')
n=np.clip(a.astype(int)+np.random.default_rng(1).integers(-25,25,a.shape),0,255).astype('uint8')
d=${JSON.stringify(dir)}
for name,arr in [('smooth',a),('noisy',n)]:
  for prog in (False,True):
    for ss,t in [(0,'444'),(1,'422'),(2,'420')]:
      f=f'{d}/{name}-{"p" if prog else "b"}-{t}.jpg'
      Image.fromarray(arr).save(f,quality=85,progressive=prog,subsampling=ss)
      Image.open(f).convert('RGB').save(f[:-4]+'.png')
for prog in (False,True):
  f=f'{d}/grey-{"p" if prog else "b"}.jpg'
  Image.fromarray(n).convert('L').save(f,quality=80,progressive=prog); Image.open(f).save(f[:-4]+'.png')
`]);

describe('JPEG decoder', () => {
  it('fixtures were made', () => assert.equal(make.status, 0, String(make.stderr)));
  const names = ['smooth', 'noisy'].flatMap((n) => ['b', 'p'].flatMap((m) => ['444', '422', '420'].map((t) => `${n}-${m}-${t}`))).concat(['grey-b', 'grey-p']);
  for (const name of names) {
    it(`${name} matches libjpeg within a few levels`, () => {
      const d = decodeJpeg(new Uint8Array(fs.readFileSync(path.join(dir, `${name}.jpg`))));
      assert.ok(d, 'decoded');
      const ref = spawnSync('python3', ['-I', '-c', `from PIL import Image;import sys;sys.stdout.buffer.write(Image.open(${JSON.stringify(path.join(dir, name) + '.png')}).tobytes())`], { maxBuffer: 1e8 }).stdout;
      assert.equal(d.width * d.height * d.components, ref.length);
      let sum = 0;
      let max = 0;
      for (let i = 0; i < ref.length; i++) {
        const e = Math.abs((ref[i] as number) - (d.data[i] as number));
        sum += e;
        if (e > max) max = e;
      }
      assert.ok(sum / ref.length < 0.5, `mean ${sum / ref.length}`);
      assert.ok(max <= 6, `max ${max}`);
    });
  }
  it('refuses a truncated file and non-JPEG bytes instead of returning garbage', () => {
    const good = new Uint8Array(fs.readFileSync(path.join(dir, 'noisy-p-420.jpg')));
    assert.equal(decodeJpeg(good.slice(0, 300)), null);
    assert.equal(decodeJpeg(new Uint8Array([1, 2, 3, 4])), null);
  });
});
