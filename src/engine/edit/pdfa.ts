/**
 * PDF/A inspection: what can be read from a file about the requirements of PDF/A-1b, -2b, -2u and -3b.
 *
 * This is an inspection, not a validator. It checks a chosen subset of the rules (file structure, metadata and its agreement
 * with the document information, fonts, colour and output intent, transparency, forbidden features, annotations, actions,
 * embedded files) and reports each with a place and a way to fix it where Paperwright can. Paperwright has no independent PDF/A
 * validator, so it never calls a file PDF/A conformant and never writes the PDF/A identification (pdfaid) itself. A file's own
 * claim is read and reported as a claim.
 */

import { PDFArray, PDFDict, PDFHexString, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFStream, PDFString, decodePDFRawStream, type PDFContext, type PDFDocument, type PDFObject } from 'pdf-lib';
import { containsEncryptEntry } from './analyze';
import { N, arrayOf, currentPages, dictOf, items, nameOf, numberOf, refKey, resolve, textOf } from './pdf-objects';
import { parseIcc, preflightDocument, type IccInfo } from './preflight';
import { parseXml } from './xml-lite';

export type PdfaProfile = 'pdfa1b' | 'pdfa2b' | 'pdfa2u' | 'pdfa3b';
export type PdfaSeverity = 'error' | 'warning' | 'info';
export type PdfaFix = 'metadata' | 'file-id' | 'annotations' | 'actions' | 'output-intent' | 'embedded-files';

export interface PdfaFinding {
  id: string;
  code: string;
  severity: PdfaSeverity;
  message: string;
  page?: number;
  fix?: PdfaFix;
}

export interface PdfaReport {
  profile: PdfaProfile;
  pdfVersion: string | null;
  /** What the file's own XMP says (pdfaid:part and conformance), e.g. "PDF/A-2B". A claim, not a result. */
  claims: string | null;
  findings: PdfaFinding[];
  /** Number of errors: requirements of the chosen level that the checks found unmet. */
  errors: number;
  notes: string[];
  statement: string;
}

const STATEMENT =
  'This is an inspection of part of the PDF/A requirements, not a conformance result. Paperwright has no independent PDF/A validator, so it never says a file is PDF/A and never writes the PDF/A identification for you. Having no findings here does not make a file PDF/A: check it with a validator such as veraPDF before relying on it.';

const FORBIDDEN_ACTIONS = new Set(['Launch', 'Sound', 'Movie', 'ResetForm', 'ImportData', 'JavaScript', 'Rendition', 'SetOCGState', 'GoTo3DView']);
const ALLOWED_NAMED = new Set(['NextPage', 'PrevPage', 'FirstPage', 'LastPage']);
const LEVELS: Record<PdfaProfile, { part: number; label: string; maxVersion: string }> = {
  pdfa1b: { part: 1, label: 'PDF/A-1b', maxVersion: '1.4' },
  pdfa2b: { part: 2, label: 'PDF/A-2b', maxVersion: '1.7' },
  pdfa2u: { part: 2, label: 'PDF/A-2u', maxVersion: '1.7' },
  pdfa3b: { part: 3, label: 'PDF/A-3b', maxVersion: '1.7' },
};
export const pdfaLabel = (p: PdfaProfile): string => LEVELS[p].label;

export function readXmp(doc: PDFDocument): { text: string | null; problem: string | null } {
  const ctx = doc.context;
  const stream = resolve(ctx, doc.catalog.get(N('Metadata')));
  if (stream === undefined) return { text: null, problem: null };
  if (!(stream instanceof PDFRawStream)) return { text: null, problem: 'the metadata is not a stream' };
  try {
    const bytes = decodePDFRawStream(stream).decode();
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), problem: null };
  } catch {
    return { text: null, problem: 'the metadata stream could not be read as text' };
  }
}

/** One simple property of an XMP packet: element text, an rdf:li inside it, or an attribute form. */
export function xmpValue(xmp: string, qname: string): string | null {
  const el = new RegExp(`<${qname}(?:\\s[^>]*)?>([\\s\\S]*?)</${qname}>`).exec(xmp);
  if (el) {
    const li = /<rdf:li(?:\s[^>]*)?>([\s\S]*?)<\/rdf:li>/.exec(el[1] as string);
    return decodeEntities((li ? li[1] : el[1]) as string).trim();
  }
  const attr = new RegExp(`\\s${qname}="([^"]*)"`).exec(xmp);
  return attr ? decodeEntities(attr[1] as string).trim() : null;
}
const decodeEntities = (s: string): string => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

/** A PDF date ("D:20240131120000+02'00'") as epoch seconds, or an ISO date as epoch seconds; null when unreadable. */
export function dateSeconds(value: string): number | null {
  const m = /^D:(\d{4})(\d\d)?(\d\d)?(\d\d)?(\d\d)?(\d\d)?(?:(Z)|([+-])(\d\d)'?(\d\d)?'?)?/.exec(value.trim());
  if (m) {
    const [, y, mo = '01', d = '01', h = '00', mi = '00', s = '00', z, sign, oh = '00', om = '00'] = m;
    let t = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)) / 1000;
    if (!z && sign) t -= (sign === '+' ? 1 : -1) * (Number(oh) * 3600 + Number(om) * 60);
    return t;
  }
  const iso = Date.parse(value.trim());
  return Number.isFinite(iso) ? Math.round(iso / 1000) : null;
}

function infoText(ctx: PDFContext, info: PDFDict | undefined, key: string): string | null {
  if (!info) return null;
  const t = textOf(ctx, info.get(N(key)));
  return t === undefined ? null : t;
}

export async function inspectPdfa(doc: PDFDocument, bytes: Uint8Array, profile: PdfaProfile): Promise<PdfaReport> {
  const ctx = doc.context;
  const level = LEVELS[profile];
  const findings: PdfaFinding[] = [];
  const notes: string[] = [];
  const add = (f: Omit<PdfaFinding, 'id'>): void => {
    findings.push({ ...f, id: `${f.code}:${f.page ?? 'doc'}:${findings.length}` });
  };
  const pages = currentPages(ctx, doc.catalog);

  // ---- file level ----
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 1024));
  const version = /%PDF-(\d\.\d)/.exec(head)?.[1] ?? null;
  const catalogVersion = nameOf(ctx, doc.catalog.get(N('Version')))?.decodeText() ?? null;
  const effective = catalogVersion && version && catalogVersion > version ? catalogVersion : version;
  if (effective && effective > level.maxVersion) add({ code: 'pdf-version', severity: level.part === 1 ? 'error' : 'warning', message: `The file is PDF ${effective}; ${level.label} is based on PDF ${level.maxVersion}.` });
  if (containsEncryptEntry(bytes)) add({ code: 'encrypted', severity: 'error', message: 'The file is encrypted; PDF/A does not allow encryption.' });
  const id = arrayOf(ctx, ctx.trailerInfo.ID);
  if (!id || id.size() < 2) add({ code: 'no-file-id', severity: 'error', message: 'The file has no file identifier (trailer ID).', fix: 'file-id' });
  const binary = /^%PDF-\d\.\d\r?\n%[^\x00-\x7f]{4}/.test(new TextDecoder('latin1').decode(bytes.subarray(0, 32)));
  if (!binary && level.part === 1) add({ code: 'no-binary-comment', severity: 'warning', message: 'The first lines of the file lack the comment of four or more bytes above 127 that marks it as binary.' });
  const raw = new TextDecoder('latin1').decode(bytes);
  if (level.part === 1 && (/\/Type\s*\/ObjStm/.test(raw) || /\/Type\s*\/XRef/.test(raw))) add({ code: 'compressed-structure', severity: 'error', message: `${level.label} does not allow object streams or cross-reference streams (PDF 1.5 features); this file uses them.` });

  // ---- metadata ----
  const xmpRead = readXmp(doc);
  const info = dictOf(ctx, ctx.trailerInfo.Info);
  let claims: string | null = null;
  if (xmpRead.text === null) {
    add({ code: xmpRead.problem ? 'xmp-unreadable' : 'no-xmp', severity: 'error', message: xmpRead.problem ? `The XMP metadata cannot be read: ${xmpRead.problem}.` : 'The file has no XMP metadata packet, which PDF/A requires.', fix: 'metadata' });
  } else {
    const xmp = xmpRead.text;
    try {
      parseXml(xmp.replace(/<\?xpacket[^?]*\?>/g, ''));
    } catch {
      add({ code: 'xmp-malformed', severity: 'error', message: 'The XMP metadata is not well-formed XML.', fix: 'metadata' });
    }
    const part = xmpValue(xmp, 'pdfaid:part');
    const conf = xmpValue(xmp, 'pdfaid:conformance');
    if (part) claims = `PDF/A-${part}${conf ? conf.toUpperCase() : ''}`;
    if (!/^<\?xpacket begin=/.test(xmp.trimStart())) add({ code: 'xmp-no-packet', severity: 'warning', message: 'The XMP metadata is not wrapped in an xpacket.', fix: 'metadata' });
    const metaStream = resolve(ctx, doc.catalog.get(N('Metadata')));
    if (metaStream instanceof PDFRawStream && metaStream.dict.has(N('Filter'))) add({ code: 'xmp-filtered', severity: 'error', message: 'The XMP metadata stream is compressed or filtered; PDF/A requires it to be stored plainly.', fix: 'metadata' });
    // agreement with the document information
    const pairs: Array<[string, string, string, 'text' | 'date']> = [
      ['Title', 'dc:title', 'title', 'text'],
      ['Author', 'dc:creator', 'author', 'text'],
      ['Subject', 'dc:description', 'subject', 'text'],
      ['Keywords', 'pdf:Keywords', 'keywords', 'text'],
      ['Producer', 'pdf:Producer', 'producer', 'text'],
      ['Creator', 'xmp:CreatorTool', 'creating application', 'text'],
      ['CreationDate', 'xmp:CreateDate', 'creation date', 'date'],
      ['ModDate', 'xmp:ModifyDate', 'modification date', 'date'],
    ];
    for (const [key, q, label, kind] of pairs) {
      const a = infoText(ctx, info, key);
      const b = xmpValue(xmp, q);
      if (a === null && b === null) continue;
      if (a !== null && b === null) {
        add({ code: 'info-not-in-xmp', severity: 'error', message: `The document information has a ${label} but the XMP metadata does not.`, fix: 'metadata' });
      } else if (a === null && b !== null) {
        add({ code: 'xmp-not-in-info', severity: level.part === 1 ? 'error' : 'warning', message: `The XMP metadata has a ${label} that is missing from the document information.`, fix: 'metadata' });
      } else if (kind === 'text' ? a !== b : dateSeconds(a as string) !== dateSeconds(b as string)) {
        add({ code: 'info-xmp-mismatch', severity: 'error', message: `The ${label} differs between the document information ("${clip(a as string)}") and the XMP metadata ("${clip(b as string)}").`, fix: 'metadata' });
      }
    }
    if (claims && !claims.startsWith(`PDF/A-${level.part}`)) add({ code: 'claims-other-part', severity: 'info', message: `The file's own XMP says it is ${claims}, not ${level.label}.` });
    if (claims) add({ code: 'claims-pdfa', severity: 'info', message: `The file says it is ${claims}. That is the file's own claim: Paperwright has not validated it, and changes made here can make such a claim untrue.` });
  }

  // ---- catalog features ----
  if (doc.catalog.has(N('AA'))) add({ code: 'catalog-actions', severity: 'error', message: 'The document catalog has additional actions (AA), which PDF/A does not allow.', fix: 'actions' });
  const names = dictOf(ctx, doc.catalog.get(N('Names')));
  if (names?.has(N('JavaScript'))) add({ code: 'javascript', severity: 'error', message: 'The document contains JavaScript, which PDF/A does not allow.', fix: 'actions' });
  const oc = dictOf(ctx, doc.catalog.get(N('OCProperties')));
  if (oc) {
    if (level.part === 1) add({ code: 'layers', severity: 'error', message: 'The document has optional content (layers), which PDF/A-1 does not allow.' });
    else {
      const cfgs = [dictOf(ctx, oc.get(N('D'))), ...items(arrayOf(ctx, oc.get(N('Configs')))).map((c) => dictOf(ctx, c))];
      for (const c of cfgs) {
        if (!c) continue;
        if (!c.has(N('Name'))) add({ code: 'layer-config-name', severity: 'error', message: 'A layer configuration has no Name, which PDF/A-2 requires.' });
        if (c.has(N('AS'))) add({ code: 'layer-config-as', severity: 'error', message: 'A layer configuration has an automatic-state (AS) entry, which PDF/A-2 does not allow.' });
      }
    }
  }
  const efTree = dictOf(ctx, names?.get(N('EmbeddedFiles')));
  const embedded = efTree ? embeddedSpecs(ctx, efTree) : [];
  if (embedded.length > 0) {
    if (level.part === 1) add({ code: 'embedded-files', severity: 'error', message: `The file contains ${embedded.length} embedded file${embedded.length === 1 ? '' : 's'}, which PDF/A-1 does not allow.`, fix: 'embedded-files' });
    else if (level.part === 2) add({ code: 'embedded-files', severity: 'warning', message: `The file contains ${embedded.length} embedded file${embedded.length === 1 ? '' : 's'}; PDF/A-2 only allows attachments that are themselves PDF/A files, which Paperwright cannot check.`, fix: 'embedded-files' });
    else for (const spec of embedded) if (!spec.has(N('AFRelationship'))) add({ code: 'af-relationship', severity: 'error', message: 'An embedded file has no AFRelationship, which PDF/A-3 requires.' });
  }
  const acro = dictOf(ctx, doc.catalog.get(N('AcroForm')));
  if (acro) {
    const na = resolve(ctx, acro.get(N('NeedAppearances')));
    if (na && 'asBoolean' in na && (na as { asBoolean(): boolean }).asBoolean()) add({ code: 'need-appearances', severity: 'error', message: 'The form says its appearances must be regenerated (NeedAppearances), which PDF/A does not allow.', fix: 'annotations' });
    if (acro.has(N('XFA'))) add({ code: 'xfa', severity: 'error', message: 'The form contains XFA data, which PDF/A does not allow.' });
  }

  // ---- objects: actions, streams, fonts ----
  const fontIssues = { notEmbedded: new Set<string>(), noUnicode: new Set<string>() };
  let lzw = 0;
  let externalStreams = 0;
  const forbidden = new Map<string, number>();
  let namedOther = 0;
  let aa = 0;
  const intentFor = new Set<string>();
  const visit = (ref: PDFRef | null, dict: PDFDict, obj: PDFObject | null): void => {
    if (obj instanceof PDFStream) {
      const f = resolve(ctx, dict.get(N('Filter')));
      const filters = f instanceof PDFArray ? items(f).map((x) => nameOf(ctx, x)?.decodeText()) : [nameOf(ctx, f)?.decodeText()];
      if (filters.includes('LZWDecode')) lzw++;
      if (dict.has(N('F')) && !(nameOf(ctx, dict.get(N('Subtype')))?.decodeText() === 'Link')) externalStreams++;
      if (dict.has(N('FFilter')) || dict.has(N('FDecodeParms'))) externalStreams++;
    }
    const s = nameOf(ctx, dict.get(N('S')))?.decodeText();
    const typeName = nameOf(ctx, dict.get(N('Type')))?.decodeText();
    if (s && FORBIDDEN_ACTIONS.has(s)) forbidden.set(s, (forbidden.get(s) ?? 0) + 1);
    if (s === 'Named') {
      const n = nameOf(ctx, dict.get(N('N')))?.decodeText() ?? '';
      if (!ALLOWED_NAMED.has(n)) namedOther++;
    }
    if (dict.has(N('JS')) && s !== 'JavaScript') forbidden.set('JavaScript', (forbidden.get('JavaScript') ?? 0) + 1);
    if (typeName === 'Font') {
      const name = nameOf(ctx, dict.get(N('BaseFont')))?.decodeText() ?? (ref ? refKey(ref) : 'font');
      const subtype = nameOf(ctx, dict.get(N('Subtype')))?.decodeText();
      if (subtype !== 'Type3' && !fontEmbedded(ctx, dict)) fontIssues.notEmbedded.add(name);
      if (profile === 'pdfa2u' && subtype !== 'Type3' && !dict.has(N('ToUnicode')) && (subtype === 'Type0' || !standardEncoded(ctx, dict))) fontIssues.noUnicode.add(name);
    }
    if (typeName === 'OutputIntent' || s === 'GTS_PDFA1') intentFor.add(ref ? refKey(ref) : 'direct');
  };
  const walkDirect = (value: PDFObject | undefined, depth: number): void => {
    if (depth > 12 || value === undefined) return;
    if (value instanceof PDFDict) {
      visit(null, value, null);
      for (const [, v] of value.entries()) if (!(v instanceof PDFRef)) walkDirect(v, depth + 1);
    } else if (value instanceof PDFArray) {
      for (let i = 0; i < value.size(); i++) {
        const v = value.get(i);
        if (!(v instanceof PDFRef)) walkDirect(v, depth + 1);
      }
    }
  };
  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    const dict = obj instanceof PDFStream ? obj.dict : obj instanceof PDFDict ? obj : undefined;
    if (!dict) continue;
    visit(ref, dict, obj);
    for (const [, v] of dict.entries()) if (!(v instanceof PDFRef)) walkDirect(v, 0);
  }
  for (const [action, count] of forbidden) add({ code: 'forbidden-action', severity: 'error', message: `The file has ${count} ${action} action${count === 1 ? '' : 's'}, which PDF/A does not allow.`, fix: 'actions' });
  if (namedOther > 0) add({ code: 'named-action', severity: 'error', message: `The file has ${namedOther} named action${namedOther === 1 ? '' : 's'} other than NextPage, PrevPage, FirstPage or LastPage, which PDF/A does not allow.`, fix: 'actions' });
  if (lzw > 0) add({ code: 'lzw', severity: 'error', message: `${lzw} stream${lzw === 1 ? '' : 's'} use LZW compression, which PDF/A does not allow. Paperwright cannot re-encode them yet.` });
  if (externalStreams > 0) add({ code: 'external-stream', severity: 'error', message: 'A stream refers to an external file (F, FFilter or FDecodeParms), which PDF/A does not allow.' });
  if (fontIssues.notEmbedded.size > 0) add({ code: 'font-not-embedded', severity: 'error', message: `${fontIssues.notEmbedded.size === 1 ? 'A font is' : `${fontIssues.notEmbedded.size} fonts are`} not embedded (${[...fontIssues.notEmbedded].slice(0, 5).join(', ')}); PDF/A requires every font to be embedded. Paperwright cannot embed fonts: re-create the file from the source with fonts embedded.` });
  if (fontIssues.noUnicode.size > 0) add({ code: 'font-no-unicode', severity: 'error', message: `${fontIssues.noUnicode.size === 1 ? 'A font has' : `${fontIssues.noUnicode.size} fonts have`} no Unicode mapping (ToUnicode), which ${level.label} requires (${[...fontIssues.noUnicode].slice(0, 5).join(', ')}).` });

  // ---- pages and annotations ----
  const widgetAA = { count: 0 };
  pages.forEach((p, i) => {
    if (p.node.has(N('AA'))) aa++;
    for (const a of items(arrayOf(ctx, p.node.get(N('Annots'))))) {
      const d = dictOf(ctx, a);
      if (!d) continue;
      const sub = nameOf(ctx, d.get(N('Subtype')))?.decodeText() ?? '';
      const flags = numberOf(ctx, d.get(N('F'))) ?? 0;
      if (d.has(N('AA'))) widgetAA.count++;
      if (['Sound', 'Movie', '3D', 'RichMedia', 'Screen'].includes(sub) && sub !== 'Screen') add({ code: 'annotation-type', severity: 'error', page: i, message: `Page ${i + 1} has a ${sub} annotation, which PDF/A does not allow.` });
      if (sub === 'FileAttachment' && level.part === 1) add({ code: 'annotation-type', severity: 'error', page: i, message: `Page ${i + 1} has a file attachment annotation, which PDF/A-1 does not allow.`, fix: 'embedded-files' });
      if (sub !== 'Popup') {
        if (!(flags & 4)) add({ code: 'annotation-print-flag', severity: 'error', page: i, message: `A ${sub || 'annotation'} on page ${i + 1} does not have its Print flag set.`, fix: 'annotations' });
        if (flags & 2 || flags & 1 || flags & 32) add({ code: 'annotation-hidden', severity: 'error', page: i, message: `A ${sub || 'annotation'} on page ${i + 1} is hidden, invisible or not shown on screen (Hidden, Invisible or NoView flag).`, fix: 'annotations' });
        const rect = items(arrayOf(ctx, d.get(N('Rect')))).map((v) => numberOf(ctx, v) ?? 0);
        const zero = rect.length === 4 && (rect[0] === rect[2] || rect[1] === rect[3]);
        if (sub !== 'Link' && !zero) {
          const ap = dictOf(ctx, d.get(N('AP')));
          if (!ap || !ap.has(N('N'))) add({ code: 'annotation-no-appearance', severity: 'error', page: i, message: `A ${sub || 'annotation'} on page ${i + 1} has no appearance stream (AP/N), so it may look different in different readers.` });
        }
      }
    }
  });
  if (aa > 0 || widgetAA.count > 0) add({ code: 'additional-actions', severity: 'error', message: `The file has ${aa + widgetAA.count} object${aa + widgetAA.count === 1 ? '' : 's'} with additional actions (AA), which PDF/A does not allow.`, fix: 'actions' });

  // ---- colour, transparency and the rest, from the print preflight ----
  let prep;
  try {
    prep = await preflightDocument(doc, bytes, { profile: 'print' });
  } catch (e) {
    notes.push(`The pages could not be scanned for colour and transparency: ${e instanceof Error ? e.message : 'unreadable content'}.`);
  }
  if (prep) {
    const fam = new Set(prep.inventory.colourFamilies.map((c) => c.family));
    const intents = prep.inventory.outputIntents;
    const pdfaIntent = intents.find((x) => x.subtype === 'GTS_PDFA1');
    const comps = (x: IccInfo | null | undefined): number => (x && x.valid ? x.components : 0);
    const needs: Array<[string, number]> = [];
    if (fam.has('DeviceRGB')) needs.push(['DeviceRGB', 3]);
    if (fam.has('DeviceCMYK')) needs.push(['DeviceCMYK', 4]);
    if (fam.has('DeviceGray')) needs.push(['DeviceGray', 1]);
    const defaults = defaultSpaces(ctx, pages);
    for (const [family, n] of needs) {
      // an RGB or CMYK space needs a profile of its own kind; grey is described by any valid output intent profile
      const covered = defaults.has(family) || intents.some((x) => (n === 1 ? comps(x.profile) > 0 : comps(x.profile) === n));
      if (!covered) {
        add({ code: 'device-colour-no-intent', severity: family === 'DeviceGray' ? 'warning' : 'error', message: `The file uses ${family} colours, which PDF/A allows only when an output intent (or a default colour space) with ${n === 3 ? 'an RGB' : n === 4 ? 'a CMYK' : 'a grey'} profile describes them. There is none.`, fix: 'output-intent' });
      }
    }
    if (intents.length > 0 && !pdfaIntent) add({ code: 'intent-not-pdfa', severity: 'warning', message: 'The file has an output intent, but none of the PDF/A kind (GTS_PDFA1).', fix: 'output-intent' });
    for (const x of intents) if (x.profile && !x.profile.valid) add({ code: 'intent-profile-invalid', severity: 'error', message: `An output intent's ICC profile cannot be used: ${x.profile.problem ?? 'invalid'}.` });
    const profiles = new Set(intents.map((x) => x.profile?.description ?? ''));
    if (intents.length > 1 && profiles.size > 1) add({ code: 'intents-differ', severity: 'error', message: 'The file has several output intents that use different profiles; PDF/A requires them to share one.' });
    for (const x of prep.inventory.iccProfiles) if (!x.valid && x.use !== 'output-intent') add({ code: 'icc-invalid', severity: 'error', message: `An ICC profile used for ${x.use} is not usable: ${x.problem ?? 'invalid'}.` });
    const t = prep.inventory.transparency;
    if (level.part === 1 && (t.softMasks > 0 || t.alpha || t.blendModes.length > 0 || t.pages.length > 0)) {
      add({ code: 'transparency', severity: 'error', page: t.pages[0], message: `The file uses transparency (${t.pages.length} page${t.pages.length === 1 ? '' : 's'}); PDF/A-1 does not allow it. Use Flatten transparency to replace it by pictures (the result is not checked against PDF/A here).` });
    }
    for (const f of prep.findings) {
      if (f.code === 'transfer-functions') add({ code: 'transfer-functions', severity: 'error', ...(f.page !== undefined ? { page: f.page } : {}), message: 'The file uses transfer functions (TR/TR2) or halftones, which PDF/A does not allow.' });
      if (f.code === 'postscript-xobject') add({ code: 'postscript-xobject', severity: 'error', ...(f.page !== undefined ? { page: f.page } : {}), message: 'The file contains PostScript XObjects, which PDF/A does not allow.' });
      if (f.code === 'opi') add({ code: 'opi', severity: 'error', ...(f.page !== undefined ? { page: f.page } : {}), message: 'The file uses OPI, which PDF/A does not allow.' });
    }
    for (const n of prep.notes) notes.push(n);
  }
  notes.push('Checked: file structure, metadata and its agreement with the document information, fonts, colour and output intent, transparency, forbidden actions and features, annotations, embedded files. Not checked: the exact rules for every object, XMP extension schemas, content stream operators, structure for the "a" levels, and anything a validator checks in detail.');

  return { profile, pdfVersion: effective, claims, findings: sort(findings), errors: findings.filter((f) => f.severity === 'error').length, notes, statement: STATEMENT };
}

const clip = (s: string): string => (s.length > 40 ? `${s.slice(0, 39)}…` : s);
const RANK: Record<PdfaSeverity, number> = { error: 0, warning: 1, info: 2 };
const sort = (f: PdfaFinding[]): PdfaFinding[] => [...f].sort((a, b) => RANK[a.severity] - RANK[b.severity]);

function fontEmbedded(ctx: PDFContext, font: PDFDict): boolean {
  const subtype = nameOf(ctx, font.get(N('Subtype')))?.decodeText();
  let target = font;
  if (subtype === 'Type0') {
    const d = dictOf(ctx, items(arrayOf(ctx, font.get(N('DescendantFonts'))))[0]);
    if (!d) return false;
    target = d;
  }
  const desc = dictOf(ctx, target.get(N('FontDescriptor')));
  return !!desc && ['FontFile', 'FontFile2', 'FontFile3'].some((k) => desc.has(N(k)));
}

function standardEncoded(ctx: PDFContext, font: PDFDict): boolean {
  const enc = resolve(ctx, font.get(N('Encoding')));
  const name = enc instanceof PDFName ? enc.decodeText() : undefined;
  return name === 'WinAnsiEncoding' || name === 'MacRomanEncoding';
}

function embeddedSpecs(ctx: PDFContext, tree: PDFDict, depth = 0): PDFDict[] {
  const out: PDFDict[] = [];
  if (depth > 20) return out;
  const names = arrayOf(ctx, tree.get(N('Names')));
  const list = items(names);
  for (let i = 1; i < list.length; i += 2) {
    const d = dictOf(ctx, list[i]);
    if (d) out.push(d);
  }
  for (const k of items(arrayOf(ctx, tree.get(N('Kids'))))) {
    const kd = dictOf(ctx, k);
    if (kd) out.push(...embeddedSpecs(ctx, kd, depth + 1));
  }
  return out;
}

/** Device spaces that a page-level DefaultRGB/DefaultCMYK/DefaultGray resource covers. */
function defaultSpaces(ctx: PDFContext, pages: Array<{ node: PDFDict }>): Set<string> {
  const covered = new Set<string>();
  for (const p of pages) {
    const res = dictOf(ctx, p.node.get(N('Resources')));
    const cs = dictOf(ctx, res?.get(N('ColorSpace')));
    if (!cs) continue;
    if (cs.has(N('DefaultRGB'))) covered.add('DeviceRGB');
    if (cs.has(N('DefaultCMYK'))) covered.add('DeviceCMYK');
    if (cs.has(N('DefaultGray'))) covered.add('DeviceGray');
  }
  return covered;
}

void PDFHexString;
void PDFNumber;
void PDFRef;
void PDFString;
void parseIcc;
