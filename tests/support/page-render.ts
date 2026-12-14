/** Independent rendering with poppler, for comparing pages pixel by pixel. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Every page as raw grey pixels at the given resolution (PGM bytes), in page order. */
export function renderPages(bytes: Uint8Array, dpi = 50): Buffer[] {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-render-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.pdf'), bytes);
    const r = spawnSync('pdftoppm', ['-r', String(dpi), '-gray', path.join(dir, 'a.pdf'), path.join(dir, 'p')]);
    assert.equal(r.status, 0, String(r.stderr));
    return fs.readdirSync(dir).filter((f) => f.startsWith('p-')).sort().map((f) => fs.readFileSync(path.join(dir, f)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** How many pixels differ by more than `tolerance` grey levels (the two renders must have the same size). */
export function differingPixels(a: Buffer, b: Buffer, tolerance = 0): number {
  if (a.length !== b.length) return Number.MAX_SAFE_INTEGER;
  let n = 0;
  for (let i = 0; i < a.length; i++) if (Math.abs(a[i]! - b[i]!) > tolerance) n++;
  return n;
}

export function runPython(script: string, ...args: string[]): { stdout: string; status: number | null; stderr: string } {
  // -X utf8: on Windows Python's pipes otherwise use the ANSI code page and fail on non-Latin text (-I ignores PYTHONIOENCODING).
  // Windows Python also writes CRLF line ends in text mode; callers split on '\n'.
  const r = spawnSync('python3', ['-I', '-X', 'utf8', '-c', script, ...args], { encoding: 'utf8' });
  return { stdout: (r.stdout ?? '').replace(/\r\n/g, '\n'), status: r.status, stderr: r.stderr };
}
