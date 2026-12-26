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
import { IPC_CHANNELS, LAUNCH_FILES_WAITING, isLaunchFiles, isConvertResponse, isConvertStatus, isPickedConvertFiles, isOcrResponse, isOcrStatus, isExportPartsResult, isPickedDataFile, isExportResult, isOpenPdfFilesResult, isPickedPdf, isSaveResult, isPreferences, isRecentList, isRecoverableList, isRecoveredFile, isPdfFileResult, isPrintResult, isInstalledFontList, type PaperwrightApi } from '../shared/ipc';

const api: PaperwrightApi = {
  async openPdfFiles() {
    const result: unknown = await ipcRenderer.invoke(IPC_CHANNELS.openPdfFiles);
    if (!isOpenPdfFilesResult(result)) {
      throw new Error('The main process returned an invalid response.');
    }
    return result;
  },
  async pickPdfFile() {
    const result: unknown = await ipcRenderer.invoke(IPC_CHANNELS.pickPdfFile);
    if (!isPickedPdf(result)) throw new Error('The main process returned an invalid response.');
    return result;
  },
  async pickPdfFiles() {
    const result: unknown = await ipcRenderer.invoke(IPC_CHANNELS.pickPdfFiles);
    if (!isOpenPdfFilesResult(result)) throw new Error('The main process returned an invalid response.');
    return result;
  },
  async pickDataFile() {
    const result: unknown = await ipcRenderer.invoke(IPC_CHANNELS.pickDataFile);
    if (!isPickedDataFile(result)) throw new Error('The main process returned an invalid response.');
    return result;
  },
  async pickConvertFiles() {
    const result: unknown = await ipcRenderer.invoke(IPC_CHANNELS.pickConvertFiles);
    if (!isPickedConvertFiles(result)) throw new Error('The main process returned an invalid response.');
    return result;
  },
  async exportFile(bytes, suggestedName) {
    const result: unknown = await ipcRenderer.invoke(IPC_CHANNELS.exportFile, bytes, suggestedName);
    if (!isExportPartsResult(result)) throw new Error('The main process returned an invalid response.');
    return result;
  },
  async ocrStatus() {
    const result: unknown = await ipcRenderer.invoke(IPC_CHANNELS.ocrStatus);
    if (!isOcrStatus(result)) throw new Error('The main process returned an invalid response.');
    return result;
  },
  async ocrRecognize(request) {
    const result: unknown = await ipcRenderer.invoke(IPC_CHANNELS.ocrRecognize, request);
    if (!isOcrResponse(result)) throw new Error('The main process returned an invalid response.');
    return result;
  },
  async ocrCancel(id) {
    await ipcRenderer.invoke(IPC_CHANNELS.ocrCancel, id);
  },
  async convertStatus() {
    const result: unknown = await ipcRenderer.invoke(IPC_CHANNELS.convertStatus);
    if (!isConvertStatus(result)) throw new Error('The main process returned an invalid response.');
    return result;
  },
  async convertOffice(request) {
    const result: unknown = await ipcRenderer.invoke(IPC_CHANNELS.convertOffice, request);
    if (!isConvertResponse(result)) throw new Error('The main process returned an invalid response.');
    return result;
  },
  async convertCancel(id) {
    await ipcRenderer.invoke(IPC_CHANNELS.convertCancel, id);
  },
  async exportFiles(items, title) {
    const result: unknown = await ipcRenderer.invoke(IPC_CHANNELS.exportFiles, items, title);
    if (!isExportPartsResult(result)) throw new Error('The main process returned an invalid response.');
    return result;
  },
  async exportMoreFiles(folderToken, items) {
    const result: unknown = await ipcRenderer.invoke(IPC_CHANNELS.exportMoreFiles, folderToken, items);
    if (!isExportPartsResult(result)) throw new Error('The main process returned an invalid response.');
    return result;
  },
  async saveFile(fileId, bytes, options) {
    const result: unknown = await ipcRenderer.invoke(IPC_CHANNELS.saveFile, fileId, bytes, ...(options ? [options] : []));
    if (!isSaveResult(result)) throw new Error('The main process returned an invalid response.');
    return result;
  },
  async saveFileAs(fileId, bytes, options) {
    const result: unknown = await ipcRenderer.invoke(IPC_CHANNELS.saveFileAs, fileId, bytes, ...(options ? [options] : []));
    if (!isSaveResult(result)) throw new Error('The main process returned an invalid response.');
    return result;
  },
  async exportPdf(bytes, suggestedName) {
    const result: unknown = await ipcRenderer.invoke(IPC_CHANNELS.exportPdf, bytes, suggestedName);
    if (!isExportResult(result)) throw new Error('The main process returned an invalid response.');
    return result;
  },
  async exportPdfParts(parts, baseName) {
    const result: unknown = await ipcRenderer.invoke(IPC_CHANNELS.exportPdfParts, parts, baseName);
    if (!isExportPartsResult(result)) throw new Error('The main process returned an invalid response.');
    return result;
  },
  async reportDirtyCount(count) {
    await ipcRenderer.invoke(IPC_CHANNELS.reportDirtyCount, count);
  },
  async closeFile(fileId) {
    await ipcRenderer.invoke(IPC_CHANNELS.closeFile, fileId);
  },
  async getPreferences() {
    const r: unknown = await ipcRenderer.invoke(IPC_CHANNELS.getPreferences);
    if (!isPreferences(r)) throw new Error('The main process returned an invalid response.');
    return r;
  },
  async setPreferences(patch) {
    const r: unknown = await ipcRenderer.invoke(IPC_CHANNELS.setPreferences, patch);
    if (!isPreferences(r)) throw new Error('The main process returned an invalid response.');
    return r;
  },
  async listRecent() {
    const r: unknown = await ipcRenderer.invoke(IPC_CHANNELS.listRecent);
    if (!isRecentList(r)) throw new Error('The main process returned an invalid response.');
    return r;
  },
  async openRecent(id) {
    const r: unknown = await ipcRenderer.invoke(IPC_CHANNELS.openRecent, id);
    if (!isPdfFileResult(r)) throw new Error('The main process returned an invalid response.');
    return r;
  },
  async forgetRecent(id) {
    await ipcRenderer.invoke(IPC_CHANNELS.forgetRecent, id);
  },
  async locateRecent(id) {
    const r: unknown = await ipcRenderer.invoke(IPC_CHANNELS.locateRecent, id);
    if (!isPickedPdf(r)) throw new Error('The main process returned an invalid response.');
    return r;
  },
  async reportOpenDocuments(fileIds) {
    await ipcRenderer.invoke(IPC_CHANNELS.reportOpenDocuments, fileIds);
  },
  async restoreSession() {
    const r: unknown = await ipcRenderer.invoke(IPC_CHANNELS.restoreSession);
    if (!isOpenPdfFilesResult(r)) throw new Error('The main process returned an invalid response.');
    return r;
  },
  async takeLaunchFiles() {
    const r: unknown = await ipcRenderer.invoke(IPC_CHANNELS.takeLaunchFiles);
    if (!isLaunchFiles(r)) throw new Error('The main process returned an invalid response.');
    return r;
  },
  onLaunchFiles(listener) {
    // The page's function is called with nothing: the event object would hand it more than it needs.
    const heard = (): void => listener();
    ipcRenderer.on(LAUNCH_FILES_WAITING, heard);
    return () => ipcRenderer.removeListener(LAUNCH_FILES_WAITING, heard);
  },
  async recoveryWrite(info, bytes) {
    await ipcRenderer.invoke(IPC_CHANNELS.recoveryWrite, info, bytes);
  },
  async recoveryDiscard(key) {
    await ipcRenderer.invoke(IPC_CHANNELS.recoveryDiscard, key);
  },
  async recoveryList() {
    const r: unknown = await ipcRenderer.invoke(IPC_CHANNELS.recoveryList);
    if (!isRecoverableList(r)) throw new Error('The main process returned an invalid response.');
    return r;
  },
  async recoveryOpen(id) {
    const r: unknown = await ipcRenderer.invoke(IPC_CHANNELS.recoveryOpen, id);
    if (!isRecoveredFile(r)) throw new Error('The main process returned an invalid response.');
    return r;
  },
  async recoveryForget(id) {
    await ipcRenderer.invoke(IPC_CHANNELS.recoveryForget, id);
  },
  async print(request) {
    const r: unknown = await ipcRenderer.invoke(IPC_CHANNELS.print, request);
    if (!isPrintResult(r)) throw new Error('The main process returned an invalid response.');
    return r;
  },
  async listFonts() {
    const r: unknown = await ipcRenderer.invoke(IPC_CHANNELS.listFonts);
    if (!isInstalledFontList(r)) throw new Error('The main process returned an invalid response.');
    return r;
  },
  async readFont(id) {
    const r: unknown = await ipcRenderer.invoke(IPC_CHANNELS.readFont, id);
    if (r !== null && !(r instanceof Uint8Array)) throw new Error('The main process returned an invalid response.');
    return r;
  },
  async searchIndex(what, argument) {
    const r: unknown = await ipcRenderer.invoke(IPC_CHANNELS.searchIndex, what, argument);
    if (typeof r !== 'object') throw new Error('The main process returned an invalid response.');
    return r as never;
  },
};

contextBridge.exposeInMainWorld('paperwright', api);
