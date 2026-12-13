/**
 * In-page frame sampler for visual-stability tests. Installed with installProbe(); it records, on every
 * animation frame, what a user would be able to SEE going wrong while an edit is applied:
 *  - visible pages (and thumbnails) whose canvas is empty,
 *  - visible pages whose text layer is empty,
 *  - viewer / thumbnail hosts that were created or removed (a rebuild),
 *  - scroll position jumps, and the focused element.
 * The counters are plain data so a test can assert on them and a measurement script can print them.
 */

import type { Page } from 'playwright';

export interface ProbeReport {
  frames: number;
  /** Frames in which at least one on-screen page had no bitmap (a white flash). */
  blankPageFrames: number;
  /** Frames in which at least one on-screen thumbnail had no bitmap. */
  blankThumbFrames: number;
  /** Frames in which an on-screen page that had text had an empty text layer. */
  emptyTextFrames: number;
  /** Viewer hosts (`.pw-page-host`) added after the probe was reset: a rebuilt viewer. */
  viewerHostsCreated: number;
  thumbHostsCreated: number;
  /** `.pw-page` elements created after the reset (pages rebuilt from scratch). */
  pageElementsCreated: number;
  thumbElementsCreated: number;
  /** Which page and thumbnail elements were created after the reset, and when (ms after reset): "page 4 @312ms". */
  createdLog: string[];
  /** Whether every on-screen page and thumbnail already had a drawing when the probe was reset (late work from an earlier step is a different cause from a rebuild). */
  idleAtReset: boolean;
  /** What the first blank page looked like (for diagnosing a failure). */
  firstBlank: string;
  /** Largest scrollTop change between two frames (px). */
  maxScrollJump: number;
  /** Final scrollTop of the visible viewer. */
  scrollTop: number;
  /** Times the page under the reading line (30% down the viewport) changed between two frames. */
  anchorChanges: number;
  /** Page under the reading line in the last frame. */
  anchorPage: number;
  focusLost: boolean;
  /** Longest gap between two animation frames (ms): main-thread blocking as the user feels it. */
  longestFrameMs: number;
}

declare global {
  interface Window {
    __pwProbe?: { reset(): void; stop(): ProbeReport };
  }
}

export async function installProbe(page: Page): Promise<void> {
  // tsx wraps named functions with a __name helper that does not exist inside the page.
  await page.evaluate('window.__name = (f) => f');
  await page.evaluate(() => {
    const state = {
      running: false,
      frames: 0,
      blankPage: 0,
      blankThumb: 0,
      emptyText: 0,
      hosts: 0,
      thumbHosts: 0,
      pages: 0,
      thumbs: 0,
      maxJump: 0,
      anchorChanges: 0,
      anchorPage: 0,
      lastScroll: -1,
      lastFrame: 0,
      longest: 0,
      focus: null as Element | null,
      focusLost: false,
      raf: 0,
      firstBlank: '',
      log: [] as string[],
      startedAt: 0,
      idleAtReset: true,
    };
    const visibleHost = (cls: string): HTMLElement | null => document.querySelector(`${cls}:not([hidden])`);
    const onScreen = (el: Element, within: Element): boolean => {
      const a = el.getBoundingClientRect();
      const b = within.getBoundingClientRect();
      return a.bottom > b.top + 1 && a.top < b.bottom - 1 && a.right > b.left && a.left < b.right;
    };
    const observer = new MutationObserver((records) => {
      if (!state.running) return;
      for (const r of records) {
        r.addedNodes.forEach((n) => {
          if (!(n instanceof HTMLElement)) return;
          // Moving an existing element is not creating one: elements are tagged the first time they are seen.
          const count = (selector: string): number => {
            let fresh = 0;
            for (const el of [n, ...n.querySelectorAll<HTMLElement>(selector)]) {
              if (!(el instanceof HTMLElement) || !el.matches(selector) || el.dataset.pwSeen) continue;
              el.dataset.pwSeen = '1';
              fresh++;
            }
            return fresh;
          };
          state.hosts += count('.pw-page-host');
          state.thumbHosts += count('.pw-thumb-host');
          const before = state.pages + state.thumbs;
          state.pages += count('.pw-page');
          state.thumbs += count('.pw-thumb');
          if (state.pages + state.thumbs > before) {
            const what = n.classList.contains('pw-thumb') ? 'thumb' : 'page';
            state.log.push(`${what} ${n.dataset.page ?? n.dataset.index ?? '?'} @${Math.round(performance.now() - state.startedAt)}ms frame ${state.frames}`);
          }
        });
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    const tick = (now: number): void => {
      if (!state.running) return;
      state.frames++;
      if (state.lastFrame) state.longest = Math.max(state.longest, now - state.lastFrame);
      state.lastFrame = now;
      const host = visibleHost('.pw-page-host');
      const scroller = host?.querySelector<HTMLElement>('.pw-scroller') ?? null;
      if (scroller) {
        if (state.lastScroll >= 0) state.maxJump = Math.max(state.maxJump, Math.abs(scroller.scrollTop - state.lastScroll));
        state.lastScroll = scroller.scrollTop;
        const line = scroller.getBoundingClientRect().top + scroller.clientHeight * 0.3;
        let under = 0;
        host?.querySelectorAll<HTMLElement>('.pw-page').forEach((p) => {
          const r = p.getBoundingClientRect();
          if (r.top <= line && r.bottom >= line) under = Number(p.dataset.page);
        });
        if (under && state.anchorPage && under !== state.anchorPage) state.anchorChanges++;
        if (under) state.anchorPage = under;
        let blank = false;
        let noText = false;
        host?.querySelectorAll<HTMLElement>('.pw-page').forEach((p) => {
          if (!onScreen(p, scroller)) return;
          const canvas = p.querySelector('canvas');
          if (!canvas || canvas.width === 0) {
            blank = true;
            if (!state.firstBlank) state.firstBlank = `frame ${state.frames}: page ${p.dataset.page} top=${Math.round(p.getBoundingClientRect().top)} scroller=${Math.round(scroller.getBoundingClientRect().top)}..${Math.round(scroller.getBoundingClientRect().bottom)} scrollTop=${Math.round(scroller.scrollTop)} h=${p.style.height}`;
          }
          const layer = p.querySelector('.textLayer');
          if (layer && layer.childElementCount === 0 && p.dataset.hadText === 'true') noText = true;
          if (layer && layer.childElementCount > 0) p.dataset.hadText = 'true';
        });
        if (blank) state.blankPage++;
        if (noText) state.emptyText++;
      }
      const thumbHost = visibleHost('.pw-thumb-host');
      const thumbScroller = thumbHost?.querySelector<HTMLElement>('.pw-thumbs') ?? null;
      if (thumbScroller) {
        let blank = false;
        thumbHost?.querySelectorAll<HTMLElement>('.pw-thumb').forEach((t) => {
          if (!onScreen(t, thumbScroller)) return;
          const canvas = t.querySelector('canvas');
          if (!canvas || canvas.width === 0) blank = true;
        });
        if (blank) state.blankThumb++;
      }
      if (state.focus && !document.contains(state.focus)) state.focusLost = true;
      state.raf = requestAnimationFrame(tick);
    };
    window.__pwProbe = {
      reset() {
        cancelAnimationFrame(state.raf);
        const idle = (cls: string, item: string): boolean => {
          const host = visibleHost(cls);
          if (!host) return true;
          return [...host.querySelectorAll<HTMLElement>(item)].every((el) => {
            const c = el.querySelector('canvas');
            return !!c && c.width > 0;
          });
        };
        document.querySelectorAll<HTMLElement>('.pw-page-host, .pw-thumb-host, .pw-page, .pw-thumb').forEach((el) => {
          el.dataset.pwSeen = '1';
        });
        state.startedAt = performance.now();
        state.idleAtReset = idle('.pw-page-host', '.pw-page') && idle('.pw-thumb-host', '.pw-thumb');
        Object.assign(state, { firstBlank: '', log: [], running: true, frames: 0, blankPage: 0, blankThumb: 0, emptyText: 0, hosts: 0, thumbHosts: 0, pages: 0, thumbs: 0, maxJump: 0, anchorChanges: 0, anchorPage: 0, lastScroll: -1, lastFrame: 0, longest: 0, focusLost: false, focus: document.activeElement });
        // Pages that are blank because they have never been drawn yet are not a flash: only count once the view was complete.
        state.raf = requestAnimationFrame(tick);
      },
      stop() {
        state.running = false;
        cancelAnimationFrame(state.raf);
        const scroller = visibleHost('.pw-page-host')?.querySelector<HTMLElement>('.pw-scroller');
        return {
          frames: state.frames,
          blankPageFrames: state.blankPage,
          firstBlank: state.firstBlank,
          createdLog: state.log,
          idleAtReset: state.idleAtReset,
          blankThumbFrames: state.blankThumb,
          emptyTextFrames: state.emptyText,
          viewerHostsCreated: state.hosts,
          thumbHostsCreated: state.thumbHosts,
          pageElementsCreated: state.pages,
          thumbElementsCreated: state.thumbs,
          maxScrollJump: state.maxJump,
          scrollTop: scroller?.scrollTop ?? 0,
          anchorChanges: state.anchorChanges,
          anchorPage: state.anchorPage,
          focusLost: state.focusLost,
          longestFrameMs: Math.round(state.longest),
        };
      },
    };
  });
}

/**
 * Starts measuring. First waits (up to 10 s) until every page and thumbnail on screen has been drawn: a page that has never
 * been drawn yet is not a flash (on a slower machine the page just scrolled to may still be rendering when the test starts).
 * If they are not all drawn by then, measuring starts anyway and the blank frames are counted.
 */
export async function resetProbe(page: Page): Promise<void> {
  await page
    .waitForFunction(
      () => {
        const drawn = (hostSel: string, itemSel: string, scrollSel: string): boolean => {
          const host = [...document.querySelectorAll<HTMLElement>(hostSel)].find((h) => !h.hidden);
          const scroller = host?.querySelector<HTMLElement>(scrollSel);
          if (!host || !scroller) return true;
          const b = scroller.getBoundingClientRect();
          return [...host.querySelectorAll<HTMLElement>(itemSel)].every((el) => {
            const a = el.getBoundingClientRect();
            const visible = a.bottom > b.top + 1 && a.top < b.bottom - 1 && a.right > b.left && a.left < b.right;
            const c = el.querySelector('canvas');
            return !visible || (!!c && c.width > 0);
          });
        };
        return drawn('.pw-page-host', '.pw-page', '.pw-scroller') && drawn('.pw-thumb-host', '.pw-thumb', '.pw-thumbs');
      },
      undefined,
      { timeout: 10_000 },
    )
    .catch(() => undefined);
  await page.evaluate(() => window.__pwProbe?.reset());
}
export const stopProbe = (page: Page): Promise<ProbeReport> => page.evaluate(() => window.__pwProbe?.stop() as ProbeReport);
