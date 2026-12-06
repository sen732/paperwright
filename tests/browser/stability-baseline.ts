/** Measurement script (not a test): node --import tsx tests/browser/stability-baseline.ts [pages] */
import { startHarness } from './harness';
import { button, openEditorApp, openOnDisk, pickThumb, useHarness, waitForThumbs, writeDoc } from './editor-app';
import { installProbe, resetProbe, stopProbe } from './stability-probe';
import { makeBookDoc } from '../support/book-fixtures';

const pages = Number(process.argv[2] ?? 60);
const h = await startHarness();
useHarness(h);
try {
  const { app, page, bridge } = await openEditorApp();
  const file = writeDoc('probe.pdf', await makeBookDoc({ pages }));
  await openOnDisk(page, bridge, [file], 1);
  await page.waitForFunction(() => document.querySelectorAll('.pw-page-host:not([hidden]) canvas').length > 0 && [...document.querySelectorAll('.pw-page-host:not([hidden]) canvas')].some((c) => (c as HTMLCanvasElement).width > 0));
  await page.waitForTimeout(1500);
  await installProbe(page);
  const rows: Array<Record<string, unknown>> = [];
  const run = async (label: string, act: () => Promise<void>): Promise<void> => {
    await resetProbe(page);
    const t0 = Date.now();
    await act();
    await page.waitForTimeout(1200);
    const r = await stopProbe(page);
    if (process.env.PW_TIMING) console.log(label, JSON.stringify(await page.evaluate(() => { const t = (window as any).__pwT ?? []; (window as any).__pwT = []; return t; })));
    rows.push({ op: label, ms: Date.now() - t0, ...r });
  };
  await pickThumb(page, 3);
  await run('rotate', async () => { await button(page, 'Rotate ⟳').click(); });
  await run('duplicate', async () => { await button(page, 'Duplicate').click(); });
  await run('delete', async () => { await button(page, 'Delete').click(); });
  await run('undo', async () => { await button(page, 'Undo').click(); });
  await run('redo', async () => { await button(page, 'Redo').click(); });
  console.table(rows.map((r) => ({ op: r.op, frames: r.frames, blankPage: r.blankPageFrames, blankThumb: r.blankThumbFrames, emptyText: r.emptyTextFrames, hostsRebuilt: Number(r.viewerHostsCreated) + Number(r.thumbHostsCreated), pagesCreated: r.pageElementsCreated, thumbsCreated: r.thumbElementsCreated, anchorChanges: r.anchorChanges, focusLost: r.focusLost, longestFrameMs: r.longestFrameMs })));
  await app.close();
} finally {
  await h.close();
}
