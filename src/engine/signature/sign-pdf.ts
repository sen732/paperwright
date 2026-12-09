/**
 * Signing a PDF. A signature must cover the exact bytes of the file, so the signed file is the original bytes followed by
 * an incremental update (new and changed objects, a new cross-reference section): nothing before it is rewritten, so
 * earlier signatures keep covering what they covered. The result is checked again before it is handed back.
 */

import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFRef, type PDFObject } from 'pdf-lib';
import { PaperwrightError } from '../../shared/errors';
import { N, arrayOf, dictOf, items, nameOf, resolve, textOf } from '../edit/pdf-objects';
import { sha } from '../security/primitives';
import { buildCms, importSigningKey } from './cms-sign';
import { findSignatures, verifySignatures, type SignatureReport } from './inspect';
import type { Credentials } from './pkcs12';
import type { HashName } from './x509';

export interface SignOptions {
  credentials: Credentials;
  /** Zero-based page for a visible signature. */
  pageIndex?: number;
  /** [x1, y1, x2, y2] in points from the page's lower left corner; omit for an invisible signature. */
  rect?: [number, number, number, number];
  /** The same box as the viewer draws it: points from the upper left corner of the visible page. Used when `rect` is not given. */
  displayRect?: { x: number; y: number; width: number; height: number };
  /** Sign an existing empty signature field instead of adding one. */
  fieldName?: string;
  reason?: string;
  location?: string;
  contact?: string;
  hash?: HashName;
  /** PAdES-style (ETSI.CAdES.detached) instead of the classic adbe.pkcs7.detached. */
  cades?: boolean;
  /** Make this a certification signature: 1 no changes, 2 form filling and signing, 3 also comments. Only the first signature may certify. */
  certify?: 1 | 2 | 3;
  signingTime?: Date;
}

const enc = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0) & 255);
const pad = (n: number, w = 2): string => String(n).padStart(w, '0');

function pdfDate(d: Date): string {
  return `D:${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
}
/** A PDF text string, as hex, safe for any characters. */
const text = (s: string): string => PDFHexString.fromText(s).toString();
const latin = (s: string): string => s.replace(/[^\x20-\x7e\xa0-\xff]/g, '?').replace(/([\\()])/g, '\\$1');

interface Pending {
  num: number;
  gen: number;
  /** The object as it is written, between "n g obj" and "endobj". */
  body: Uint8Array;
}

/** The text of a signature appearance that fits the box. */
function appearance(width: number, height: number, lines: string[]): string {
  const longest = Math.max(...lines.map((l) => l.length), 1);
  let size = Math.min(11, (height - 6) / (lines.length * 1.25));
  size = Math.max(4, Math.min(size, (width - 8) / (longest * 0.52)));
  let y = height - 4 - size;
  const out = [`0.4 G 0.5 w 0.25 0.25 ${width - 0.5} ${height - 0.5} re S`, 'BT', `/F1 ${size.toFixed(2)} Tf`, '0 g'];
  for (const line of lines) {
    out.push(`1 0 0 1 4 ${y.toFixed(2)} Tm (${latin(line)}) Tj`);
    y -= size * 1.25;
  }
  out.push('ET');
  return out.join('\n');
}

function lastStartXref(bytes: Uint8Array): number {
  const tail = new TextDecoder('latin1').decode(bytes.subarray(Math.max(0, bytes.length - 2048)));
  const at = tail.lastIndexOf('startxref');
  const n = at >= 0 ? /startxref\s+(\d+)/.exec(tail.slice(at)) : null;
  if (!n) throw new PaperwrightError('edit-invalid-selection', 'This file has no cross-reference position, so it cannot be signed. Open and save it once to repair it first.');
  return Number(n[1]);
}

const same = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

export async function signPdf(original: Uint8Array, options: SignOptions): Promise<{ bytes: Uint8Array; report: SignatureReport }> {
  const refuse = (message: string): PaperwrightError => new PaperwrightError('edit-invalid-selection', message);
  let doc: PDFDocument;
  try {
    doc = await PDFDocument.load(original, { updateMetadata: false, throwOnInvalidObject: true });
  } catch (e) {
    const msg = e instanceof Error ? e.message : '';
    if (/encrypted/i.test(msg)) throw refuse('A password protected document cannot be signed here: the signature has to cover the encrypted file itself. Remove the password protection, sign, and protect it again.');
    throw refuse('This file could not be read, so it cannot be signed.');
  }
  const ctxt = doc.context;
  if (ctxt.trailerInfo.Encrypt) throw refuse('A password protected document cannot be signed here: the signature has to cover the encrypted file itself.');
  const rootRef = ctxt.trailerInfo.Root;
  if (!(rootRef instanceof PDFRef)) throw refuse('This file has no document catalog.');
  const before = await findSignatures(original);
  if (options.certify && before.some((s) => s.signed)) throw refuse('Only the first signature of a document can certify it.');
  if (!options.credentials.certificates[0]) throw refuse('There is no certificate to sign with.');
  const signerCert = options.credentials.certificates[0];
  const key = await importSigningKey(options.credentials.pkcs8, signerCert, options.hash ?? 'SHA-256');

  // -- where the signature goes ------------------------------------------------
  const catalog = doc.catalog;
  const pending = new Map<number, Pending>();
  let next = Math.max(ctxt.largestObjectNumber, sizeOf(original)) + 1;
  const alloc = (): number => next++;
  const refOf = (n: number): string => `${n} 0 R`;
  const emitDict = (ref: PDFRef, dict: PDFDict): void => {
    pending.set(ref.objectNumber, { num: ref.objectNumber, gen: ref.generationNumber, body: enc(dict.toString()) });
  };

  const sigNum = alloc();
  let fieldNum: number;
  let existing: { ref: PDFRef; dict: PDFDict } | null = null;
  let pageIndex = options.pageIndex ?? 0;
  let rect = options.rect ?? null;

  if (options.fieldName) {
    const found = before.find((s) => s.fieldName === options.fieldName);
    if (!found || found.signed || !found.fieldRef) throw refuse(`There is no empty signature field called "${options.fieldName}".`);
    const [n, g] = found.fieldRef.split(' ').map(Number) as [number, number];
    const ref = PDFRef.of(n, g);
    const dict = dictOf(ctxt, ref);
    if (!dict || !dict.has(N('Rect'))) throw refuse('That signature field cannot be signed (it has no box of its own).');
    existing = { ref, dict };
    fieldNum = n;
    pageIndex = found.page ?? pageIndex;
    const r = items(arrayOf(ctxt, dict.get(N('Rect')))).map((x) => Number(String(x)));
    rect = r.length === 4 && r.every(Number.isFinite) ? [Math.min(r[0] as number, r[2] as number), Math.min(r[1] as number, r[3] as number), Math.max(r[0] as number, r[2] as number), Math.max(r[1] as number, r[3] as number)] : null;
    if (rect && rect[2] - rect[0] < 1 && rect[3] - rect[1] < 1) rect = null;
  } else fieldNum = alloc();

  const pages = doc.getPages();
  const page = pages[pageIndex];
  if (!page) throw refuse('That page does not exist.');
  if (!rect && !existing && options.displayRect) {
    const d = options.displayRect;
    const box = page.getCropBox();
    rect = [box.x + d.x, box.y + box.height - d.y - d.height, box.x + d.x + d.width, box.y + box.height - d.y];
  }
  if (rect && (page.getRotation().angle ?? 0) % 360 !== 0) throw refuse('A visible signature cannot be placed on a rotated page yet. Use an invisible signature, or rotate the page upright first.');
  if (rect && !(rect[2] > rect[0] && rect[3] > rect[1])) throw refuse('The signature box is empty.');

  // -- the signature dictionary ---------------------------------------------
  const when = options.signingTime ?? new Date();
  const probe = await buildCms({ digest: new Uint8Array(32), key, certificates: options.credentials.certificates, signingTime: when, cades: options.cades === true });
  const reserve = probe.length + 600;
  const hexLength = reserve * 2;
  const rangeText = '[0 0000000000 0000000000 0000000000]';
  const certNum = options.certify ? rootRef.objectNumber : 0;
  const reference = options.certify ? `/Reference [<< /Type /SigRef /TransformMethod /DocMDP /TransformParams << /Type /TransformParams /P ${options.certify} /V /1.2 >> /Data ${refOf(certNum)} /DigestMethod /${key.hash.replace('-', '')} >>] ` : '';
  const sigHead = `<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /${options.cades ? 'ETSI.CAdES.detached' : 'adbe.pkcs7.detached'} /ByteRange ${rangeText} /M (${pdfDate(when)}) /Name ${text(signerCert.commonName)} ${options.reason ? `/Reason ${text(options.reason)} ` : ''}${options.location ? `/Location ${text(options.location)} ` : ''}${options.contact ? `/ContactInfo ${text(options.contact)} ` : ''}${reference}/Contents <`;
  const sigTail = '> >>';
  pending.set(sigNum, { num: sigNum, gen: 0, body: enc(`${sigHead}${'0'.repeat(hexLength)}${sigTail}`) });

  // -- the field, its look, and the places that must learn about it -------------
  let apNum: number | null = null;
  if (rect) {
    apNum = alloc();
    const w = rect[2] - rect[0];
    const h = rect[3] - rect[1];
    const lines = [`Digitally signed by ${signerCert.commonName}`, `Date: ${when.toISOString().replace('T', ' ').slice(0, 19)} UTC`];
    if (options.reason) lines.push(`Reason: ${options.reason}`);
    if (options.location) lines.push(`Location: ${options.location}`);
    const content = appearance(w, h, lines);
    const body = `<< /Type /XObject /Subtype /Form /BBox [0 0 ${w.toFixed(2)} ${h.toFixed(2)}] /Resources << /Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >> >> >> /Length ${content.length} >>\nstream\n${content}\nendstream`;
    pending.set(apNum, { num: apNum, gen: 0, body: enc(body) });
  }
  const rectText = rect ? `[${rect.map((x) => x.toFixed(2)).join(' ')}]` : '[0 0 0 0]';
  const pageRef = page.ref;
  if (existing) {
    const d = existing.dict.clone();
    d.set(N('V'), PDFRef.of(sigNum, 0));
    if (apNum) d.set(N('AP'), ctxt.obj({ N: PDFRef.of(apNum, 0) }));
    emitDict(existing.ref, d);
  } else {
    const names = new Set(before.map((s) => s.fieldName));
    let k = before.length + 1;
    while (names.has(`Signature${k}`)) k++;
    const body = `<< /Type /Annot /Subtype /Widget /FT /Sig /T ${text(`Signature${k}`)} /V ${refOf(sigNum)} /Rect ${rectText} /F 132 /P ${refOf(pageRef.objectNumber)}${apNum ? ` /AP << /N ${refOf(apNum)} >>` : ''} >>`;
    pending.set(fieldNum, { num: fieldNum, gen: 0, body: enc(body) });
    // The page lists the widget.
    addToArray(ctxt, page.node, 'Annots', PDFRef.of(fieldNum, 0), pageRef, emitDict, pending);
  }

  // The form: it lists the field and says signatures exist.
  const acroEntry = catalog.get(N('AcroForm'));
  let catalogChanged = false;
  const catalogClone = catalog.clone();
  if (!acroEntry) {
    catalogClone.set(N('AcroForm'), ctxt.obj({ Fields: [PDFRef.of(fieldNum, 0)], SigFlags: 3 }));
    catalogChanged = true;
  } else {
    const acroDict = dictOf(ctxt, acroEntry);
    if (!acroDict) throw refuse('The form of this document is damaged, so it cannot be signed.');
    const acroRef = acroEntry instanceof PDFRef ? acroEntry : null;
    const holder = acroDict.clone();
    holder.set(N('SigFlags'), ctxt.obj(3));
    if (!existing) addToArray(ctxt, holder, 'Fields', PDFRef.of(fieldNum, 0), acroRef, (ref, d) => emitDict(ref, d), pending, true);
    if (acroRef) emitDict(acroRef, holder);
    else {
      catalogClone.set(N('AcroForm'), holder);
      catalogChanged = true;
    }
  }
  if (options.certify) {
    catalogClone.set(N('Perms'), ctxt.obj({ DocMDP: PDFRef.of(sigNum, 0) }));
    catalogChanged = true;
  }
  if (catalogChanged) emitDict(rootRef, catalogClone);

  // -- assemble the update --------------------------------------------------------
  const prev = lastStartXref(original);
  const parts: Uint8Array[] = [];
  let at = original.length;
  const push = (b: Uint8Array): void => {
    parts.push(b);
    at += b.length;
  };
  if (original[original.length - 1] !== 0x0a) push(enc('\n'));
  const offsets = new Map<number, { offset: number; gen: number }>();
  let contentsStart = 0;
  let rangeAt = 0;
  let contentsEnd = 0;
  const ordered = [...pending.values()].sort((a, b) => a.num - b.num);
  for (const obj of ordered) {
    offsets.set(obj.num, { offset: at, gen: obj.gen });
    const head = enc(`${obj.num} ${obj.gen} obj\n`);
    if (obj.num === sigNum) {
      const bodyText = new TextDecoder('latin1').decode(obj.body);
      const headLen = sigHead.length;
      rangeAt = at + head.length + bodyText.indexOf(rangeText);
      contentsStart = at + head.length + headLen - 1;
      contentsEnd = contentsStart + 1 + hexLength + 1;
    }
    push(head);
    push(obj.body);
    push(enc('\nendobj\n'));
  }
  const size = Math.max(next, ...ordered.map((o) => o.num + 1));
  const idArray = ctxt.trailerInfo.ID instanceof PDFArray ? (ctxt.trailerInfo.ID as PDFArray).toString() : null;
  const infoRef = ctxt.trailerInfo.Info instanceof PDFRef ? ` /Info ${refOf(ctxt.trailerInfo.Info.objectNumber)}` : '';
  const originalUsesStreams = !new TextDecoder('latin1').decode(original.subarray(prev, prev + 4)).startsWith('xref');
  const xrefAt = at;
  if (!originalUsesStreams) {
    let table = 'xref\n';
    const nums = ordered.map((o) => o.num);
    for (let i = 0; i < nums.length; ) {
      let j = i;
      while (j + 1 < nums.length && (nums[j + 1] as number) === (nums[j] as number) + 1) j++;
      table += `${nums[i]} ${j - i + 1}\n`;
      for (let n = i; n <= j; n++) {
        const o = offsets.get(nums[n] as number) as { offset: number; gen: number };
        table += `${pad(o.offset, 10)} ${pad(o.gen, 5)} n \n`;
      }
      i = j + 1;
    }
    table += `trailer\n<< /Size ${size} /Root ${refOf(rootRef.objectNumber)}${infoRef}${idArray ? ` /ID ${idArray}` : ''} /Prev ${prev} >>\nstartxref\n${xrefAt}\n%%EOF\n`;
    push(enc(table));
  } else {
    const streamNum = size;
    const nums = [...ordered.map((o) => o.num), streamNum];
    const rows: number[] = [];
    const index: string[] = [];
    for (let i = 0; i < nums.length; ) {
      let j = i;
      while (j + 1 < nums.length && (nums[j + 1] as number) === (nums[j] as number) + 1) j++;
      index.push(`${nums[i]} ${j - i + 1}`);
      i = j + 1;
    }
    for (const n of nums) {
      const o = n === streamNum ? { offset: xrefAt, gen: 0 } : (offsets.get(n) as { offset: number; gen: number });
      rows.push(1, (o.offset >>> 24) & 255, (o.offset >>> 16) & 255, (o.offset >>> 8) & 255, o.offset & 255, (o.gen >> 8) & 255, o.gen & 255);
    }
    const data = Uint8Array.from(rows);
    const dict = `<< /Type /XRef /Size ${streamNum + 1} /W [1 4 2] /Index [${index.join(' ')}] /Root ${refOf(rootRef.objectNumber)}${infoRef}${idArray ? ` /ID ${idArray}` : ''} /Prev ${prev} /Length ${data.length} >>`;
    push(enc(`${streamNum} 0 obj\n${dict}\nstream\n`));
    push(data);
    push(enc(`\nendstream\nendobj\nstartxref\n${xrefAt}\n%%EOF\n`));
  }

  const out = new Uint8Array(at);
  out.set(original, 0);
  let w = original.length;
  for (const p of parts) {
    out.set(p, w);
    w += p.length;
  }
  // -- sign ---------------------------------------------------------------------------
  const range = `[0 ${pad(contentsStart, 10)} ${pad(contentsEnd, 10)} ${pad(out.length - contentsEnd, 10)}]`;
  out.set(enc(range), rangeAt);
  const signedBytes = new Uint8Array(contentsStart + (out.length - contentsEnd));
  signedBytes.set(out.subarray(0, contentsStart), 0);
  signedBytes.set(out.subarray(contentsEnd), contentsStart);
  const digest = await sha(key.hash as 'SHA-256', signedBytes);
  const cms = await buildCms({ digest, key, certificates: options.credentials.certificates, signingTime: when, cades: options.cades === true });
  if (cms.length > reserve) throw new PaperwrightError('edit-invalid-selection', 'The signature did not fit the space reserved for it. Nothing was signed.');
  const hex = Array.from(cms, (b) => b.toString(16).padStart(2, '0')).join('').padEnd(hexLength, '0');
  out.set(enc(hex), contentsStart + 1);
  if (!same(out.subarray(0, original.length), original)) throw new Error('internal error: the original bytes changed');

  // Never hand back a signature that does not verify.
  const reports = await verifySignatures(out, { trusted: [] });
  const mine = reports.find((r) => r.fieldName === (existing ? options.fieldName : undefined) || (!existing && !before.some((b) => b.fieldName === r.fieldName)));
  if (!mine || !mine.integrity || !mine.coversWholeFile) throw new PaperwrightError('edit-invalid-selection', 'The signature that was made does not check out, so nothing was signed. The private key may not belong to the certificate.');
  return { bytes: out, report: mine };
}

/** Largest /Size mentioned near the end of the file (the trailer, or the cross-reference stream dictionary). */
function sizeOf(bytes: Uint8Array): number {
  const tail = new TextDecoder('latin1').decode(bytes.subarray(Math.max(0, bytes.length - 4096)));
  let size = 0;
  for (const m of tail.matchAll(/\/Size\s+(\d+)/g)) size = Math.max(size, Number(m[1]));
  return size > 0 ? size - 1 : 0;
}

/** Adds `value` to the array under `key` of `holder`, rewriting whichever object has to change (the holder or the array object). */
function addToArray(ctxt: PDFDocument['context'], holder: PDFDict, key: string, value: PDFRef, holderRef: PDFRef | null, emit: (ref: PDFRef, d: PDFDict) => void, pending: Map<number, Pending>, holderIsClone = false): void {
  const entry = holder.get(N(key));
  const arr = arrayOf(ctxt, entry);
  if (entry instanceof PDFRef && arr) {
    const copy = ctxt.obj([...arr.asArray(), value]);
    pending.set(entry.objectNumber, { num: entry.objectNumber, gen: entry.generationNumber, body: enc(copy.toString()) });
    return;
  }
  const list = arr ? [...arr.asArray(), value] : [value];
  if (holderIsClone) {
    holder.set(N(key), ctxt.obj(list));
    return;
  }
  const clone = holder.clone();
  clone.set(N(key), ctxt.obj(list));
  if (!holderRef) throw new PaperwrightError('edit-invalid-selection', 'The document structure cannot be extended for signing.');
  emit(holderRef, clone);
}

void PDFName;
void nameOf;
void resolve;
void textOf;
export type { PDFObject };
