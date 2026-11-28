/**
 * Preload script: the only bridge between the sandboxed renderer and the main
 * process. It exposes one narrow function, never `ipcRenderer` itself, and
 * validates what comes back.
 *
 * VERIFICATION STATUS: implemented but unverified (needs Electron; see
 * docs/STATUS.md). Built as a single CommonJS bundle because sandboxed preload
 * scripts cannot load additional modules.
 */

import { contextBridge, ipcRenderer } from 'electron';
import { IPC_CHANNELS, isOpenPdfFilesResult, type PaperwrightApi } from '../shared/ipc';

const api: PaperwrightApi = {
  async openPdfFiles() {
    const result: unknown = await ipcRenderer.invoke(IPC_CHANNELS.openPdfFiles);
    if (!isOpenPdfFilesResult(result)) {
      throw new Error('The main process returned an invalid response.');
    }
    return result;
  },
};

contextBridge.exposeInMainWorld('paperwright', api);
