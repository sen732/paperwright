/**
 * Fax decompression (ITU-T T.4 and T.6): Group 3 one- and two-dimensional, Group 4, and TIFF's "modified Huffman" rows. This is how
 * black-and-white scans are normally stored in TIFF files. Output rows are packed, 1 = the code's "black".
 */

const WHITE =
  '00110101 000111 0111 1000 1011 1100 1110 1111 10011 10100 00111 01000 001000 000011 110100 110101 101010 101011 0100111 0001100 0001000 0010111 0000011 0000100 0101000 0101011 0010011 0100100 0011000 00000010 00000011 00011010 00011011 00010010 00010011 00010100 00010101 00010110 00010111 00101000 00101001 00101010 00101011 00101100 00101101 00000100 00000101 00001010 00001011 01010010 01010011 01010100 01010101 00100100 00100101 01011000 01011001 01011010 01011011 01001010 01001011 00110010 00110011 00110100';
const WHITE_64 =
  '11011 10010 010111 0110111 00110110 00110111 01100100 01100101 01101000 01100111 011001100 011001101 011010010 011010011 011010100 011010101 011010110 011010111 011011000 011011001 011011010 011011011 010011000 010011001 010011010 011000 010011011';
const BLACK =
  '0000110111 010 11 10 011 0011 0010 00011 000101 000100 0000100 0000101 0000111 00000100 00000111 000011000 0000010111 0000011000 0000001000 00001100111 00001101000 00001101100 00000110111 00000101000 00000010111 00000011000 000011001010 000011001011 000011001100 000011001101 000001101000 000001101001 000001101010 000001101011 000011010010 000011010011 000011010100 000011010101 000011010110 000011010111 000001101100 000001101101 000011011010 000011011011 000001010100 000001010101 000001010110 000001010111 000001100100 000001100101 000001010010 000001010011 000000100100 000000110111 000000111000 000000100111 000000101000 000001011000 000001011001 000000101011 000000101100 000001011010 000001100110 000001100111';
const BLACK_64 =
  '0000001111 000011001000 000011001001 000001011011 000000110011 000000110100 000000110101 0000001101100 0000001101101 0000001001010 0000001001011 0000001001100 0000001001101 0000001110010 0000001110011 0000001110100 0000001110101 0000001110110 0000001110111 0000001010010 0000001010011 0000001010100 0000001010101 0000001011010 0000001011011 0000001100100 0000001100101';
const BOTH_1792 = '00000001000 00000001100 00000001101 000000010010 000000010011 000000010100 000000010101 000000010110 000000010111 000000011100 000000011101 000000011110 000000011111';

const BITS = 13;
/** Every 13-bit prefix to `length << 16 | value`, 0 where no code matches. */
function table(codes: Array<[string, number]>): Int32Array {
  const t = new Int32Array(1 << BITS);
  for (const [code, value] of codes) {
    const free = BITS - code.length;
    const base = parseInt(code, 2) << free;
    for (let i = 0; i < 1 << free; i++) t[base + i] = (code.length << 16) | value;
  }
  return t;
}
const runs = (small: string, large: string): Int32Array =>
  table([...small.split(' ').map((c, i): [string, number] => [c, i]), ...large.split(' ').map((c, i): [string, number] => [c, 64 * (i + 1)]), ...BOTH_1792.split(' ').map((c, i): [string, number] => [c, 1792 + 64 * i])]);

const PASS = 10;
const HORIZONTAL = 11;
let tables: { white: Int32Array; black: Int32Array; mode: Int32Array } | null = null;
const getTables = (): NonNullable<typeof tables> =>
  (tables ??= {
    white: runs(WHITE, WHITE_64),
    black: runs(BLACK, BLACK_64),
    // vertical modes are stored as offset + 3
    mode: table([['1', 3], ['011', 4], ['010', 2], ['000011', 5], ['000010', 1], ['0000011', 6], ['0000010', 0], ['0001', PASS], ['001', HORIZONTAL]]),
  });

export interface FaxOptions {
  /** `rows`: TIFF compression 2 (byte-aligned rows, no line marks); `group3`: T.4; `group4`: T.6. */
  kind: 'rows' | 'group3' | 'group4';
  /** Group 3 only: rows may be coded from the row above, announced by a bit after each line mark. */
  twoDimensional?: boolean;
}

/** Decodes `height` rows. `rows` tells how many could be read; the rest stays white. */
export function decodeFax(data: Uint8Array, width: number, height: number, o: FaxOptions): { data: Uint8Array; rows: number } {
  const { white, black, mode } = getTables();
  const stride = (width + 7) >> 3;
  const out = new Uint8Array(stride * height);
  const end = data.length * 8;
  let pos = 0;
  const peek = (): number => {
    const i = pos >> 3;
    const word = (((data[i] ?? 0) << 16) | ((data[i + 1] ?? 0) << 8) | (data[i + 2] ?? 0)) >>> 0;
    return (word >> (24 - BITS - (pos & 7))) & ((1 << BITS) - 1);
  };
  /** A whole run (any number of make-up codes and one ending code), or -1. */
  const run = (t: Int32Array): number => {
    let total = 0;
    for (;;) {
      const e = t[peek()] as number;
      if (e === 0 || pos >= end) return -1;
      pos += e >> 16;
      const v = e & 0xffff;
      total += v;
      if (v < 64) return total;
      if (total > width + 2560) return -1;
    }
  };
  /** Moves past the next line mark (eleven or more zeros and a one); false when there is none here. */
  const lineMark = (): boolean => {
    let p = pos;
    let zeros = 0;
    while (p < end && (((data[p >> 3] as number) >> (7 - (p & 7))) & 1) === 0) (p++, zeros++);
    if (zeros < 11 || p >= end) return false;
    pos = p + 1;
    return true;
  };
  // the places where the colour changes, for the row above and this one; both end with `width` twice
  let above: number[] = [width, width];
  let row = 0;
  for (; row < height; row++) {
    let flat = o.kind !== 'group4';
    if (o.kind === 'rows') pos = (pos + 7) & ~7;
    else if (o.kind === 'group3') {
      const marked = lineMark();
      if (o.twoDimensional) {
        if (!marked) break;
        flat = (((data[pos >> 3] ?? 0) >> (7 - (pos & 7))) & 1) === 1;
        pos++;
      }
    }
    if (pos >= end) break;
    const line: number[] = [];
    let a = 0;
    let dark = false;
    let ok = true;
    if (flat) {
      while (a < width) {
        const n = run(dark ? black : white);
        if (n < 0) {
          ok = false;
          break;
        }
        a = Math.min(width, a + n);
        line.push(a);
        dark = !dark;
      }
    } else {
      let k = 0;
      let started = false;
      while (a < width) {
        // the first change above, right of here, to the colour opposite of the one being written
        k = Math.max(0, k - 2);
        while (k < above.length && ((above[k] as number) < a || ((above[k] as number) === a && started) || (k & 1) !== (dark ? 1 : 0)) && (above[k] as number) < width) k++;
        const b1 = above[k] ?? width;
        const e = mode[peek()] as number;
        if (e === 0 || pos >= end) {
          ok = false;
          break;
        }
        pos += e >> 16;
        const m = e & 0xffff;
        if (m === PASS) {
          a = above[k + 1] ?? width;
        } else if (m === HORIZONTAL) {
          const one = run(dark ? black : white);
          const two = run(dark ? white : black);
          if (one < 0 || two < 0) {
            ok = false;
            break;
          }
          const mid = Math.min(width, a + one);
          a = Math.min(width, mid + two);
          line.push(mid, a);
        } else {
          a = Math.max(a, Math.min(width, b1 + m - 3));
          line.push(a);
          dark = !dark;
        }
        started = true;
      }
    }
    if (!ok) break;
    line.push(width, width);
    for (let i = 0; i + 1 < line.length; i += 2) fill(out, row * stride, line[i] as number, line[i + 1] as number);
    above = line;
  }
  return { data: out, rows: row };
}

function fill(out: Uint8Array, base: number, from: number, to: number): void {
  if (to <= from) return;
  const a = from >> 3;
  const b = to >> 3;
  const head = 0xff >> (from & 7);
  const tail = (0xff00 >> (to & 7)) & 0xff;
  if (a === b) {
    out[base + a] = (out[base + a] as number) | (head & tail);
    return;
  }
  out[base + a] = (out[base + a] as number) | head;
  out.fill(0xff, base + a + 1, base + b);
  if (tail) out[base + b] = (out[base + b] as number) | tail;
}
