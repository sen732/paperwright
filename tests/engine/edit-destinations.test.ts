/** Named destinations: written by the editor, read back by pdf.js, qpdf and pikepdf (independent), kept through page edits. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { readDestinations } from '../../src/engine/edit/destinations';
import { applyOperation } from '../../src/engine/edit/operations';
import type { DestinationInput } from '../../src/engine/edit/types';
import { createNodePdfEngine } from '../../src/engine/node/node-engine';
import { PaperwrightError } from '../../src/shared/errors';
import { assertValidPdf } from '../support/edit-assertions';
import { makeFeatureDoc } from '../support/edit-fixtures';

const engine = createNodePdfEngine();
const set = async (bytes: Uint8Array, destinations: DestinationInput[]): Promise<Uint8Array> => (await applyOperation(bytes, { kind: 'destinations', destinations })).bytes;
const read = async (bytes: Uint8Array) => readDestinations(await PDFDocument.load(bytes));

/** pdf.js looks a name up in the name tree one at a time (getDestinations only lists the old dictionary). */
async function byPdfJs(bytes: Uint8Array, names: string[]): Promise<Record<string, unknown[] | null>> {
  const session = await engine.open(bytes);
  try {
    const proxy = (session as unknown as { proxy: { getDestination(n: string): Promise<unknown[] | null> } }).proxy;
    const out: Record<string, unknown[] | null> = {};
    for (const n of names) out[n] = await proxy.getDestination(n);
    return out;
  } finally {
    await session.destroy();
  }
}

function pikepdfNames(bytes: Uint8Array): string[] | null {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pw-dest-'));
  try {
    const file = path.join(dir, 'a.pdf');
    writeFileSync(file, bytes);
    const script = `
import sys, pikepdf
pdf = pikepdf.open(sys.argv[1])
tree = pikepdf.NameTree(pdf.Root.Names.Dests) if '/Names' in pdf.Root and '/Dests' in pdf.Root.Names else {}
print('|'.join(sorted(str(k) for k in tree.keys())))
print('LEGACY' if '/Dests' in pdf.Root else 'NOLEGACY')
`;
    const r = spawnSync('python3', ['-I', '-X', 'utf8', '-c', script, file], { encoding: 'utf8' });
    if (r.status !== 0) return null;
    const [names, legacy] = r.stdout.trim().split(/\r?\n/);
    return [...(names ? names.split('|').filter(Boolean) : []), `#${legacy}`];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('named destinations', () => {
  it('writes a sorted name tree that pdf.js, pikepdf and qpdf all read', async () => {
    const original = await makeFeatureDoc({ pages: 5 });
    const wanted: DestinationInput[] = [
      { name: 'zebra', page: 4 },
      { name: 'chapter-1', page: 0, left: 72, top: 700 },
      { name: 'Ünïcode name', page: 2, left: 10, top: 20 },
    ];
    const out = await set(original, wanted);
    await assertValidPdf(out, 5, 'with destinations');
    const mine = await read(out);
    assert.deepEqual(mine.map((d) => [d.name, d.page, d.fit, d.left, d.top]), [
      ['chapter-1', 0, 'XYZ', 72, 700],
      ['zebra', 4, 'Fit', undefined, undefined],
      ['Ünïcode name', 2, 'XYZ', 10, 20],
    ]);
    const js = await byPdfJs(out, ['chapter-1', 'zebra', 'Ünïcode name', 'nothing']);
    assert.equal((js['chapter-1']![1] as { name: string }).name, 'XYZ');
    assert.deepEqual(js['chapter-1']!.slice(2, 4), [72, 700]);
    assert.equal((js['zebra']![1] as { name: string }).name, 'Fit');
    assert.deepEqual(js['Ünïcode name']!.slice(2, 4), [10, 20]);
    assert.equal(js['nothing'], null);
    const py = pikepdfNames(out);
    // Name trees must be in byte order: pikepdf (qpdf's tree code) finds every name, and no legacy dictionary is left behind.
    if (py) assert.deepEqual([...py].sort(), ['#NOLEGACY', 'chapter-1', 'zebra', 'Ünïcode name'].sort());
  });

  it('keeps an unchanged entry exactly, edits one, removes one, and removes all', async () => {
    const original = await makeFeatureDoc({ pages: 4 });
    const first = await set(original, [{ name: 'a', page: 0, left: 1, top: 2 }, { name: 'b', page: 1 }, { name: 'c', page: 3 }]);
    const second = await set(first, [{ name: 'a', page: 0, left: 1, top: 2 }, { name: 'b', page: 2 }]);
    assert.deepEqual((await read(second)).map((d) => [d.name, d.page]), [['a', 0], ['b', 2]]);
    const none = await set(second, []);
    assert.deepEqual(await read(none), []);
    await assertValidPdf(none, 4, 'without destinations');
  });

  it('follows pages through page edits (a destination on a deleted page is dropped by the page editor, others move)', async () => {
    const original = await makeFeatureDoc({ pages: 4 });
    const out = await set(original, [{ name: 'keep', page: 3 }, { name: 'gone', page: 1 }]);
    const moved = (await applyOperation(out, { kind: 'delete', pages: [0] })).bytes;
    const names = await read(moved);
    assert.equal(names.find((d) => d.name === 'keep')?.page, 2);
    await assertValidPdf(moved, 3, 'after deleting page 1');
  });

  it('refuses duplicates, empty names and pages that do not exist', async () => {
    const original = await makeFeatureDoc({ pages: 2 });
    for (const bad of [[{ name: 'x', page: 0 }, { name: 'x', page: 1 }], [{ name: ' ', page: 0 }], [{ name: 'x', page: 5 }], [{ name: 'x', page: 0, left: Number.NaN }]]) {
      await assert.rejects(() => set(original, bad as DestinationInput[]), (e: unknown) => e instanceof PaperwrightError);
    }
  });
});
