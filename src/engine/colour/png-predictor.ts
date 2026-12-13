/** PNG row prediction (PDF /Predictor 15) for 8-bit samples: each row takes the filter (None, Sub, Up, Average, Paeth) with the smallest sum of absolute residuals. */
export function pngPredict(samples: Uint8Array, width: number, height: number, colours: number): Uint8Array {
  const stride = width * colours;
  const out = new Uint8Array((stride + 1) * height);
  const cand = [0, 1, 2, 3, 4].map(() => new Uint8Array(stride));
  const zero = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const row = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? zero : samples.subarray((y - 1) * stride, y * stride);
    let best = 0;
    let bestScore = Infinity;
    for (let f = 0; f < 5; f++) {
      const c = cand[f] as Uint8Array;
      let score = 0;
      for (let i = 0; i < stride; i++) {
        const a = i >= colours ? (row[i - colours] as number) : 0;
        const b = prev[i] as number;
        const cc = i >= colours ? (prev[i - colours] as number) : 0;
        let pred = 0;
        if (f === 1) pred = a;
        else if (f === 2) pred = b;
        else if (f === 3) pred = (a + b) >> 1;
        else if (f === 4) {
          const p = a + b - cc;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - cc);
          pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : cc;
        }
        const v = ((row[i] as number) - pred) & 255;
        c[i] = v;
        score += v < 128 ? v : 256 - v;
      }
      if (score < bestScore) {
        bestScore = score;
        best = f;
      }
    }
    out[y * (stride + 1)] = best;
    out.set(cand[best] as Uint8Array, y * (stride + 1) + 1);
  }
  return out;
}
