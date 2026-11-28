/**
 * Security-critical BrowserWindow web preferences, kept free of any Electron import so the exact
 * values can be unit-tested without Electron.
 *
 * Type safety comes from the use site: main.ts passes the result straight to `new BrowserWindow`,
 * so `tsc -p tsconfig.electron.json` checks every property against Electron's official
 * `WebPreferences` type. No hand-written copy of that type exists here.
 *
 * Do not inline these values in main.ts. tests/unit/window-config.test.ts fails if main.ts stops
 * using this function.
 */
export function buildWebPreferences(preloadPath: string) {
  return {
    preload: preloadPath,
    // The page runs in its own JavaScript world; the preload bridge is the only way in.
    contextIsolation: true,
    // No Node.js in the page.
    nodeIntegration: false,
    // OS-level renderer sandbox. The preload must therefore be a single bundled CommonJS file.
    sandbox: true,
    webSecurity: true,
    allowRunningInsecureContent: false,
    webviewTag: false,
    spellcheck: false,
  } as const;
}

/** The security flags that must never change without a deliberate, reviewed decision. */
export const REQUIRED_SECURITY_FLAGS = {
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: true,
  webSecurity: true,
  allowRunningInsecureContent: false,
  webviewTag: false,
} as const;
