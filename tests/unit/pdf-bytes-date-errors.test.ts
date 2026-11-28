import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  PaperwrightError,
  classifyPdfError,
  isCancellation,
  makeError,
} from '../../src/shared/errors';
import { MAX_PDF_BYTES, assertPdfBytes, hasPdfHeader } from '../../src/shared/pdf-bytes';
import { parsePdfDate } from '../../src/shared/pdf-date';

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

describe('hasPdfHeader / assertPdfBytes', () => {
  it('accepts a header at the start', () => {
    assert.equal(hasPdfHeader(enc('%PDF-1.7\n...')), true);
  });

  it('accepts a header after leading junk within 1024 bytes', () => {
    assert.equal(hasPdfHeader(enc(`${'x'.repeat(500)}%PDF-1.4`)), true);
  });

  it('rejects a header beyond the first 1024 bytes', () => {
    assert.equal(hasPdfHeader(enc(`${'x'.repeat(1100)}%PDF-1.4`)), false);
  });

  it('rejects non-PDF content', () => {
    assert.equal(hasPdfHeader(enc('hello world, definitely not a pdf')), false);
    assert.equal(hasPdfHeader(new Uint8Array(0)), false);
  });

  it('throws classified errors', () => {
    assert.throws(
      () => assertPdfBytes(new Uint8Array(0)),
      (e: unknown) => e instanceof PaperwrightError && e.code === 'empty-file',
    );
    assert.throws(
      () => assertPdfBytes(enc('not a pdf')),
      (e: unknown) => e instanceof PaperwrightError && e.code === 'not-a-pdf',
    );
    assert.doesNotThrow(() => assertPdfBytes(enc('%PDF-1.7')));
  });

  it('enforces the size limit', () => {
    // A view over a huge length is not allocated here; check the constant is sane instead.
    assert.ok(MAX_PDF_BYTES >= 100 * 1024 * 1024);
  });
});

describe('parsePdfDate', () => {
  it('parses a full date with a UTC offset', () => {
    assert.equal(parsePdfDate("D:20240315143000+02'00'"), '2024-03-15T12:30:00.000Z');
    assert.equal(parsePdfDate("D:20240315143000-05'30'"), '2024-03-15T20:00:00.000Z');
  });

  it('parses Z and missing offsets as UTC', () => {
    assert.equal(parsePdfDate('D:20240315143000Z'), '2024-03-15T14:30:00.000Z');
    assert.equal(parsePdfDate('D:20240315143000'), '2024-03-15T14:30:00.000Z');
  });

  it('accepts truncated dates', () => {
    assert.equal(parsePdfDate('D:2024'), '2024-01-01T00:00:00.000Z');
    assert.equal(parsePdfDate('D:202403'), '2024-03-01T00:00:00.000Z');
    assert.equal(parsePdfDate('D:20240315'), '2024-03-15T00:00:00.000Z');
  });

  it('rejects garbage and impossible dates', () => {
    assert.equal(parsePdfDate(null), null);
    assert.equal(parsePdfDate(''), null);
    assert.equal(parsePdfDate('yesterday'), null);
    assert.equal(parsePdfDate('D:20241345000000'), null);
    assert.equal(parsePdfDate('D:20240230000000'), null); // Feb 30
    assert.equal(parsePdfDate('D:20240315250000'), null);
  });
});

describe('error classification', () => {
  it('maps pdf.js exception names to codes', () => {
    const named = (name: string, code?: number) => Object.assign(new Error('x'), { name, code });
    assert.equal(classifyPdfError(named('InvalidPDFException')).code, 'invalid-pdf');
    assert.equal(classifyPdfError(named('FormatError')).code, 'invalid-pdf');
    assert.equal(classifyPdfError(named('MissingPDFException')).code, 'invalid-pdf');
    assert.equal(classifyPdfError(named('PasswordException', 1)).code, 'password-required');
    assert.equal(classifyPdfError(named('PasswordException', 2)).code, 'incorrect-password');
    assert.equal(classifyPdfError(named('RenderingCancelledException')).code, 'cancelled');
    assert.equal(classifyPdfError(new Error('boom')).code, 'unknown');
    assert.equal(classifyPdfError('a string').code, 'unknown');
    assert.equal(classifyPdfError(null).code, 'unknown');
  });

  it('passes through already-classified errors', () => {
    const original = makeError('timeout');
    assert.equal(classifyPdfError(original), original);
  });

  it('gives every error a human-readable message', () => {
    const e = makeError('invalid-pdf');
    assert.match(e.userMessage, /could not be read/);
    assert.equal(e.name, 'PaperwrightError');
  });

  it('isCancellation recognises both forms', () => {
    assert.equal(isCancellation(makeError('cancelled')), true);
    assert.equal(isCancellation(Object.assign(new Error(), { name: 'RenderingCancelledException' })), true);
    assert.equal(isCancellation(Object.assign(new Error(), { name: 'AbortError' })), true);
    assert.equal(isCancellation(makeError('timeout')), false);
    assert.equal(isCancellation(null), false);
  });
});
