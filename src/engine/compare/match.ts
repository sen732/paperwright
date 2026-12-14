/**
 * Pairs the pages of two documents by what is on them, so an inserted, removed or moved page does not turn everything after it
 * into a difference. Pages are described by sets of word triples (and picture hashes); pages without text are described by a
 * small greyscale picture when one is supplied.
 */

import { SIGNATURE_SIZE, type PageExtract, type PagePair } from './types';

const norm = (s: string): string => s.normalize('NFKC').toLowerCase().replace(/[­]/g, '');

export function shingles(page: PageExtract): Set<string> {
  const out = new Set<string>();
  const w = page.words.map((x) => norm(x.text));
  if (w.length >= 3) for (let i = 0; i + 2 < w.length; i++) out.add(`${w[i]} ${w[i + 1]} ${w[i + 2]}`);
  else for (const x of w) out.add(x);
  for (const p of page.pictures) if (p.hash) out.add(`img:${p.hash}`);
  return out;
}

function dice(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  const [small, large] = a.size < b.size ? [a, b] : [b, a];
  for (const s of small) if (large.has(s)) shared++;
  return (2 * shared) / (a.size + b.size);
}

function signatureSimilarity(a: Uint8Array | undefined, b: Uint8Array | undefined): number {
  if (!a || !b || a.length !== b.length || a.length !== SIGNATURE_SIZE * SIGNATURE_SIZE) return 0;
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs((a[i] as number) - (b[i] as number));
  return Math.max(0, 1 - sum / a.length / 24);
}

export interface PairingInput {
  a: PageExtract[];
  b: PageExtract[];
  threshold: number;
  signaturesA?: Map<number, Uint8Array> | undefined;
  signaturesB?: Map<number, Uint8Array> | undefined;
}

export function pairByNumber(a: PageExtract[], b: PageExtract[]): PagePair[] {
  const out: PagePair[] = [];
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const pa = a[i];
    const pb = b[i];
    out.push({ a: pa ? i : null, b: pb ? i : null, kind: pa && pb ? 'same' : pa ? 'removed' : 'added', similarity: pa && pb ? dice(shingles(pa), shingles(pb)) : 0, changes: [], identical: false, note: null });
  }
  return out;
}

export function pairPages(input: PairingInput): PagePair[] {
  const { a, b, threshold } = input;
  const n = a.length;
  const m = b.length;
  const sa = a.map(shingles);
  const sb = b.map(shingles);
  // candidate similarities through an index of shingles in B
  const index = new Map<string, number[]>();
  sb.forEach((set, j) => {
    for (const s of set) {
      const list = index.get(s);
      if (list) list.push(j);
      else index.set(s, [j]);
    }
  });
  const sim = new Map<number, number>();
  const key = (i: number, j: number): number => i * (m + 1) + j;
  for (let i = 0; i < n; i++) {
    const seen = new Set<number>();
    for (const s of sa[i] as Set<string>) {
      const list = index.get(s);
      if (!list || list.length > 200) continue;
      for (const j of list) seen.add(j);
    }
    for (const j of seen) {
      const value = dice(sa[i] as Set<string>, sb[j] as Set<string>);
      if (value >= threshold) sim.set(key(i, j), value);
    }
    // pages with nothing to read: pair by picture signature (only against pages that also have nothing to read)
    if ((sa[i] as Set<string>).size === 0 && input.signaturesA?.has(i)) {
      for (let j = 0; j < m; j++) {
        if ((sb[j] as Set<string>).size !== 0) continue;
        const value = signatureSimilarity(input.signaturesA.get(i), input.signaturesB?.get(j));
        if (value >= Math.max(threshold, 0.8)) sim.set(key(i, j), value);
      }
    }
  }
  const similarityOf = (i: number, j: number): number => sim.get(key(i, j)) ?? 0;

  const matchOfA: number[] = new Array<number>(n).fill(-1);
  const matchOfB: number[] = new Array<number>(m).fill(-1);
  const ma = (i: number): number => matchOfA[i] ?? -1;
  const mb = (j: number): number => matchOfB[j] ?? -1;
  const monotone = new Set<number>();
  const cells = (n + 1) * (m + 1);
  if (cells <= 40_000_000) {
    const dp = new Float32Array(cells);
    const dir = new Uint8Array(cells);
    const at = (i: number, j: number): number => i * (m + 1) + j;
    for (let i = 1; i <= n; i++) {
      for (let j = 1; j <= m; j++) {
        let best = dp[at(i - 1, j)] as number;
        let d = 1;
        const left = dp[at(i, j - 1)] as number;
        if (left > best) {
          best = left;
          d = 2;
        }
        const s = similarityOf(i - 1, j - 1);
        if (s > 0) {
          // identical pages (blank pages, repeated forms) pair with the one nearest in position
          const w = s - (0.001 * Math.abs(i - j)) / Math.max(n, m, 1);
          const diag = (dp[at(i - 1, j - 1)] as number) + w;
          if (diag > best) {
            best = diag;
            d = 3;
          }
        }
        dp[at(i, j)] = best;
        dir[at(i, j)] = d;
      }
    }
    let i = n;
    let j = m;
    while (i > 0 && j > 0) {
      const d = dir[at(i, j)];
      if (d === 3) {
        matchOfA[i - 1] = j - 1;
        matchOfB[j - 1] = i - 1;
        monotone.add(i - 1);
        i--;
        j--;
      } else if (d === 1) i--;
      else j--;
    }
  }
  // what is left: pages that moved (best remaining similarity first)
  const rest = [...sim.entries()]
    .map(([k, v]) => ({ i: Math.floor(k / (m + 1)), j: k % (m + 1), v }))
    .filter((c) => ma(c.i) < 0 && mb(c.j) < 0)
    .sort((p, q) => q.v - p.v || Math.abs(p.i - p.j) - Math.abs(q.i - q.j));
  for (const c of rest) {
    if (ma(c.i) >= 0 || mb(c.j) >= 0) continue;
    matchOfA[c.i] = c.j;
    matchOfB[c.j] = c.i;
  }

  // Pages that sit between the same two paired pages on both sides are most likely the same page, edited: pair them in order
  // unless they have nothing in common (and a lot of text each, which would make them different pages).
  const anchors = [...monotone].sort((p, q) => p - q);
  const gaps: Array<[number, number, number, number]> = [];
  let pa0 = 0;
  let pb0 = 0;
  for (const i of anchors) {
    gaps.push([pa0, i, pb0, ma(i)]);
    pa0 = i + 1;
    pb0 = ma(i) + 1;
  }
  gaps.push([pa0, n, pb0, m]);
  for (const [a0, a1, b0, b1] of gaps) {
    const freeA: number[] = [];
    const freeB: number[] = [];
    for (let i = a0; i < a1; i++) if (ma(i) < 0) freeA.push(i);
    for (let j = b0; j < b1; j++) if (mb(j) < 0) freeB.push(j);
    for (let t = 0; t < Math.min(freeA.length, freeB.length); t++) {
      const i = freeA[t] as number;
      const j = freeB[t] as number;
      const few = (a[i] as PageExtract).words.length < 30 && (b[j] as PageExtract).words.length < 30;
      const alike = dice(sa[i] as Set<string>, sb[j] as Set<string>) >= 0.1;
      const blank = (a[i] as PageExtract).words.length === 0 && (b[j] as PageExtract).words.length === 0;
      if (few || alike || blank) {
        matchOfA[i] = j;
        matchOfB[j] = i;
        monotone.add(i);
        sim.set(key(i, j), dice(sa[i] as Set<string>, sb[j] as Set<string>));
      }
    }
  }

  const pair = (i: number | null, j: number | null, kind: PagePair['kind']): PagePair => ({ a: i, b: j, kind, similarity: i !== null && j !== null ? similarityOf(i, j) : 0, changes: [], identical: false, note: null });
  const out: PagePair[] = [];
  let ia = 0;
  let ib = 0;
  const flush = (toA: number, toB: number): void => {
    for (; ia < toA; ia++) if (ma(ia) < 0) out.push(pair(ia, null, 'removed'));
    for (; ib < toB; ib++) {
      const from = mb(ib);
      if (from < 0) out.push(pair(null, ib, 'added'));
      else if (!monotone.has(from)) out.push(pair(from, ib, 'moved'));
    }
  };
  for (let i = 0; i < n; i++) {
    if (!monotone.has(i)) continue;
    const j = ma(i);
    flush(i, j);
    out.push(pair(i, j, 'same'));
    ia = i + 1;
    ib = j + 1;
  }
  flush(n, m);
  return out;
}
