/**
 * Black point compensation against LittleCMS with a CMYK profile whose L* round trip is NOT a straight line: there LittleCMS fits a
 * curve to the shadows to find the destination black point (cmsDetectDestinationBlackPoint). Found on Windows with the profile
 * Windows ships (RSWOP.icm): the first version used only the first guess and was up to 12 ink levels away in blacks and shadows.
 * The profile is read from the Windows colour store, or from PAPERWRIGHT_CMYK_PROFILE elsewhere; without one the test fails
 * rather than passing quietly (set PAPERWRIGHT_CMYK_PROFILE to any LUT-based CMYK profile on other systems).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { destinationBlackPoint, rgbToCmyk } from '../../src/engine/colour/icc';
import { lcmsCmyk } from '../support/colour-fixtures';

const candidates = [process.env.PAPERWRIGHT_CMYK_PROFILE, process.platform === 'win32' ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'spool', 'drivers', 'color', 'RSWOP.icm') : undefined];
const file = candidates.find((p): p is string => !!p && fs.existsSync(p));

describe('destination black point as LittleCMS finds it', () => {
  it('a straight round trip keeps the first guess; a bent one takes the vertex of the fitted shadow curve', () => {
    // straight: out = in
    const straight = destinationBlackPoint(3, 'relative', (L) => L);
    assert.ok(Math.abs(straight[1] - 0.0033) < 0.0005, `L* 3 gives Y ${straight[1]}`);
    // bent: flat at L* 20 up to L* 10, then a parabola to white; the fitted curve crosses the floor at L* 10
    const bent = destinationBlackPoint(3, 'relative', (L) => 20 + 80 * Math.max(0, (L * L - 100) / 9900));
    const Lb = 116 * Math.cbrt(bent[1]) - 16;
    assert.ok(Math.abs(Lb - 10) < 0.5, `the black point is fitted near the corner, not the first guess: L* ${Lb}`);
  });

  it('every sample is within one ink level of LittleCMS, in all intents, with a profile whose shadows bend', () => {
    assert.ok(file, 'a LUT-based CMYK profile: RSWOP.icm on Windows, or PAPERWRIGHT_CMYK_PROFILE');
    const profile = new Uint8Array(fs.readFileSync(file));
    const samples: number[][] = [];
    let seed = 777;
    const rnd = (): number => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    for (const v of [0, 32, 64, 128, 192, 255]) for (const w of [0, 100, 255]) for (const z of [0, 50, 200, 255]) samples.push([v, w, z]);
    for (let i = 0; i < 300; i++) samples.push([Math.floor(rnd() * 256), Math.floor(rnd() * 256), Math.floor(rnd() * 256)]);
    for (const [intent, bpc] of [['perceptual', false], ['relative', false], ['relative', true]] as const) {
      const mine = rgbToCmyk({ destination: profile, intent, blackPointCompensation: bpc });
      const ref = lcmsCmyk(samples, { profile, intent, bpc, optimise: false });
      samples.forEach((s, i) => {
        const m = mine.convert(s[0]! / 255, s[1]! / 255, s[2]! / 255).map((v) => Math.round(v * 255));
        const d = Math.max(...m.map((v, k) => Math.abs(v - ref[i]![k]!)));
        assert.ok(d <= 1, `${intent}${bpc ? ' + BPC' : ''}: ${s} -> ${m} but LittleCMS says ${ref[i]}`);
      });
    }
  });
});
