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
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALL_IPC_CHANNELS } from '../shared/ipc';
import { createIpcHandlers } from './ipc-handlers';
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

function registerIpc(): void {
  const handlers = createIpcHandlers({
    dialog: {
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
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      spellcheck: false,
    },
  });
  window.once('ready-to-show', () => window.show());
  void window.loadURL(APP_ENTRY_URL);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const [window] = BrowserWindow.getAllWindows();
    if (window) {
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
