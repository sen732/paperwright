import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PAPER_SIZES, formatLength, fromPoints, parseLength, toPoints } from '../../src/shared/units';

describe('length units', () => {
  it('converts between points, inches and millimetres', () => {
    assert.equal(toPoints(1, 'in'), 72);
    assert.ok(Math.abs(toPoints(25.4, 'mm') - 72) < 1e-9);
    assert.ok(Math.abs(fromPoints(72, 'mm') - 25.4) < 1e-9);
    for (const unit of ['pt', 'in', 'mm'] as const) assert.ok(Math.abs(fromPoints(toPoints(3.7, unit), unit) - 3.7) < 1e-9);
  });
  it('parses what people type and rejects what is not a number', () => {
    assert.equal(parseLength('12'), 12);
    assert.equal(parseLength(' 0.5 '), 0.5);
    assert.equal(parseLength('1,5'), 1.5);
    assert.equal(parseLength('.25'), 0.25);
    assert.equal(parseLength('-3'), -3);
    for (const bad of ['', 'abc', '1.2.3', '1e3', '12pt', '--1', 'Infinity', '0x10']) assert.equal(parseLength(bad), null, bad);
  });
  it('formats without noise', () => {
    assert.equal(formatLength(72, 'in'), '1');
    assert.equal(formatLength(612, 'in'), '8.5');
    assert.equal(formatLength(595.28, 'mm'), '210');
    assert.equal(formatLength(36, 'pt'), '36');
  });
  it('lists paper sizes that are portrait and plausible', () => {
    for (const s of PAPER_SIZES) assert.ok(s.width < s.height && s.width > 100 && s.height < 2000, s.name);
    assert.ok(PAPER_SIZES.some((s) => s.name === 'A4'));
  });
});
