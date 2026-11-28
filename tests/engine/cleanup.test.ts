import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import v8 from 'node:v8';
import vm from 'node:vm';
import { createNodeCanvas, createNodePdfEngine } from '../../src/engine/node/node-engine';
import { renderPage } from '../../src/engine/render/page-renderer';
import { PaperwrightError } from '../../src/shared/errors';
import { makeImagePdf, makeMultiPagePdf } from '../support/fixtures';

const engine = createNodePdfEngine();

const isCode =
  (code: string) =>
  (e: unknown): boolean =>
    e instanceof PaperwrightError && e.code === code;

describe('session lifecycle', () => {
  it('destroy() is idempotent and marks the session destroyed', async () => {
    const session = await engine.open(await makeMultiPagePdf(2));
    assert.equal(session.isDestroyed, false);
    await session.destroy();
    assert.equal(session.isDestroyed, true);
    await session.destroy();
    await session.destroy();
  });

  it('every accessor fails with document-destroyed after destroy()', async () => {
    const session = await engine.open(await makeMultiPagePdf(2));
    await session.destroy();
    await assert.rejects(session.getPage(1), isCode('document-destroyed'));
    await assert.rejects(session.getPageGeometry(1), isCode('document-destroyed'));
    await assert.rejects(session.getAllPageGeometries(), isCode('document-destroyed'));
    await assert.rejects(session.getText(1), isCode('document-destroyed'));
    await assert.rejects(session.getInfo(), isCode('document-destroyed'));
    assert.throws(() => session.proxy, isCode('document-destroyed'));
  });

  it('runs registered disposers exactly once, survives a throwing disposer, and honours unregister', async () => {
    const session = await engine.open(await makeMultiPagePdf(1));
    const calls: string[] = [];
    session.onDestroy(() => calls.push('a'));
    session.onDestroy(() => {
      throw new Error('disposer failure');
    });
    session.onDestroy(() => calls.push('b'));
    const unregister = session.onDestroy(() => calls.push('never'));
    unregister();
    await session.destroy();
    await session.destroy();
    assert.deepEqual(calls, ['a', 'b']);
  });

  it('closing a document mid-render cancels the render without leaving a stuck task', async () => {
    const session = await engine.open(await makeImagePdf());
    const page = await session.getPage(1);
    const canvas = createNodeCanvas(session);
    const handle = renderPage(page, { scale: 4, viewRotation: 0, canvas });
    const outcome = handle.promise.then(
      () => 'completed',
      (e: unknown) => (e instanceof PaperwrightError ? e.code : 'other'),
    );
    await session.destroy();
    const result = await Promise.race([
      outcome,
      new Promise<string>((resolve) => setTimeout(() => resolve('hung'), 10_000)),
    ]);
    assert.notEqual(result, 'hung', 'render promise settles after destroy');
    assert.notEqual(result, 'other', 'any failure is classified');
  });
});

describe('repeated open/render/close cycles', () => {
  it('does not accumulate unbounded memory (coarse bound, not a leak proof)', async () => {
    v8.setFlagsFromString('--expose-gc');
    const gc = vm.runInNewContext('gc') as () => void;
    const bytes = await makeImagePdf();

    const cycle = async (): Promise<void> => {
      const session = await engine.open(bytes);
      const page = await session.getPage(1);
      const canvas = createNodeCanvas(session);
      await renderPage(page, { scale: 1, viewRotation: 0, canvas }).promise;
      await session.getText(1);
      await session.destroy();
    };

    for (let i = 0; i < 5; i++) await cycle(); // warm up caches and JIT
    gc();
    const baseline = process.memoryUsage().heapUsed;
    for (let i = 0; i < 60; i++) await cycle();
    gc();
    await new Promise((resolve) => setTimeout(resolve, 50));
    gc();
    const growthMb = (process.memoryUsage().heapUsed - baseline) / (1024 * 1024);
    assert.ok(growthMb < 40, `JS heap grew by ${growthMb.toFixed(1)} MB over 60 cycles`);
  });
});
