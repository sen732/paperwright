/**
 * Maps opaque file ids (all the renderer ever sees) to paths. A path is bound
 * when the user opens or "saves as" a file in this process; the renderer can
 * therefore only save to a place the user picked in a native dialog.
 */

import crypto from 'node:crypto';
import path from 'node:path';
import type { FileSignature } from './save/file-committer';

export const MAX_REGISTERED_FILES = 500;

export class DocumentRegistry {
  private readonly paths = new Map<string, string>();
  private readonly signatures = new Map<string, FileSignature>();
  private readonly saveAsOnly = new Set<string>();

  register(filePath: string, signature?: FileSignature): string | undefined {
    if (this.paths.size >= MAX_REGISTERED_FILES) return undefined;
    const id = crypto.randomBytes(16).toString('hex');
    this.paths.set(id, filePath);
    if (signature) this.signatures.set(id, signature);
    return id;
  }

  pathOf(id: string): string | undefined {
    return this.paths.get(id);
  }

  /** What the file looked like when it was last read or written by this app. */
  signatureOf(id: string): FileSignature | undefined {
    return this.signatures.get(id);
  }

  setSignature(id: string, signature: FileSignature | undefined): void {
    if (!this.paths.has(id)) return;
    if (signature) this.signatures.set(id, signature);
    else this.signatures.delete(id);
  }

  rebind(id: string, filePath: string): void {
    if (this.paths.has(id)) {
      this.paths.set(id, filePath);
      this.saveAsOnly.delete(id);
    }
  }

  /** A recovered document whose original is gone or was changed by something else: it may only be saved to a place the reader picks. */
  markSaveAsOnly(id: string): void {
    if (this.paths.has(id)) this.saveAsOnly.add(id);
  }

  isSaveAsOnly(id: string): boolean {
    return this.saveAsOnly.has(id);
  }

  /** The id of another registered file with this path, if any. Windows compares case-insensitively. */
  idOfPath(filePath: string, caseInsensitive: boolean): string | undefined {
    const norm = (p: string): string => (caseInsensitive ? path.win32.normalize(p).toLowerCase() : p);
    for (const [id, p] of this.paths) if (norm(p) === norm(filePath)) return id;
    return undefined;
  }

  /** Every id registered for this path. */
  idsOfPath(filePath: string, caseInsensitive: boolean): string[] {
    const norm = (p: string): string => (caseInsensitive ? path.win32.normalize(p).toLowerCase() : p);
    return [...this.paths].filter(([, p]) => norm(p) === norm(filePath)).map(([id]) => id);
  }

  release(id: string): void {
    this.paths.delete(id);
    this.signatures.delete(id);
    this.saveAsOnly.delete(id);
  }
}
