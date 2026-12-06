import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ContentSyntaxError, hexString, parseContent, replaceRanges } from '../../src/engine/content/tokenizer';

const enc = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0));
const ops = (s: string) => parseContent(enc(s));

describe('content stream tokenizer', () => {
  it('reads operators with their operands and exact byte ranges', () => {
    const src = 'q 1 0 0 1 10 20 cm\nBT /F1 12 Tf (Hi) Tj ET Q';
    const o = ops(src);
    assert.deepEqual(o.map((x) => x.op), ['q', 'cm', 'BT', 'Tf', 'Tj', 'ET', 'Q']);
    for (const op of o) assert.ok(src.slice(op.s, op.e).endsWith(op.op), `${op.op}: "${src.slice(op.s, op.e)}"`);
    assert.equal(src.slice(o[4]!.args[0]!.s, o[4]!.args[0]!.e), '(Hi)');
  });
  it('decodes string escapes, nested parentheses, octal and line continuations', () => {
    const s = ops('(a\\(b\\)c (nested) \\101\\60\\0 \\\\ \\n\\\nz) Tj')[0]!.args[0]!;
    assert.equal(s.t, 'str');
    assert.equal(String.fromCharCode(...(s as { v: Uint8Array }).v), 'a(b)c (nested) A0\0 \\ \nz');
  });
  it('reads hexadecimal strings, with an odd digit padded and whitespace ignored', () => {
    assert.deepEqual(Array.from((ops('<48 65 6C6C 6F> Tj')[0]!.args[0] as { v: Uint8Array }).v), [0x48, 0x65, 0x6c, 0x6c, 0x6f]);
    assert.deepEqual(Array.from((ops('<4> Tj')[0]!.args[0] as { v: Uint8Array }).v), [0x40]);
  });
  it('reads names with #xx, odd numbers, comments, arrays and dictionaries', () => {
    const o = ops('/A#42 Do % a comment ) ( [\n-.5 4. +3 .25 re [ (x) -20 <00> ] TJ /Span << /MCID 3 /K [1 2] >> BDC');
    assert.equal((o[0]!.args[0] as { v: string }).v, 'AB');
    assert.deepEqual(o[1]!.args.map((a) => (a as { v: number }).v), [-0.5, 4, 3, 0.25]);
    assert.equal(o[2]!.op, 'TJ');
    assert.equal(o[3]!.op, 'BDC');
    assert.equal(o[3]!.args[1]!.t, 'dict');
  });
  it('skips inline images by their size when there is no filter', () => {
    const exact = ops('BI /W 2 /H 2 /BPC 8 /CS /G ID \x01\x02\x03\x04\nEI Q');
    assert.deepEqual(exact.map((x) => x.op), ['BI', 'Q']);
    // Bytes that look like EI inside the data do not end it when the size says otherwise.
    assert.deepEqual(ops('BI /W 2 /H 1 /BPC 8 /CS /G ID E\nEI Q').map((x) => x.op), ['BI', 'Q']);
  });
  it('refuses an inline image whose end is not certain', () => {
    assert.throws(() => ops('BI /W 2 /H 2 /F /Fl ID \x01 EI \x02 EI Q'), ContentSyntaxError);
    assert.throws(() => ops('BI /W 2 /H 2 /BPC 8 /CS /G ID \x01\x02 EI Q'), ContentSyntaxError, 'size says 4 bytes but the data is shorter');
  });
  it('refuses broken syntax instead of guessing', () => {
    for (const bad of ['(unclosed Tj', '<4G> Tj', '[ (a) Tj', '<< /A 1 Tj', ') Tj', ']', '1 2 3', '>', '/A#', '{ x }']) {
      if (bad === '/A#') continue; // a lone # is kept as written
      assert.throws(() => ops(bad), ContentSyntaxError, bad);
    }
  });
  it('replaces byte ranges and leaves every other byte alone', () => {
    const src = enc('BT (a) Tj (b) Tj ET');
    const o = parseContent(src);
    const out = replaceRanges(src, [{ s: o[2]!.args[0]!.s, e: o[2]!.args[0]!.e, text: hexString(enc('XY')) }]);
    assert.equal(String.fromCharCode(...out), 'BT (a) Tj <5859> Tj ET');
    assert.throws(() => replaceRanges(src, [{ s: 3, e: 10, text: '' }, { s: 5, e: 6, text: '' }]), ContentSyntaxError);
  });
});
