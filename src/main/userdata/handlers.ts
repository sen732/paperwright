/**
 * IPC handlers for preferences, recent documents, session restoration and recovery copies. Kept apart from the file
 * handlers; they are given the pieces they share (the registry, the function that opens one path).
 */

import path from 'node:path';
import os from 'node:os';
import { makeError } from '../../shared/errors';
import {
  IPC_CHANNELS,
  validateIdArg,
  validateOpenPdfFilesArgs,
  validateOptionalIdArg,
  validatePreferencesPatchArgs,
  validateFileIdListArgs,
  validateRecoveryKeyArgs,
  validateRecoveryWriteArgs,
  type OpenPdfFilesResult,
  type PdfFileResult,
  type PickedPdf,
  type RecoveredFile,
  type RecoverableDocument,
  type RecentDocument,
} from '../../shared/ipc';
import type { Preferences } from '../../shared/preferences';
import type { DocumentRegistry } from '../documents';
import { isTrustedSender } from '../security';
import { PreferencesStore } from './preferences-store';
import { RecentStore } from './recent-store';
import { RecoveryStore } from './recovery-store';
import { SearchIndex } from './search-index';

export interface UserData {
  preferences: PreferencesStore;
  recent: RecentStore;
  recovery: RecoveryStore;
  searchIndex: SearchIndex;
}

export function createUserData(dir: string, instance?: string): UserData {
  return { preferences: new PreferencesStore(dir), recent: new RecentStore(dir), recovery: new RecoveryStore(dir, instance), searchIndex: new SearchIndex(path.join(dir, 'search-index')) };
}

type Handler = (event: { senderFrame?: { url: string } | null }, ...args: unknown[]) => Promise<unknown>;

export type UserDataChannel =
  | typeof IPC_CHANNELS.getPreferences | typeof IPC_CHANNELS.setPreferences | typeof IPC_CHANNELS.listRecent | typeof IPC_CHANNELS.openRecent
  | typeof IPC_CHANNELS.forgetRecent | typeof IPC_CHANNELS.locateRecent | typeof IPC_CHANNELS.reportOpenDocuments | typeof IPC_CHANNELS.restoreSession
  | typeof IPC_CHANNELS.recoveryWrite | typeof IPC_CHANNELS.recoveryDiscard | typeof IPC_CHANNELS.recoveryList | typeof IPC_CHANNELS.recoveryOpen
  | typeof IPC_CHANNELS.recoveryForget;

export interface UserDataHandlerDeps {
  userData: UserData;
  registry: DocumentRegistry;
  /** Reads and registers one path, as the Open dialog does. */
  openOne(filePath: string): Promise<PdfFileResult>;
  pickOne(): Promise<string | undefined>;
  stat(filePath: string): Promise<{ size: number; mtimeMs?: number }>;
}

const GONE = 'This file is no longer where it was. It may have been moved, renamed or deleted.';

export function createUserDataHandlers(deps: UserDataHandlerDeps): Record<UserDataChannel, Handler> {
  const { userData, registry } = deps;
  const trusted = (event: { senderFrame?: { url: string } | null }): void => {
    if (!isTrustedSender(event.senderFrame?.url)) throw makeError('invalid-request');
  };
  const handlers: Record<UserDataChannel, Handler> = {
    [IPC_CHANNELS.getPreferences]: async (event, ...args): Promise<Preferences> => {
      trusted(event);
      if (!validateOpenPdfFilesArgs(args)) throw makeError('invalid-request');
      return userData.preferences.get();
    },
    [IPC_CHANNELS.setPreferences]: async (event, ...args): Promise<Preferences> => {
      trusted(event);
      if (!validatePreferencesPatchArgs(args)) throw makeError('invalid-request');
      return userData.preferences.update(args[0]);
    },
    [IPC_CHANNELS.listRecent]: async (event, ...args): Promise<RecentDocument[]> => {
      trusted(event);
      if (!validateOpenPdfFilesArgs(args)) throw makeError('invalid-request');
      return userData.recent.list();
    },
    [IPC_CHANNELS.openRecent]: async (event, ...args): Promise<PdfFileResult> => {
      trusted(event);
      if (!validateIdArg(args)) throw makeError('invalid-request');
      const p = await userData.recent.pathOf(args[0]);
      if (!p) return { ok: false, name: 'file', code: 'read-failed', message: 'That document is no longer in the list.' };
      try {
        await deps.stat(p);
      } catch {
        return { ok: false, name: path.basename(p), code: 'read-failed', message: GONE };
      }
      return deps.openOne(p);
    },
    [IPC_CHANNELS.forgetRecent]: async (event, ...args): Promise<void> => {
      trusted(event);
      if (!validateOptionalIdArg(args)) throw makeError('invalid-request');
      if (args[0] === null) await userData.recent.clear();
      else await userData.recent.remove(args[0]);
    },
    [IPC_CHANNELS.locateRecent]: async (event, ...args): Promise<PickedPdf> => {
      trusted(event);
      if (!validateIdArg(args)) throw makeError('invalid-request');
      const chosen = await deps.pickOne();
      if (!chosen) return { canceled: true };
      const file = await deps.openOne(chosen);
      if (file.ok) await userData.recent.relocate(args[0], chosen);
      return { canceled: false, file };
    },
    [IPC_CHANNELS.reportOpenDocuments]: async (event, ...args): Promise<void> => {
      trusted(event);
      if (!validateFileIdListArgs(args)) throw makeError('invalid-request');
      // A recovered document that has no real file yet is not part of the session to restore (its recovery copy is).
      const paths: string[] = [];
      for (const id of args[0]) {
        const p = registry.pathOf(id);
        if (p && !registry.isSaveAsOnly(id)) paths.push(p);
      }
      await userData.recent.setSession(paths);
    },
    [IPC_CHANNELS.restoreSession]: async (event, ...args): Promise<OpenPdfFilesResult> => {
      trusted(event);
      if (!validateOpenPdfFilesArgs(args)) throw makeError('invalid-request');
      const files: PdfFileResult[] = [];
      // A document with unsaved work from a crash is reopened by recovery (with that work), not here as a second, older tab.
      const recovering = new Set(await userData.recovery.pendingSourcePaths());
      for (const p of await userData.recent.sessionPaths()) if (!recovering.has(p)) files.push(await deps.openOne(p));
      return { canceled: false, files };
    },
    [IPC_CHANNELS.recoveryWrite]: async (event, ...args): Promise<void> => {
      trusted(event);
      if (!validateRecoveryWriteArgs(args)) throw makeError('invalid-request');
      const [info, bytes] = args;
      const sourcePath = info.fileId ? registry.pathOf(info.fileId) ?? null : null;
      const sourceSignature = info.fileId ? registry.signatureOf(info.fileId) ?? null : null;
      await userData.recovery.write(info.key, { name: info.name, sourcePath, sourceSignature, revision: info.revision }, bytes);
    },
    [IPC_CHANNELS.recoveryDiscard]: async (event, ...args): Promise<void> => {
      trusted(event);
      if (!validateRecoveryKeyArgs(args)) throw makeError('invalid-request');
      await userData.recovery.discard(args[0]);
    },
    [IPC_CHANNELS.recoveryList]: async (event, ...args): Promise<RecoverableDocument[]> => {
      trusted(event);
      if (!validateOpenPdfFilesArgs(args)) throw makeError('invalid-request');
      return userData.recovery.list();
    },
    [IPC_CHANNELS.recoveryOpen]: async (event, ...args): Promise<RecoveredFile> => {
      trusted(event);
      if (!validateIdArg(args)) throw makeError('invalid-request');
      const copy = await userData.recovery.read(args[0]);
      if (!copy) return { ok: false, message: 'That recovery copy is damaged or no longer exists.' };
      // Only an original that is exactly as it was when the work started is bound for a plain Save. In every other case
      // the recovered document can only be saved to a place the reader picks, so recovered work can never overwrite a file
      // that someone else changed, and a missing file is never silently recreated.
      const bound = copy.sourcePath !== null && copy.source === 'unchanged';
      const target = copy.sourcePath ?? path.join(os.homedir(), copy.name);
      const fileId = registry.register(target, bound && copy.sourceSignature ? copy.sourceSignature : undefined);
      if (!fileId) return { ok: false, message: 'Too many files are open.' };
      if (!bound) registry.markSaveAsOnly(fileId);
      return { ok: true, fileId, name: copy.name, data: copy.bytes, source: copy.source, saveAsOnly: !bound };
    },
    [IPC_CHANNELS.recoveryForget]: async (event, ...args): Promise<void> => {
      trusted(event);
      if (!validateOptionalIdArg(args)) throw makeError('invalid-request');
      if (args[0] === null) await userData.recovery.discardEverything();
      else await userData.recovery.discardCopy(args[0]);
    },
  };
  return handlers;
}
