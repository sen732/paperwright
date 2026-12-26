/**
 * Electron main process entry point.
 *
 * VERIFICATION STATUS: this file is the thin Electron-specific wiring around
 * the tested, Electron-free modules in this directory. It could not be
 * compiled or run in the development workspace (the `electron` package is not
 * installed there and cannot be fetched offline), so it is "implemented but
 * unverified". See docs/STATUS.md.
 */

import { app, BrowserWindow, Menu, dialog, ipcMain, protocol, session } from 'electron';
import fs from 'node:fs/promises';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALL_IPC_CHANNELS, LAUNCH_FILES_WAITING } from '../shared/ipc';
import { createIpcHandlers } from './ipc-handlers';
import { LaunchFiles, pdfPathsFromArguments } from './launch-files';
import { commitFile } from './save/file-committer';
import { createProcessLauncher } from './save/helper-client';
import { createHelperProvider } from './save/helper-provider';
import { buildWebPreferences } from './window-config';
import { createUserData, type UserData } from './userdata/handlers';
import {
  APP_ENTRY_URL,
  APP_SCHEME,
  isAllowedNavigation,
  mimeTypeFor,
  resolveAppAsset,
  securityHeaders,
} from './security';

const here = path.dirname(fileURLToPath(import.meta.url));
const rendererRoot = path.join(here, '..', 'renderer');
const preloadPath = path.join(here, '..', 'preload', 'preload.cjs');

// Must run before the app is ready.
protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true },
  },
]);

function registerAppProtocol(): void {
  protocol.handle(APP_SCHEME, async (request) => {
    const file = resolveAppAsset(rendererRoot, request.url);
    if (!file) return new Response('Not found', { status: 404, headers: securityHeaders() });
    try {
      const body = await fs.readFile(file);
      return new Response(body, {
        status: 200,
        headers: { ...securityHeaders(), 'content-type': mimeTypeFor(file) },
      });
    } catch {
      return new Response('Not found', { status: 404, headers: securityHeaders() });
    }
  });
}

/** PDFs opened from Windows (double-click, "Open with") that the page has not taken yet. */
const launchFiles = new LaunchFiles();

let dirtyCount = 0;
let userData: UserData | undefined;

function registerIpc(): void {
  // The helper is looked up again whenever it was not usable (or its file changed), so building it while Paperwright is
  // running takes effect on the next save without a restart.
  const helperProvider = createHelperProvider({
    platform: process.platform,
    env: process.env,
    searchDirs: [path.join(process.resourcesPath ?? '', 'native'), path.join(here, '..', 'native')],
    fs: {
      isFile: (candidate) => {
        try {
          return statSync(candidate).isFile();
        } catch {
          return false;
        }
      },
      readFile: (candidate) => {
        try {
          return readFileSync(candidate);
        } catch {
          return undefined;
        }
      },
      signature: (candidate) => {
        try {
          const s = statSync(candidate);
          return { size: s.size, mtimeMs: s.mtimeMs };
        } catch {
          return undefined;
        }
      },
    },
  });
  userData = createUserData(app.getPath('userData'));
  // Leftovers of interrupted writes from an earlier run are removed; complete recovery copies are kept for the reader to decide.
  void userData.recovery.sweep().catch(() => undefined);
  const handlers = createIpcHandlers({
    userData,
    takeLaunchFiles: () => launchFiles.take(),
    onDirtyCount: (count) => {
      dirtyCount = count;
    },
    commit: (target, bytes, options) => {
      const helper = helperProvider.current();
      const launcher = helper.state === 'ready' ? createProcessLauncher(helper.path) : undefined;
      const helperProblem = helper.state === 'missing' || helper.state === 'invalid' ? helper.message : undefined;
      return commitFile(target, bytes, { platform: process.platform, launcher, helperProblem }, options);
    },
    dialog: {
      showSaveDialog: (options) => {
        const parent = BrowserWindow.getFocusedWindow();
        return parent ? dialog.showSaveDialog(parent, options) : dialog.showSaveDialog(options);
      },
      showOpenDialog: (options) => {
        const parent = BrowserWindow.getFocusedWindow();
        return parent ? dialog.showOpenDialog(parent, options) : dialog.showOpenDialog(options);
      },
    },
  });
  for (const channel of ALL_IPC_CHANNELS) {
    const handler = handlers[channel as keyof typeof handlers];
    ipcMain.handle(channel, (event, ...args) => handler(event, ...args));
  }
}

function hardenWebContents(): void {
  app.on('web-contents-created', (_event, contents) => {
    contents.on('will-navigate', (event, url) => {
      if (!isAllowedNavigation(url)) event.preventDefault();
    });
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-attach-webview', (event) => event.preventDefault());
  });
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) =>
    callback(false),
  );
  session.defaultSession.setPermissionCheckHandler(() => false);
  // Electron otherwise fetches a spelling dictionary from a Google server at every first start, even though no page uses the spelling
  // checker (`spellcheck: false` in the window preferences does not stop it). Paperwright makes no network requests.
  session.defaultSession.setSpellCheckerEnabled(false);
  session.defaultSession.setSpellCheckerLanguages([]);
}

function createWindow(): void {
  const window = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 800,
    minHeight: 560,
    show: false,
    backgroundColor: '#1e2024',
    title: 'Paperwright',
    // Security-critical; defined and unit-tested in ./window-config (do not inline).
    webPreferences: buildWebPreferences(preloadPath),
  });
  window.once('ready-to-show', () => window.show());
  let confirmedClose = false;
  window.on('close', (event) => {
    if (confirmedClose) return;
    if (dirtyCount === 0) {
      // Nothing is unsaved, so no recovery copy of this run is needed.
      userData?.recovery.discardMineSync();
      return;
    }
    event.preventDefault();
    const choice = dialog.showMessageBoxSync(window, {
      type: 'warning',
      buttons: ['Cancel', 'Close and keep a recoverable copy', 'Discard changes and close'],
      defaultId: 0,
      cancelId: 0,
      title: 'Unsaved changes',
      message: dirtyCount === 1 ? 'A document has unsaved changes.' : `${dirtyCount} documents have unsaved changes.`,
      detail: 'A recoverable copy is offered the next time Paperwright starts (documents opened with a password are never copied). If you discard, the changes are lost.',
    });
    if (choice === 0) return;
    // Closing and keeping: the copies written so far stay, and the next run offers them.
    if (choice === 2) userData?.recovery.discardMineSync();
    confirmedClose = true;
    window.close();
  });
  void window.loadURL(APP_ENTRY_URL);
}

// The same name as the installer's shortcuts, so the task bar keeps one Paperwright button (and its icon) for both.
if (process.platform === 'win32') app.setAppUserModelId('Paperwright.Paperwright');

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  launchFiles.add(pdfPathsFromArguments(process.argv.slice(1), process.cwd()));
  app.on('second-instance', (_event, args, workingDirectory) => {
    const added = launchFiles.add(pdfPathsFromArguments(args.slice(1), workingDirectory));
    const [window] = BrowserWindow.getAllWindows();
    if (window) {
      if (added) window.webContents.send(LAUNCH_FILES_WAITING);
      if (window.isMinimized()) window.restore();
      window.focus();
    }
  });

  void app.whenReady().then(() => {
    // Keep clipboard shortcuts working but drop the default menu's page-zoom
    // accelerators, which would zoom the whole UI instead of the document.
    Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'editMenu' }]));
    hardenWebContents();
    registerAppProtocol();
    registerIpc();
    createWindow();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
