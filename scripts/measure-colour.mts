/**
 * Measures RGB to CMYK conversion on real files: time, size before/after and, for pictures, the ink difference against LittleCMS
 * (PIL ImageCms) applied to an independent decode of the same picture. Usage: node --import tsx scripts/measure-colour.mts file.pdf...
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { applyOperation } from '../src/engine/edit/operations';
import { fograProfile } from '../tests/support/colour-fixtures';

const profile = fograProfile();
if (!profile) throw new Error('FOGRA39L_coated.icc (TeX Live colorprofiles) is needed');
const tmp = '/tmp/pw-measure-out.pdf';
for (const file of process.argv.slice(2)) {
  const bytes = new Uint8Array(fs.readFileSync(file));
  const t0 = performance.now();
  const out = await applyOperation(bytes, { kind: 'colour', action: { type: 'rgb-to-cmyk', profile, intent: 'relative', blackPointCompensation: true, preserveBlackAndWhite: false, setOutputIntent: false } });
  const ms = performance.now() - t0;
  fs.writeFileSync(tmp, out.bytes);
  const complete = !out.warnings.some((w) => w.code === 'colour-incomplete');
  const q = spawnSync('qpdf', ['--check', tmp], { encoding: 'utf8' }).status;
  // independent: every Nth pixel of the first image through LittleCMS vs the converted samples
  const py = spawnSync('python3', ['-I', '-c', `
import pikepdf, sys, io, numpy as np
from PIL import Image, ImageCms
src = pikepdf.open(sys.argv[1]); dst = pikepdf.open(sys.argv[2]); prof = sys.argv[3]
def first(pdf):
    for o in pdf.pages[0].Resources.get('/XObject', {}).values():
        if o.get('/Subtype') == '/Image': return o
a = first(src); b = first(dst)
if a is None: print('no picture'); sys.exit()
w, h = int(a.Width), int(a.Height)
if str(b.ColorSpace) != '/DeviceCMYK': print('picture left', b.ColorSpace); sys.exit()
filt = str(a.get('/Filter'))
raw = a.read_raw_bytes()
im = Image.open(io.BytesIO(raw)).convert('RGB')
srgb = ImageCms.createProfile('sRGB'); cm = ImageCms.getOpenProfile(prof)
t = ImageCms.buildTransform(srgb, cm, 'RGB', 'CMYK', renderingIntent=1, flags=ImageCms.Flags.BLACKPOINTCOMPENSATION)
ref = np.asarray(ImageCms.applyTransform(im, t)).astype(int).reshape(-1, 4)
got = np.frombuffer(b.read_bytes(), dtype=np.uint8).reshape(-1, 4).astype(int)
d = np.abs(ref - got)
print(f'{w}x{h} {filt}: ink difference vs LittleCMS mean {d.mean():.2f}, p99 {np.percentile(d, 99):.0f}, max {d.max()} (of 255)')
`, file, tmp, '/tmp/fogra.icc'], { encoding: 'utf8' });
  console.log(`${file}\n  ${(bytes.length / 1024).toFixed(0)} KB -> ${(out.bytes.length / 1024).toFixed(0)} KB (${(out.bytes.length / bytes.length).toFixed(2)}x), ${ms.toFixed(0)} ms, complete ${complete}, qpdf ${q === 0 ? 'ok' : 'status ' + q}\n  ${py.stdout.trim() || py.stderr.trim().split('\n').pop()}`);
}
