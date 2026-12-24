/**
 * Toolbar commands for tests. The toolbars stay one row high and move what does not fit into a "More…" panel; a command found
 * there is reached the way a person reaches it, by opening "More…" first. Every other use of the locator is unchanged.
 */
import type { Locator, Page } from 'playwright';

const ACTIONS = new Set(['click', 'dblclick', 'focus', 'press', 'hover', 'check', 'uncheck', 'setChecked', 'selectOption', 'fill', 'tap', 'isDisabled', 'isEnabled', 'isChecked', 'getAttribute', 'textContent', 'innerText', 'inputValue']);

export async function revealInToolbar(page: Page, loc: Locator): Promise<void> {
  // A control in a closed panel is hidden, so a role locator does not find it at all until the panel is open. Look in each
  // closed "More…" panel in turn, and close again any panel that does not hold it.
  const end = Date.now() + 10_000;
  for (;;) {
    if ((await loc.count()) > 0 && (await loc.first().isVisible())) return;
    const closed = page.locator('.pw-more-button[aria-expanded="false"]');
    const n = await closed.count();
    for (let i = 0; i < n; i++) {
      const more = page.locator('.pw-more-button').nth(i);
      if ((await more.getAttribute('aria-expanded')) !== 'false') continue;
      await more.click();
      if ((await loc.count()) > 0 && (await loc.first().isVisible())) return;
      await more.click();
    }
    if (Date.now() > end) return;
    await page.waitForTimeout(100);
  }
}

/** The locator, but clicking (or focusing, typing into...) it first opens the "More…" panel when the control is in there. */
export function toolbarControl(page: Page, loc: Locator): Locator {
  return new Proxy(loc, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof prop === 'string' && ACTIONS.has(prop) && typeof value === 'function') {
        return async (...args: unknown[]) => {
          await revealInToolbar(page, target);
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      if (prop === 'waitFor' && typeof value === 'function') {
        // waiting for a control to appear means it can appear in the panel too; waiting for one to go away changes nothing
        return async (...args: unknown[]) => {
          const state = (args[0] as { state?: string } | undefined)?.state;
          if (state === undefined || state === 'visible' || state === 'attached') await revealInToolbar(page, target);
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
