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
import { IPC_CHANNELS, isConvertResponse, isConvertStatus, isPickedConvertFiles, isOcrResponse, isOcrStatus, isExportPartsResult, isPickedDataFile, isExportResult, isOpenPdfFilesResult, isPickedPdf, isSaveResult, type PaperwrightApi } from '../shared/ipc';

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
};

contextBridge.exposeInMainWorld('paperwright', api);
