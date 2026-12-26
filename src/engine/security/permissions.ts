/**
 * Which document permissions each edit needs, and who is allowed to do what. A document opened with the owner password
 * (or one that is not protected) may do everything; one opened with the user password may do what the permission bits
 * of the file allow. The engine writes whatever it is told: it is the application that asks `denial` before an edit,
 * a copy of content out of the document, or a change of the protection.
 */

import type { EditOperation } from '../edit/types';
import type { Permissions } from './standard-handler';

export interface Access {
  openedAs: 'user' | 'owner';
  permissions: Permissions;
  /** Opened with a recipient certificate rather than a password: there is no owner password to lift restrictions with. */
  byCertificate?: boolean;
}

type Need = { all: Array<keyof Permissions> } | { any: Array<keyof Permissions> } | 'owner';

const NEEDS: Record<EditOperation['kind'], Need> = {
  rotate: { all: ['assemble'] },
  delete: { all: ['assemble'] },
  reorder: { all: ['assemble'] },
  move: { all: ['assemble'] },
  duplicate: { all: ['assemble'] },
  'insert-blank': { all: ['assemble'] },
  'insert-pages': { all: ['assemble'] },
  'replace-pages': { all: ['assemble', 'modify'] },
  bookmarks: { any: ['assemble', 'modify'] },
  'add-image': { any: ['modify'] },
  background: { any: ['modify'] },
  'page-labels': { any: ['assemble', 'modify'] },
  links: { any: ['modify', 'annotate'] },
  destinations: { any: ['modify'] },
  extract: { all: ['copy', 'assemble'] },
  crop: { all: ['modify'] },
  resize: { all: ['modify'] },
  object: { all: ['modify'] },
  'edit-block': { all: ['modify'] },
  'format-block': { all: ['modify'] },
  'move-text': { all: ['modify'] },
  'delete-text': { all: ['modify'] },
  'edit-line': { all: ['modify'] },
  'edit-text': { all: ['modify'] },
  'replace-text': { all: ['modify'] },
  stamp: { all: ['modify'] },
  annotate: { all: ['annotate'] },
  'add-shapes': { all: ['modify'] },
  'add-link': { any: ['modify', 'annotate'] },
  measure: { all: ['annotate'] },
  'ocr-apply': { all: ['modify'] },
  'ocr-remove': { all: ['modify'] },
  'edit-annotation': { all: ['annotate'] },
  'delete-annotation': { all: ['annotate'] },
  'import-comments': { all: ['annotate'] },
  'flatten-annotations': { all: ['modify'] },
  sanitize: { all: ['modify'] },
  optimize: { all: ['modify'] },
  accessibility: { all: ['modify'] },
  print: { all: ['modify'] },
  pdfa: { all: ['modify'] },
  'prepare-pdfx': { all: ['modify'] },
  colour: { all: ['modify'] },
  'flatten-transparency': { all: ['modify'] },
  'attachment-add': { any: ['modify', 'annotate'] },
  'attachment-remove': { any: ['modify', 'annotate'] },
  portfolio: { any: ['modify'] },
  redact: { all: ['modify'] },
  'fill-form': { any: ['fillForms', 'annotate'] },
  'import-form-data': { any: ['fillForms', 'annotate'] },
  'flatten-form': { all: ['modify'] },
  'remove-watermarks': { all: ['modify'] },
  'remove-objects': { all: ['modify'] },
  'add-form-field': { all: ['modify', 'annotate'] },
  'edit-form-field': { all: ['modify'] },
  'delete-form-field': { all: ['modify'] },
  'form-tab-order': { all: ['modify'] },
  'set-protection': 'owner',
  'clear-protection': 'owner',
};

const WORDS: Record<keyof Permissions, string> = {
  print: 'printing',
  printHighQuality: 'high-quality printing',
  modify: 'changing the document',
  assemble: 'inserting, deleting and rotating pages',
  copy: 'copying text and pictures',
  accessibility: 'text for screen readers',
  annotate: 'adding comments',
  fillForms: 'filling in forms',
};

function check(need: Need, access: Access | null): string | null {
  if (!access || access.openedAs === 'owner') return null;
  if (need === 'owner' && access.byCertificate) return 'This document is protected for specific certificates. Changing or removing that protection is not supported here.';
  if (need === 'owner') return 'Only the owner password can change or remove the protection of this document. It was opened with the password for reading.';
  const missing = 'all' in need ? need.all.filter((k) => !access.permissions[k]) : need.any.some((k) => access.permissions[k]) ? [] : need.any;
  if (missing.length === 0) return null;
  return `This document's permissions do not allow ${missing.map((k) => WORDS[k]).join(' and ')}. ${access.byCertificate ? 'Those permissions were set when the document was protected for its recipients.' : 'Open it with the owner password to do this.'}`;
}

/** The reason an edit is not allowed on this document, or `null` when it is. */
export function denial(operation: EditOperation, access: Access | null): string | null {
  const need = NEEDS[operation.kind];
  if (!need) return 'This kind of change is not known.';
  return check(need, access);
}

/** The reason content may not be copied out of this document into another file (extract, split, merge), or `null`. */
export function copyOutDenial(access: Access | null): string | null {
  return check({ all: ['copy', 'assemble'] }, access);
}

/** The reason the text of the document may not be selected and copied, or `null`. */
export function textCopyDenial(access: Access | null): string | null {
  return check({ all: ['copy'] }, access);
}

/** The reason the words and structure of this document may not be read out into a comparison (or its report), or `null`. */
export function compareDenial(access: Access | null): string | null {
  return check({ all: ['copy'] }, access);
}

/** The reason the protection may not be changed, or `null`. */
export function protectionDenial(access: Access | null): string | null {
  return check('owner', access);
}

/** The reason the document may not be printed, or `null`. */
export function printDenial(access: Access | null): string | null {
  return check({ all: ['print'] }, access);
}
