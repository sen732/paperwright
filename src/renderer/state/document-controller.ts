/**
 * DocumentController: turns user intents (rotate these pages, undo, save,
 * extract...) into edits on a document's EditSession, keeps the viewer in step
 * with the edited bytes, and talks to the main process for anything that
 * touches the disk. It never shows UI: failures become store notices.
 */

import {
  defaultEditRunner,
  type EditOperation,
  type EditResult,
  type EditWarning,
} from '../../engine/edit';
import type { PdfEngine } from '../../engine/pdf/engine';
import { renderPage } from '../../engine/render/page-renderer';
import { PaperwrightError, USER_MESSAGES, classifyPdfError } from '../../shared/errors';
import type { PaperwrightApi } from '../../shared/ipc';
import type { DocumentStore, OpenDocument } from './document-store';
import { cloneProtection, markProtected, protectBytes, readMarker, type ProtectionMarker, type ProtectionState } from '../../engine/security/document';
import { copyOutDenial, denial, protectionDenial, type Access } from '../../engine/security/permissions';
import type { Permissions } from '../../engine/security/standard-handler';
import { isEncrypted } from '../../engine/security/document';
import { isFailure, openFileBytes, scanSignatures, unlockWithPrompts } from './open-files';
import { readCredentials } from '../../engine/signature/pkcs12';
import { signPdf } from '../../engine/signature/sign-pdf';
import { addValidationData, sortValidationFiles } from '../../engine/signature/ltv-write';
import type { HashName } from '../../engine/signature/x509';

/** New passwords and permissions for a document or a file made from protected material. */
export interface ProtectSettings {
  userPassword: string;
  ownerPassword: string;
  permissions: Permissions;
  strength: 'aes256' | 'aes128';
  /** Protect for these recipient certificates (DER) instead of with passwords. */
  certificates?: Uint8Array[];
}
/** What the reader decided for a new file that would otherwise lose its protection. */
export type OutputChoice = { kind: 'plain' } | { kind: 'fresh'; settings: ProtectSettings };

/** How a file made from a document is to be protected: the same way as the document (its own key and passwords), or with new passwords. */
interface DerivedPlan {
  marker: ProtectionMarker;
  state: ProtectionState;
  access: Access | null;
}

export interface ControllerDeps {
  engine: PdfEngine;
  store: DocumentStore;
  /** Present only inside the desktop app. */
  api: () => PaperwrightApi | undefined;
  /** Whether to keep the previous version as a .bak file when saving over a file. */
  keepBackup?: () => boolean;
  /** Asks what to do with a new file whose sources are protected. Absent: such a file is refused rather than written unprotected. */
  askOutputProtection?: (message: string) => Promise<OutputChoice | null>;
  /** Asks the reader to confirm something that weakens protection. Absent: refused. */
  confirm?: (message: string, okLabel: string) => Promise<boolean>;
}

/** How the pages of an edited document relate to the ones before the edit. */
type PageChange = { pageMap: number[]; changedPages: number[] };

/** What the reader chose in the Sign dialog. */
export interface SignRequest {
  /** The certificate file(s) as read from disk: one .p12/.pfx, or PEM files holding the key and certificates. */
  files: Uint8Array[];
  password: string;
  page?: number;
  displayRect?: { x: number; y: number; width: number; height: number };
  /** Sign this existing empty signature field instead of adding one. */
  fieldName?: string;
  reason?: string;
  location?: string;
  contact?: string;
  certify?: 1 | 2 | 3;
  cades?: boolean;
  hash?: HashName;
}
export type SignOutcome = { ok: true } | { ok: false; message: string };

export interface MergeInput {
  name: string;
  bytes: Uint8Array;
  /** The open document these bytes come from, if any (its protection and permissions apply). */
  docId?: string;
  /** For a protected file that was unlocked to be merged: how it was opened. */
  origin?: { access: Access };
}

function messageOf(error: unknown): string {
  const e = error instanceof PaperwrightError ? error : classifyPdfError(error);
  return e.userMessage || USER_MESSAGES[e.code];
}

function warningsText(warnings: readonly EditWarning[]): string | null {
  return warnings.length > 0 ? warnings.map((w) => w.message).join('\n') : null;
}

export function baseName(name: string): string {
  return name.replace(/\.pdf$/i, '');
}

export class DocumentController {
  private readonly deps: ControllerDeps;
  private readonly chains = new Map<string, Promise<unknown>>();

  constructor(deps: ControllerDeps) {
    this.deps = deps;
  }

  private get store(): DocumentStore {
    return this.deps.store;
  }

  /** Runs `task` after every earlier task for the same document has finished. */
  private enqueue<T>(id: string, task: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(id) ?? Promise.resolve();
    const next = previous.then(task, task);
    this.chains.set(
      id,
      next.catch(() => undefined),
    );
    return next;
  }

  private editable(id: string): OpenDocument | null {
    const doc = this.store.get(id);
    if (!doc) return null;
    if (!doc.edit || doc.edit.getSnapshot().editable === false) {
      const reason = doc.edit?.getSnapshot().refusals[0]?.reason ?? 'This document cannot be edited.';
      this.store.setNotice(reason);
      return null;
    }
    return doc;
  }

  /**
   * Shows the edit session's current bytes. The viewer is updated in place from `change` (how the pages relate to
   * the ones on screen); `page` is the page to scroll to, omitted to keep the reader's place.
   */
  private async reload(id: string, page: number | undefined, change: PageChange | null): Promise<void> {
    const doc = this.store.get(id);
    if (!doc?.edit) return;
    const bytes = doc.edit.bytes;
    const session = await this.deps.engine.open(bytes);
    let info = null;
    try {
      info = await session.getInfo();
    } catch (error) {
      await session.destroy();
      throw error;
    }
    const old = this.store.replaceSession(id, session, info, bytes.length, {
      pageMap: change?.pageMap ?? null,
      changedPages: change?.changedPages ?? [],
      ...(page !== undefined ? { page } : {}),
    });
    // Null when a view took over: it destroys the old session once it no longer shows it.
    if (old) await old.destroy();
    if (doc.protection) this.store.patch(id, { savesProtected: (await readMarker(bytes)) !== null });
  }

  /** Applies an edit and refreshes the viewer. On any failure the document is left exactly as it was. */
  edit(id: string, operation: EditOperation, currentPage: (result: EditResult) => number | undefined): Promise<boolean> {
    return this.enqueue(id, async () => {
      const doc = this.editable(id);
      if (!doc?.edit) return false;
      const refused = denial(operation, doc.access ?? null);
      if (refused) {
        this.store.setNotice(refused);
        return false;
      }
      let result: EditResult;
      try {
        result = await doc.edit.apply(operation);
      } catch (error) {
        if (error instanceof PaperwrightError && error.code === 'edit-refused-font-residue' && operation.kind === 'redact' && !operation.keepFontShapes) {
          // Safe refusal first; the reader may accept the known residue explicitly and the edit is run again with that choice.
          const go = await this.confirm(`${error.userMessage}. Redact anyway and leave those shapes in the font file? The text itself is removed either way.`, 'Redact anyway');
          return go ? this.runRedactKeepingFonts(id, operation, currentPage) : false;
        }
        // A cancelled edit (the tab was closed, the work was stopped on purpose) is not a failure to report.
        if (!(error instanceof PaperwrightError && error.code === 'cancelled')) this.store.setNotice(messageOf(error));
        return false;
      }
      try {
        await this.reload(id, currentPage(result), result);
      } catch (error) {
        // The edited file cannot be displayed: do not keep it.
        doc.edit.undo();
        try {
          // The screen never showed the failed edit, so it already matches the restored bytes: nothing moved.
          const count = doc.edit.getSnapshot().pageCount;
          await this.reload(id, undefined, { pageMap: Array.from({ length: count }, (_, i) => i), changedPages: [] });
        } catch {
          /* the previous state was displayable a moment ago */
        }
        this.store.setNotice(`${result.description} was undone because the result could not be displayed. ${messageOf(error)}`);
        return false;
      }
      const note = warningsText(result.warnings);
      this.store.setNotice(note);
      return true;
    });
  }

  private async runRedactKeepingFonts(id: string, operation: Extract<EditOperation, { kind: 'redact' }>, currentPage: (result: EditResult) => number | undefined): Promise<boolean> {
    const doc = this.editable(id);
    if (!doc?.edit) return false;
    let result: EditResult;
    try {
      result = await doc.edit.apply({ ...operation, keepFontShapes: true });
    } catch (error) {
      this.store.setNotice(messageOf(error));
      return false;
    }
    try {
      await this.reload(id, currentPage(result), result);
    } catch (error) {
      doc.edit.undo();
      this.store.setNotice(`${result.description} was undone because the result could not be displayed. ${messageOf(error)}`);
      return false;
    }
    this.store.setNotice(warningsText(result.warnings));
    return true;
  }

  private step(id: string, direction: 'undo' | 'redo'): Promise<boolean> {
    return this.enqueue(id, async () => {
      const doc = this.store.get(id);
      if (!doc?.edit) return false;
      const moved = direction === 'undo' ? doc.edit.undo() : doc.edit.redo();
      if (!moved) return false;
      try {
        await this.reload(id, undefined, doc.edit.lastMove);
        return true;
      } catch (error) {
        this.store.setNotice(messageOf(error));
        return false;
      }
    });
  }

  undo(id: string): Promise<boolean> {
    return this.step(id, 'undo');
  }

  redo(id: string): Promise<boolean> {
    return this.step(id, 'redo');
  }

  // -- saving -----------------------------------------------------------------

  save(id: string, force = false): Promise<boolean> {
    return this.enqueue(id, () => this.writeCurrent(id, false, force));
  }

  /** Marks the document to be saved with new passwords (only the owner may). The passwords stay in memory only. */
  async protect(id: string, settings: ProtectSettings, page: () => number): Promise<boolean> {
    const doc = this.editable(id);
    if (!doc) return false;
    const refused = protectionDenial(doc.access ?? null);
    if (refused) {
      this.store.setNotice(refused);
      return false;
    }
    const before = doc.protection ?? null;
    this.store.patch(id, { protection: { ...(before?.original ? { original: before.original } : {}), fresh: { userPassword: settings.userPassword, ownerPassword: settings.ownerPassword, ...(settings.certificates?.length ? { certificates: settings.certificates } : {}) } } });
    const ok = await this.edit(id, { kind: 'set-protection', permissions: settings.permissions, strength: settings.strength }, page);
    if (!ok) this.store.patch(id, { protection: before });
    return ok;
  }

  /** Saves the document without any password (only the owner may). The caller has asked the reader to confirm. */
  async unprotect(id: string, page: () => number): Promise<boolean> {
    return this.edit(id, { kind: 'clear-protection' }, page);
  }

  /** Draws one page of the given bytes (not necessarily the open document) onto a canvas, `width` CSS pixels wide, for previews. */
  async renderPreview(bytes: Uint8Array, pageIndex: number, canvas: HTMLCanvasElement, width: number): Promise<void> {
    const session = await this.deps.engine.open(bytes);
    try {
      const page = await session.getPage(Math.min(Math.max(pageIndex, 0), Math.max(0, (await session.getInfo()).pageCount - 1)) + 1);
      const natural = page.getViewport({ scale: 1 });
      await renderPage(page, { scale: width / natural.width, viewRotation: 0, canvas }).promise;
    } finally {
      await session.destroy();
    }
  }

  /**
   * Draws the first page of a one-page document at exactly `width` × `height` pixels (its page box is the region to draw) and
   * returns device RGB, for flattening transparency. White paper behind it.
   */
  async rasterize(bytes: Uint8Array, width: number, height: number): Promise<{ id?: string; width: number; height: number; rgb: Uint8Array }> {
    const session = await this.deps.engine.open(bytes);
    try {
      const page = await session.getPage(1);
      const natural = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: width / natural.width });
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      await page.render({ canvas, viewport, background: 'rgb(255, 255, 255)' }).promise;
      const context = canvas.getContext('2d');
      if (!context) throw new Error('The drawing surface is not available.');
      const rgba = context.getImageData(0, 0, width, height).data;
      const rgb = new Uint8Array(width * height * 3);
      for (let i = 0, o = 0; i < rgba.length; i += 4) {
        rgb[o++] = rgba[i] as number;
        rgb[o++] = rgba[i + 1] as number;
        rgb[o++] = rgba[i + 2] as number;
      }
      canvas.width = 0;
      canvas.height = 0;
      return { width, height, rgb };
    } finally {
      await session.destroy();
    }
  }

  /** Asks the reader to confirm a step that weakens protection; false when there is no way to ask. */
  async confirm(message: string, okLabel: string): Promise<boolean> {
    return (await this.deps.confirm?.(message, okLabel)) === true;
  }

  saveAs(id: string): Promise<boolean> {
    return this.enqueue(id, () => this.writeCurrent(id, true));
  }

  private async writeCurrent(id: string, asNew: boolean, force = false): Promise<boolean> {
    const api = this.deps.api();
    const doc = this.store.get(id);
    if (!doc?.edit) return false;
    if (!api || !doc.fileId) {
      this.store.setNotice('Saving is only available in the Paperwright desktop app.');
      return false;
    }
    if (!asNew && doc.editState?.dirty === false) return true;
    const { revision, bytes: plain } = doc.edit.beginSave();
    this.store.patch(id, { saving: true });
    try {
      const bytes = await protectBytes(plain, doc.protection);
      const options = { backup: this.deps.keepBackup?.() === true, force };
      const result = asNew || doc.saveAsOnly ? await api.saveFileAs(doc.fileId, bytes, options) : await api.saveFile(doc.fileId, bytes, options);
      if (!result.ok) {
        if (result.code === 'save-conflict') this.store.patch(id, { conflict: true });
        else if (!result.canceled) this.store.setNotice(result.message);
        return false;
      }
      this.store.patch(id, { conflict: false, ...(doc.saveAsOnly ? { saveAsOnly: false } : {}) });
      doc.edit.completeSave(revision);
      void scanSignatures(this.store, id, bytes);
      if (result.name !== doc.name) this.store.patch(id, { name: result.name });
      this.store.setNotice(result.notes.length > 0 ? result.notes.join('\n') : null);
      return true;
    } catch (error) {
      this.store.setNotice(messageOf(error));
      return false;
    } finally {
      this.store.patch(id, { saving: false });
    }
  }

  /** Tells the main process the document's file handle is no longer needed. */
  async release(id: string): Promise<void> {
    const doc = this.store.get(id);
    const api = this.deps.api();
    if (doc?.fileId && api) await api.closeFile(doc.fileId).catch(() => undefined);
  }

  // -- new documents from existing ones ---------------------------------------

  /** How files made from this document are protected: like the document itself. `null`: it is not protected. */
  private async planFor(doc: OpenDocument): Promise<DerivedPlan | null> {
    if (!doc.edit) return null;
    const marker = await readMarker(doc.edit.bytes);
    if (!marker) return null;
    if (!doc.protection) throw new PaperwrightError('edit-invalid-selection', 'This document is protected but its keys are not available, so no file was made from it.');
    return { marker, state: doc.protection, access: doc.access ?? null };
  }

  /** The bytes to write to disk and the bytes to show (the latter carry the marker that keeps a reopened tab protected). */
  private async protectDerived(plain: Uint8Array, plan: DerivedPlan | null): Promise<{ disk: Uint8Array; open: Uint8Array }> {
    if (!plan) return { disk: plain, open: plain };
    const marked = await markProtected(plain, plan.marker.mode, plan.marker.permissions, plan.marker.strength);
    return { disk: await protectBytes(marked, plan.state), open: marked };
  }

  /** Writes `plain` to a file the user names (protected as `plan` says) and opens it in a new tab. */
  private async exportAndOpen(plain: Uint8Array, suggestedName: string, plan: DerivedPlan | null = null): Promise<boolean> {
    const api = this.deps.api();
    if (!api) {
      this.store.setNotice('Creating new files is only available in the Paperwright desktop app.');
      return false;
    }
    const { disk, open } = await this.protectDerived(plain, plan);
    const result = await api.exportPdf(disk, suggestedName);
    if (!result.ok) {
      if (!result.canceled) this.store.setNotice(result.message);
      return false;
    }
    const extra = plan ? { protection: cloneProtection(plan.state) as ProtectionState, ...(plan.access ? { access: plan.access } : {}) } : {};
    const failure = await openFileBytes(this.deps.engine, this.store, { name: result.name, data: open, fileId: result.fileId }, extra);
    if (failure) this.store.setNotice(`${failure.name}: ${failure.message}`);
    else if (result.notes.length > 0) this.store.setNotice(result.notes.join('\n'));
    return failure === null;
  }

  async extract(id: string, pages: number[]): Promise<boolean> {
    const doc = this.editable(id);
    if (!doc?.edit) return false;
    const refused = copyOutDenial(doc.access ?? null);
    if (refused) {
      this.store.setNotice(refused);
      return false;
    }
    try {
      const plan = await this.planFor(doc);
      const result = await defaultEditRunner().apply(doc.edit.bytes, { kind: 'extract', pages });
      this.store.setNotice(warningsText(result.warnings));
      return await this.exportAndOpen(result.bytes, `${baseName(doc.name)} (extract)`, plan);
    } catch (error) {
      this.store.setNotice(messageOf(error));
      return false;
    }
  }

  async merge(inputs: MergeInput[]): Promise<boolean> {
    if (inputs.length < 2) {
      this.store.setNotice('Choose at least two PDFs to merge.');
      return false;
    }
    try {
      let anyProtected = false;
      const plain: MergeInput[] = [];
      for (const input of inputs) {
        const doc = input.docId ? this.store.get(input.docId) : undefined;
        const access = doc ? doc.access ?? null : input.origin?.access ?? null;
        const refused = copyOutDenial(access);
        if (refused) {
          this.store.setNotice(`${input.name}: ${refused}`);
          return false;
        }
        const bytes = doc?.edit ? doc.edit.bytes : input.bytes;
        const marked = (await readMarker(bytes)) !== null;
        if (marked && !doc && !input.origin) {
          // Bytes that say they come from a protected document, without anything saying how it was opened: never guess.
          this.store.setNotice(`${input.name}: it is not known how this protected document was opened, so its permissions cannot be checked.`);
          return false;
        }
        if (marked || input.origin) anyProtected = true;
        plain.push({ name: input.name, bytes });
      }
      let plan: DerivedPlan | null = null;
      if (anyProtected) {
        const choice = await this.deps.askOutputProtection?.('Some of the files to merge are password protected. The merged file is a new document: choose how it is protected.');
        if (!choice) {
          this.store.setNotice(this.deps.askOutputProtection ? null : 'The merged file would not be protected, and it cannot be asked how to protect it here, so nothing was written.');
          return false;
        }
        if (choice.kind === 'fresh') {
          plan = { marker: { mode: 'fresh', permissions: choice.settings.permissions, strength: choice.settings.strength }, state: { fresh: { userPassword: choice.settings.userPassword, ownerPassword: choice.settings.ownerPassword, ...(choice.settings.certificates?.length ? { certificates: choice.settings.certificates } : {}) } }, access: null };
        }
      }
      const result = await defaultEditRunner().merge(plain.map((i) => ({ name: i.name, bytes: i.bytes })));
      this.store.setNotice(warningsText(result.warnings));
      return await this.exportAndOpen(result.bytes, 'Merged', plan);
    } catch (error) {
      this.store.setNotice(messageOf(error));
      return false;
    }
  }

  async split(id: string, groups: number[][]): Promise<boolean> {
    const doc = this.editable(id);
    const api = this.deps.api();
    if (!doc?.edit) return false;
    if (!api) {
      this.store.setNotice('Creating new files is only available in the Paperwright desktop app.');
      return false;
    }
    const refused = copyOutDenial(doc.access ?? null);
    if (refused) {
      this.store.setNotice(refused);
      return false;
    }
    try {
      const plan = await this.planFor(doc);
      const parts = await defaultEditRunner().split(doc.edit.bytes, groups);
      const written: Uint8Array[] = [];
      for (const part of parts) written.push((await this.protectDerived(part.bytes, plan)).disk);
      const result = await api.exportPdfParts(written, baseName(doc.name));
      if (!result.ok) {
        if (!result.canceled) this.store.setNotice(result.message);
        return false;
      }
      this.store.setNotice(`Saved ${result.names.length} files: ${result.names.join(', ')}`);
      return true;
    } catch (error) {
      this.store.setNotice(messageOf(error));
      return false;
    }
  }

  /** Signs the document as it is now (including unsaved edits) and writes the signed copy to a file the reader names. The original is left alone. */
  async sign(id: string, request: SignRequest): Promise<SignOutcome> {
    const doc = this.store.get(id);
    if (!doc?.edit) return { ok: false, message: 'This document cannot be signed.' };
    {
      if (doc.savesProtected) return { ok: false, message: 'This document is password protected. A signature has to cover the encrypted file itself, which Paperwright cannot do yet: remove the password protection (Remove password), sign, then protect the signed file separately if you need to.' };
    }
    let credentials;
    try {
      const pem = request.files.every((f) => new TextDecoder('latin1').decode(f.subarray(0, 64)).includes('-----BEGIN'));
      const joined = pem && request.files.length > 1 ? Uint8Array.from(new TextEncoder().encode(request.files.map((f) => new TextDecoder('latin1').decode(f)).join('\n'))) : (request.files[0] as Uint8Array);
      if (!joined) return { ok: false, message: 'Choose the certificate file first.' };
      credentials = await readCredentials(joined, request.password);
    } catch (error) {
      return { ok: false, message: messageOf(error) };
    }
    try {
      const signed = await signPdf(doc.edit.bytes, {
        credentials,
        pageIndex: (request.page ?? 1) - 1,
        ...(request.displayRect ? { displayRect: request.displayRect } : {}),
        ...(request.fieldName ? { fieldName: request.fieldName } : {}),
        ...(request.reason ? { reason: request.reason } : {}),
        ...(request.location ? { location: request.location } : {}),
        ...(request.contact ? { contact: request.contact } : {}),
        ...(request.certify ? { certify: request.certify } : {}),
        ...(request.cades ? { cades: true } : {}),
        ...(request.hash ? { hash: request.hash } : {}),
      });
      const ok = await this.exportAndOpen(signed.bytes, `${baseName(doc.name)} (signed)`);
      return ok ? { ok: true } : { ok: false, message: '' };
    } catch (error) {
      return { ok: false, message: messageOf(error) };
    }
  }

  /**
   * Adds certificates, OCSP responses and CRLs from files the reader chose to the document security store (an incremental
   * update: earlier signatures stay valid) and opens the result as a copy. The data is embedded, not vouched for: the
   * signatures dialog reports separately whether it checks out.
   */
  async addValidation(id: string, files: readonly Uint8Array[]): Promise<{ ok: true; summary: string } | { ok: false; message: string }> {
    const doc = this.store.get(id);
    if (!doc?.edit) return { ok: false, message: 'This document cannot be changed.' };
    if (doc.savesProtected) return { ok: false, message: 'This document is password protected: validation data cannot be added to it here.' };
    const sorted = sortValidationFiles(files);
    if (sorted.certificates.length + sorted.ocsps.length + sorted.crls.length === 0) return { ok: false, message: 'None of the chosen files is a certificate, an OCSP response or a revocation list (CRL).' };
    try {
      const added = await addValidationData(doc.edit.bytes, { certificates: sorted.certificates, ocsps: sorted.ocsps, crls: sorted.crls });
      const ok = await this.exportAndOpen(added.bytes, `${baseName(doc.name)} (validation data)`);
      if (!ok) return { ok: false, message: '' };
      return { ok: true, summary: `Added ${added.added.certificates} certificates, ${added.added.ocsps} OCSP responses and ${added.added.crls} revocation lists.${sorted.unrecognised ? ` ${sorted.unrecognised} item(s) were not recognised and were left out.` : ''}` };
    } catch (error) {
      return { ok: false, message: messageOf(error) };
    }
  }

  /** Lets the user pick a PDF and inserts all of its pages after page index `at - 1`. */
  async insertFromFile(id: string, at: number, currentPage: () => number): Promise<boolean> {
    const source = await this.pickSource(id, 'inserted', 'Insert unprotected');
    return source ? this.edit(id, { kind: 'insert-pages', at, source: source.bytes }, currentPage) : false;
  }

  /**
   * Lets the reader choose a PDF whose pages go into document `id`: unlocked when it is protected, refused when its permissions
   * do not let pages out, and confirmed when protected pages would lose their protection. `verb` is what happens to the pages.
   */
  async pickSource(id: string, verb: string, okLabel: string): Promise<{ name: string; bytes: Uint8Array } | null> {
    const api = this.deps.api();
    if (!api) {
      this.store.setNotice('Choosing a file is only available in the Paperwright desktop app.');
      return null;
    }
    const picked = await api.pickPdfFile();
    if (picked.canceled || !picked.file) return null;
    const { name } = picked.file;
    if (!picked.file.ok) {
      this.store.setNotice(`${name}: ${picked.file.message}`);
      return null;
    }
    const source = picked.file.data;
    if (!(await isEncrypted(source))) return { name, bytes: source };
    const unlocked = await unlockWithPrompts(name, source);
    if (isFailure(unlocked)) {
      this.store.setNotice(`${unlocked.name}: ${unlocked.message}`);
      return null;
    }
    const refused = copyOutDenial({ openedAs: unlocked.openedAs, permissions: unlocked.permissions });
    if (refused) {
      this.store.setNotice(`${name}: ${refused}`);
      return null;
    }
    return (await this.mayLoseProtection(id, name, verb, okLabel)) ? { name, bytes: unlocked.bytes } : null;
  }

  /** True when document `id` is protected itself, or the reader agrees that pages of the protected document `name` are not in it. */
  private async mayLoseProtection(id: string, name: string, verb: string, okLabel: string): Promise<boolean> {
    const target = this.store.get(id);
    if (target?.edit && (await readMarker(target.edit.bytes)) !== null) return true;
    return this.confirm(`${name} is password protected, and this document is not. The ${verb} pages would be unprotected. Continue?`, okLabel);
  }

  /** Copies pages (0-based) of one open document into another, before page index `at`. The first document does not change. */
  async copyPagesBetween(fromId: string, pages: number[], toId: string, at: number): Promise<boolean> {
    const from = this.store.get(fromId);
    if (!from?.edit || pages.length === 0 || fromId === toId) return false;
    const refused = copyOutDenial(from.access ?? null);
    if (refused) {
      this.store.setNotice(`${from.name}: ${refused}`);
      return false;
    }
    const source = from.edit.bytes;
    if ((await readMarker(source)) !== null && !(await this.mayLoseProtection(toId, from.name, 'copied', 'Copy unprotected'))) return false;
    return this.edit(toId, { kind: 'insert-pages', at, source, sourcePages: pages }, () => at + 1);
  }

  /** Picks one PDF for the merge dialog. */
  async pickForMerge(): Promise<MergeInput | null> {
    const api = this.deps.api();
    if (!api) return null;
    const picked = await api.pickPdfFile();
    if (picked.canceled || !picked.file) return null;
    if (!picked.file.ok) {
      this.store.setNotice(`${picked.file.name}: ${picked.file.message}`);
      return null;
    }
    if (!(await isEncrypted(picked.file.data))) return { name: picked.file.name, bytes: picked.file.data };
    const unlocked = await unlockWithPrompts(picked.file.name, picked.file.data);
    if (isFailure(unlocked)) {
      this.store.setNotice(`${unlocked.name}: ${unlocked.message}`);
      return null;
    }
    unlocked.encryption.key.fill(0); // only the unlocked pages are needed to merge
    return { name: picked.file.name, bytes: unlocked.bytes, origin: { access: { openedAs: unlocked.openedAs, permissions: unlocked.permissions } } };
  }
}
