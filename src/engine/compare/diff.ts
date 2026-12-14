/** Sequence difference (Myers, O(ND)) over arrays of strings. */

export interface DiffOp {
  type: 'eq' | 'del' | 'ins';
  /** Index in A for eq/del; in B for ins and eq (see `b`). */
  a: number;
  b: number;
}

const MAX_EDITS = 2500;

/**
 * Returns the edit script from `a` to `b`, or null when the two differ by more than `MAX_EDITS` (the caller then treats the
 * stretch as replaced, which is honest but coarse).
 */
export function diffSequences(a: readonly string[], b: readonly string[]): DiffOp[] | null {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const ops: DiffOp[] = [];
  for (let i = 0; i < start; i++) ops.push({ type: 'eq', a: i, b: i });
  const middle = myers(a.slice(start, endA), b.slice(start, endB));
  if (middle === null) return null;
  for (const op of middle) ops.push({ type: op.type, a: op.a + start, b: op.b + start });
  for (let i = 0; i < a.length - endA; i++) ops.push({ type: 'eq', a: endA + i, b: endB + i });
  return ops;
}

function myers(a: readonly string[], b: readonly string[]): DiffOp[] | null {
  const n = a.length;
  const m = b.length;
  if (n === 0) return b.map((_, j) => ({ type: 'ins' as const, a: 0, b: j }));
  if (m === 0) return a.map((_, i) => ({ type: 'del' as const, a: i, b: 0 }));
  const max = Math.min(n + m, MAX_EDITS);
  const offset = max + 1;
  let v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && (v[offset + k - 1] as number) < (v[offset + k + 1] as number))) x = v[offset + k + 1] as number;
      else x = (v[offset + k - 1] as number) + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
    if (found >= 0) break;
  }
  if (found < 0) return null;
  const out: DiffOp[] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const prev = trace[d] as Int32Array;
    const k = x - y;
    const down = k === -d || (k !== d && (prev[offset + k - 1] as number) < (prev[offset + k + 1] as number));
    const prevK = down ? k + 1 : k - 1;
    const prevX = prev[offset + prevK] as number;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x--;
      y--;
      out.push({ type: 'eq', a: x, b: y });
    }
    if (down) {
      y--;
      out.push({ type: 'ins', a: x, b: y });
    } else {
      x--;
      out.push({ type: 'del', a: x, b: y });
    }
  }
  while (x > 0 && y > 0) {
    x--;
    y--;
    out.push({ type: 'eq', a: x, b: y });
  }
  return out.reverse();
}
