/**
 * Preflight (MASTER-VISION section 13): reads a document and reports what matters when it goes to print: fonts, page boxes and
 * bleed, colour spaces (device, ICC, spot), output intents and their profiles, transparency, overprint, picture resolution, thin
 * lines, ink coverage, and the PDF/X-related requirements that can be read from the file.
 *
 * It changes nothing. It also never says a file conforms to PDF/X (or PDF/A): conformance needs a complete independent validator,
 * and none is available to Paperwright offline. Where a file says it is PDF/X, the report says that the file CLAIMS it. The
 * rules applied for the PDF/X profiles are the ones that are certain and can be checked from the file; they are a subset.
 */

import { PDFArray, PDFDict, PDFName, PDFRawStream, PDFRef, decodePDFRawStream, type PDFContext, type PDFDocument, type PDFObject } from 'pdf-lib';
import { pageContentStreams } from '../content/text-runs';
import { parseContent } from '../content/tokenizer';
import { N, arrayOf, currentPages, dictOf, items, nameOf, numberOf, refKey, resolve, textOf } from './pdf-objects';
import { readBox, type Rect } from './page-boxes';

export type PreflightProfile = 'print' | 'pdfx1a' | 'pdfx3' | 'pdfx4';
export type PreflightSeverity = 'error' | 'warning' | 'info';
export type PreflightCategory = 'document' | 'fonts' | 'boxes' | 'colour' | 'output-intent' | 'transparency' | 'images' | 'graphics' | 'pdfx';

export interface PreflightOptions {
  profile: PreflightProfile;
  /** Pictures below this effective resolution are warned about; below half of it they are errors. Default 150. */
  minImageDpi?: number;
  /** Total ink (C+M+Y+K) above this percentage is warned about. Default 300. */
  maxInkPercent?: number;
}

export interface PreflightFinding {
  id: string;
  code: string;
  severity: PreflightSeverity;
  category: PreflightCategory;
  message: string;
  page?: number;
  /** Which print-production action can address it. */
  fix?: 'boxes' | 'bleed' | 'marks' | 'output-intent' | 'trapped';
}

export interface FontInfo {
  name: string;
  subtype: string;
  embedded: boolean;
  subset: boolean;
  /** TrueType embedding licence bits say embedding is restricted. */
  restricted: boolean;
  standard14: boolean;
  pages: number[];
}

export interface IccInfo {
  /** Where it is used: 'output-intent' or a colour space. */
  use: string;
  components: number;
  space: string;
  profileClass: string;
  version: string;
  description: string;
  valid: boolean;
  problem?: string;
}

export interface IntentInfo {
  subtype: string;
  identifier: string;
  registry: string;
  info: string;
  profile: IccInfo | null;
}

export interface PageGeometry {
  page: number;
  media: Rect;
  crop: Rect | null;
  trim: Rect | null;
  bleed: Rect | null;
  art: Rect | null;
  rotate: number;
  userUnit: number;
  /** Distance from trim to bleed on each side (points), when both are known. */
  bleedAmounts: { left: number; bottom: number; right: number; top: number } | null;
}

export interface PreflightReport {
  profile: PreflightProfile;
  pageCount: number;
  pdfVersion: string | null;
  /** What the file says about itself (GTS_PDFXVersion or the XMP packet). A claim, not a result. */
  claimsPdfX: string | null;
  findings: PreflightFinding[];
  inventory: {
    fonts: FontInfo[];
    colourFamilies: Array<{ family: string; pages: number[] }>;
    spotColours: Array<{ name: string; alternate: string; pages: number[] }>;
    iccProfiles: IccInfo[];
    outputIntents: IntentInfo[];
    images: { count: number; minDpi: number | null; maxDpi: number | null; belowMinimum: number };
    transparency: { pages: number[]; softMasks: number; blendModes: string[]; alpha: boolean };
    overprint: { pages: number[]; modes: string[] };
    maxInkPercent: number | null;
    hairlines: number;
  };
  pages: PageGeometry[];
  notes: string[];
  statement: string;
}

const STATEMENT =
  'This is an inspection of what can be read from the file. It is not a PDF/X or PDF/A conformance result: Paperwright has no independent validator for those standards, so no file is labelled conformant, and the PDF/X identification is never written for you. Use a conformance validator (for example veraPDF for PDF/A, or your print provider\'s preflight) before sending a file as PDF/X.';

const STD14 = /^(Times-(Roman|Bold|Italic|BoldItalic)|Helvetica(-(Bold|Oblique|BoldOblique))?|Courier(-(Bold|Oblique|BoldOblique))?|Symbol|ZapfDingbats)$/;

// ---------- ICC ----------

const ICC_SPACES: Record<string, number> = { GRAY: 1, RGB: 3, CMYK: 4, Lab: 3, XYZ: 3, YCbr: 3, Luv: 3, Yxy: 3, HSV: 3, HLS: 3, CMY: 3 };
const ICC_CLASSES: Record<string, string> = { scnr: 'input', mntr: 'display', prtr: 'output', link: 'device link', abst: 'abstract', spac: 'colour space', nmcl: 'named colour' };
const tag4 = (b: Uint8Array, o: number): string => String.fromCharCode(b[o] ?? 0, b[o + 1] ?? 0, b[o + 2] ?? 0, b[o + 3] ?? 0);
const u32 = (b: Uint8Array, o: number): number => (((b[o] ?? 0) << 24) | ((b[o + 1] ?? 0) << 16) | ((b[o + 2] ?? 0) << 8) | (b[o + 3] ?? 0)) >>> 0;

export function parseIcc(bytes: Uint8Array, use: string, expectedN?: number): IccInfo {
  const bad = (problem: string): IccInfo => ({ use, components: 0, space: '', profileClass: '', version: '', description: '', valid: false, problem });
  if (bytes.length < 132) return bad('shorter than an ICC header');
  if (tag4(bytes, 36) !== 'acsp') return bad('does not carry the ICC signature "acsp"');
  const space = tag4(bytes, 16).trim();
  const n = ICC_SPACES[space] ?? ICC_SPACES[tag4(bytes, 16)] ?? 0;
  const profileClass = ICC_CLASSES[tag4(bytes, 12)] ?? tag4(bytes, 12);
  const version = `${bytes[8] ?? 0}.${(bytes[9] ?? 0) >> 4}`;
  let description = '';
  const count = u32(bytes, 128);
  for (let i = 0; i < Math.min(count, 200); i++) {
    const e = 132 + i * 12;
    if (e + 12 > bytes.length) break;
    if (tag4(bytes, e) !== 'desc') continue;
    const off = u32(bytes, e + 4);
    const size = u32(bytes, e + 8);
    if (off + 12 > bytes.length) break;
    const type = tag4(bytes, off);
    if (type === 'desc') {
      const len = u32(bytes, off + 8);
      description = new TextDecoder('latin1').decode(bytes.subarray(off + 12, Math.min(off + 12 + Math.max(len - 1, 0), bytes.length)));
    } else if (type === 'mluc') {
      const records = u32(bytes, off + 8);
      if (records > 0) {
        const len = u32(bytes, off + 20);
        const so = u32(bytes, off + 24);
        const raw = bytes.subarray(off + so, Math.min(off + so + len, bytes.length));
        const chars: number[] = [];
        for (let k = 0; k + 1 < raw.length; k += 2) chars.push(((raw[k] ?? 0) << 8) | (raw[k + 1] ?? 0));
        description = String.fromCharCode(...chars);
      }
    }
    void size;
    break;
  }
  const info: IccInfo = { use, components: n, space, profileClass, version, description: description.trim(), valid: true };
  if (n === 0) return { ...info, valid: false, problem: `unknown colour space "${space}"` };
  if (expectedN !== undefined && n !== expectedN) return { ...info, valid: false, problem: `the profile has ${n} components but the file says ${expectedN}` };
  const declared = u32(bytes, 0);
  if (declared !== bytes.length && declared > 0 && Math.abs(declared - bytes.length) > 3) info.problem = `the profile header says ${declared} bytes but ${bytes.length} are stored`;
  return info;
}

function streamBytes(ctx: PDFContext, obj: PDFObject | undefined): Uint8Array | null {
  const s = resolve(ctx, obj);
  if (!(s instanceof PDFRawStream)) return null;
  try {
    return decodePDFRawStream(s).decode();
  } catch {
    return null;
  }
}

// ---------- helpers ----------

function inherited(ctx: PDFContext, page: PDFDict, key: string): PDFObject | undefined {
  let d: PDFDict | undefined = page;
  for (let i = 0; d && i < 40; i++) {
    const v = d.get(N(key));
    if (v !== undefined) return v;
    d = dictOf(ctx, d.get(N('Parent')));
  }
  return undefined;
}
function boxOf(ctx: PDFContext, page: PDFDict, key: string, inherit: boolean): Rect | null {
  if (!inherit) return readBox(ctx, page, key);
  const v = arrayOf(ctx, inherited(ctx, page, key));
  if (!v || v.size() !== 4) return null;
  const n = items(v).map((o) => numberOf(ctx, o));
  if (n.some((x) => x === undefined)) return null;
  const [a, b, c, d] = n as number[];
  return { x0: Math.min(a as number, c as number), y0: Math.min(b as number, d as number), x1: Math.max(a as number, c as number), y1: Math.max(b as number, d as number) };
}
const inside = (inner: Rect, outer: Rect, tol = 0.01): boolean => inner.x0 >= outer.x0 - tol && inner.y0 >= outer.y0 - tol && inner.x1 <= outer.x1 + tol && inner.y1 <= outer.y1 + tol;
const same = (a: Rect, b: Rect): boolean => Math.abs(a.x0 - b.x0) < 0.01 && Math.abs(a.y0 - b.y0) < 0.01 && Math.abs(a.x1 - b.x1) < 0.01 && Math.abs(a.y1 - b.y1) < 0.01;
const fmt = (n: number): string => String(Math.round(n * 100) / 100);
const mm = (pt: number): string => `${fmt((pt / 72) * 25.4)} mm`;

type Matrix = [number, number, number, number, number, number];
const mul = (a: Matrix, b: Matrix): Matrix => [
  a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3], a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3], a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5],
];

interface CsInfo {
  family: string;
  /** Spot colour names (Separation / DeviceN). */
  spots?: string[];
  alternate?: string;
  icc?: { n: number; bytes: Uint8Array | null; ref: string };
}

const FILTER_OF = (ctx: PDFContext, d: PDFDict): string[] => {
  const f = resolve(ctx, d.get(N('Filter')));
  if (f instanceof PDFName) return [f.decodeText()];
  if (f instanceof PDFArray) return items(f).map((x) => nameOf(ctx, x)?.decodeText() ?? '?');
  return [];
};

export function preflightDocument(doc: PDFDocument, pdfBytes: Uint8Array, options: PreflightOptions): PreflightReport {
  const ctx = doc.context;
  const profile = options.profile;
  const x = profile !== 'print';
  const minDpi = options.minImageDpi ?? 150;
  const maxInk = (options.maxInkPercent ?? 300) / 100;
  const pages = currentPages(ctx, doc.catalog);
  const findings: PreflightFinding[] = [];
  const notes: string[] = [];
  const add = (f: Omit<PreflightFinding, 'id'>): void => {
    findings.push({ ...f, id: `${f.code}:${f.page ?? 'doc'}:${findings.length}` });
  };
  const sev = (print: PreflightSeverity, pdfx: PreflightSeverity): PreflightSeverity => (x ? pdfx : print);
  const profileLabel = { print: 'print', pdfx1a: 'PDF/X-1a', pdfx3: 'PDF/X-3', pdfx4: 'PDF/X-4' }[profile];

  // --- header, identification ---
  const head = new TextDecoder('latin1').decode(pdfBytes.subarray(0, Math.min(pdfBytes.length, 1024)));
  const pdfVersion = /%PDF-(\d\.\d)/.exec(head)?.[1] ?? null;
  const info = dictOf(ctx, ctx.trailerInfo.Info);
  let claimsPdfX = textOf(ctx, info?.get(N('GTS_PDFXVersion'))) ?? null;
  const meta = streamBytes(ctx, doc.catalog.get(N('Metadata')));
  if (!claimsPdfX && meta) {
    const m = /pdfxid:GTS_PDFXVersion(?:>|=")([^<"]+)/.exec(new TextDecoder('utf-8', { fatal: false }).decode(meta));
    if (m) claimsPdfX = m[1] ?? null;
  }
  if (claimsPdfX) add({ code: 'claims-pdfx', severity: 'info', category: 'pdfx', message: `The file says it is ${claimsPdfX}. That is the file's own claim: Paperwright cannot validate it.` });
  else if (x) add({ code: 'no-pdfx-identification', severity: 'warning', category: 'pdfx', message: `The file does not identify itself as ${profileLabel} (GTS_PDFXVersion). Paperwright does not add that identification, because it would state a conformance that cannot be validated here.` });
  if (x && pdfVersion) {
    const max = profile === 'pdfx4' ? 1.6 : 1.4;
    if (Number(pdfVersion) > max) add({ code: 'pdf-version', severity: 'error', category: 'pdfx', message: `The file is PDF ${pdfVersion}; ${profileLabel} files are PDF ${max} or earlier.` });
  }
  const title = (textOf(ctx, info?.get(N('Title'))) ?? '').trim();
  if (x && !title) add({ code: 'no-title', severity: 'error', category: 'pdfx', message: `The document has no title; ${profileLabel} requires one.` });
  const trapped = nameOf(ctx, info?.get(N('Trapped')))?.decodeText();
  if (trapped !== 'True' && trapped !== 'False') {
    add({ code: 'trapped-unset', severity: sev('info', 'error'), category: 'pdfx', message: `The Trapped setting is ${trapped ?? 'missing'}. ${x ? `${profileLabel} requires True or False.` : 'Printers like to know whether trapping has been done.'}`, fix: 'trapped' });
  }
  if (x && !ctx.trailerInfo.ID) add({ code: 'no-file-id', severity: 'warning', category: 'pdfx', message: 'The file has no identifier (ID in the trailer), which PDF/X files carry.' });

  // --- document features ---
  const names = dictOf(ctx, doc.catalog.get(N('Names')));
  if (names?.has(N('EmbeddedFiles'))) add({ code: 'embedded-files', severity: sev('info', 'warning'), category: 'pdfx', message: 'The file has embedded attachments, which PDF/X files do not carry.' });
  const openAction = dictOf(ctx, doc.catalog.get(N('OpenAction')));
  const jsNames = names?.has(N('JavaScript'));
  if (jsNames || nameOf(ctx, openAction?.get(N('S')))?.decodeText() === 'JavaScript' || dictOf(ctx, doc.catalog.get(N('AA')))) {
    add({ code: 'javascript', severity: sev('warning', 'error'), category: 'pdfx', message: 'The file contains JavaScript or actions that run on events; printing workflows do not allow them.' });
  }
  if (doc.catalog.has(N('OCProperties'))) {
    add({ code: 'layers', severity: profile === 'pdfx4' ? 'info' : sev('info', 'error'), category: 'pdfx', message: profile === 'pdfx4' ? 'The file has layers (optional content); make sure only the layers to print are visible.' : `The file has layers (optional content), which ${x ? `${profileLabel} does not allow` : 'some output workflows flatten or ignore'}.` });
  }
  const acro = dictOf(ctx, doc.catalog.get(N('AcroForm')));
  if (acro && items(arrayOf(ctx, acro.get(N('Fields')))).length > 0) add({ code: 'form-fields', severity: sev('info', 'warning'), category: 'pdfx', message: 'The file has interactive form fields; flatten them before output so they print as drawn.' });

  // --- output intents ---
  const intents: IntentInfo[] = [];
  const icc: IccInfo[] = [];
  const intentProfileRefs = new Set<string>();
  for (const o of items(arrayOf(ctx, doc.catalog.get(N('OutputIntents'))))) {
    const d = dictOf(ctx, o);
    if (!d) continue;
    const subtype = nameOf(ctx, d.get(N('S')))?.decodeText() ?? '';
    let prof: IccInfo | null = null;
    const dest = d.get(N('DestOutputProfile'));
    if (dest !== undefined) {
      const b = streamBytes(ctx, dest);
      const n = numberOf(ctx, dictOf(ctx, dest)?.get(N('N')) ?? (resolve(ctx, dest) as PDFRawStream | undefined)?.dict.get(N('N')));
      prof = b ? parseIcc(b, 'output-intent', n) : { use: 'output-intent', components: 0, space: '', profileClass: '', version: '', description: '', valid: false, problem: 'the profile stream could not be read' };
      if (dest instanceof PDFRef) intentProfileRefs.add(`${subtype}:${refKey(dest)}`);
      icc.push(prof);
    }
    intents.push({ subtype, identifier: textOf(ctx, d.get(N('OutputConditionIdentifier'))) ?? '', registry: textOf(ctx, d.get(N('RegistryName'))) ?? '', info: textOf(ctx, d.get(N('Info'))) ?? '', profile: prof });
  }
  const pdfxIntents = intents.filter((i) => i.subtype === 'GTS_PDFX');
  if (intents.length === 0) {
    add({ code: 'no-output-intent', severity: sev('warning', 'error'), category: 'output-intent', message: x ? `The file has no output intent; ${profileLabel} requires one (the printing condition and, usually, its ICC profile).` : 'The file has no output intent, so the printing condition it was prepared for is not recorded.', fix: 'output-intent' });
  } else if (x && pdfxIntents.length === 0) {
    add({ code: 'no-pdfx-intent', severity: 'error', category: 'output-intent', message: `None of the output intents is of type GTS_PDFX, which ${profileLabel} requires.`, fix: 'output-intent' });
  }
  if ([...intentProfileRefs].filter((k) => k.startsWith('GTS_PDFX:')).length > 1) add({ code: 'intents-differ', severity: 'error', category: 'output-intent', message: 'Several PDF/X output intents use different profiles; they must use the same one.' });
  for (const i of intents) {
    if (i.profile && !i.profile.valid) add({ code: 'intent-profile-invalid', severity: 'error', category: 'output-intent', message: `The ICC profile of the output intent "${i.identifier || i.info}" is not usable: ${i.profile.problem}.`, fix: 'output-intent' });
    else if (i.profile?.problem) add({ code: 'intent-profile-odd', severity: 'warning', category: 'output-intent', message: `The ICC profile of the output intent "${i.identifier || i.info}": ${i.profile.problem}.` });
    if (x && i.subtype === 'GTS_PDFX' && !i.profile && !i.registry) add({ code: 'intent-no-profile', severity: 'warning', category: 'output-intent', message: `The PDF/X output intent "${i.identifier}" has neither an ICC profile nor a registry name, so the printing condition cannot be looked up.` });
    if (x && i.subtype === 'GTS_PDFX' && !i.identifier) add({ code: 'intent-no-identifier', severity: 'error', category: 'output-intent', message: 'A PDF/X output intent has no OutputConditionIdentifier.' });
    if (i.profile?.valid && i.profile.profileClass !== 'output' && i.profile.profileClass !== 'display') add({ code: 'intent-profile-class', severity: 'warning', category: 'output-intent', message: `The output intent profile is a ${i.profile.profileClass} profile; output intents normally use printer (output) or monitor profiles.` });
  }

  // --- pages: geometry ---
  const geometry: PageGeometry[] = [];
  pages.forEach((p, i) => {
    const media = boxOf(ctx, p.node, 'MediaBox', true) ?? { x0: 0, y0: 0, x1: 612, y1: 792 };
    const crop = boxOf(ctx, p.node, 'CropBox', true);
    const trim = boxOf(ctx, p.node, 'TrimBox', false);
    const bleed = boxOf(ctx, p.node, 'BleedBox', false);
    const art = boxOf(ctx, p.node, 'ArtBox', false);
    const rotate = numberOf(ctx, inherited(ctx, p.node, 'Rotate')) ?? 0;
    const userUnit = numberOf(ctx, p.node.get(N('UserUnit'))) ?? 1;
    const amounts = trim && bleed ? { left: trim.x0 - bleed.x0, bottom: trim.y0 - bleed.y0, right: bleed.x1 - trim.x1, top: bleed.y1 - trim.y1 } : null;
    geometry.push({ page: i, media, crop, trim, bleed, art, rotate, userUnit, bleedAmounts: amounts });
    const where = `page ${i + 1}`;
    if (!trim && !art) add({ code: 'no-trim-box', severity: sev('warning', 'error'), category: 'boxes', page: i, message: `Page ${i + 1} has neither a TrimBox nor an ArtBox, so the finished size is not defined${x ? `; ${profileLabel} requires one of them` : ''}.`, fix: 'boxes' });
    if (trim && !inside(trim, media)) add({ code: 'trim-outside-media', severity: 'error', category: 'boxes', page: i, message: `The TrimBox of ${where} reaches outside its MediaBox.`, fix: 'boxes' });
    if (art && !inside(art, media)) add({ code: 'art-outside-media', severity: 'error', category: 'boxes', page: i, message: `The ArtBox of ${where} reaches outside its MediaBox.`, fix: 'boxes' });
    if (crop && !inside(crop, media)) add({ code: 'crop-outside-media', severity: 'warning', category: 'boxes', page: i, message: `The CropBox of ${where} reaches outside its MediaBox (viewers clip it to the MediaBox).`, fix: 'boxes' });
    if (bleed && !inside(bleed, media)) add({ code: 'bleed-outside-media', severity: 'error', category: 'boxes', page: i, message: `The BleedBox of ${where} reaches outside its MediaBox.`, fix: 'boxes' });
    if (trim && bleed && !inside(trim, bleed)) add({ code: 'trim-outside-bleed', severity: 'error', category: 'boxes', page: i, message: `The TrimBox of ${where} is not inside its BleedBox.`, fix: 'boxes' });
    if (trim && !bleed) add({ code: 'no-bleed-box', severity: sev('warning', 'info'), category: 'boxes', page: i, message: `${where[0]?.toUpperCase()}${where.slice(1)} has a TrimBox but no BleedBox, so the bleed is not defined.`, fix: 'bleed' });
    if (amounts) {
      const least = Math.min(amounts.left, amounts.bottom, amounts.right, amounts.top);
      if (least < 8.5) {
        add({ code: 'bleed-small', severity: sev('warning', 'info'), category: 'boxes', page: i, message: `The bleed of ${where} is ${mm(Math.max(least, 0))} on its smallest side (left ${mm(amounts.left)}, bottom ${mm(amounts.bottom)}, right ${mm(amounts.right)}, top ${mm(amounts.top)}). Printers usually ask for 3 mm (about 8.5 pt) or more. Paperwright can set the boxes, but it cannot invent artwork beyond the trim.`, fix: 'bleed' });
      }
    }
    if (userUnit !== 1) add({ code: 'user-unit', severity: sev('warning', 'error'), category: 'boxes', page: i, message: `${where[0]?.toUpperCase()}${where.slice(1)} uses a UserUnit of ${userUnit}, which many output systems ignore.` });
  });
  const sizes = new Set(geometry.map((g) => `${fmt((g.trim ?? g.art ?? g.crop ?? g.media).x1 - (g.trim ?? g.art ?? g.crop ?? g.media).x0)}x${fmt((g.trim ?? g.art ?? g.crop ?? g.media).y1 - (g.trim ?? g.art ?? g.crop ?? g.media).y0)}`));
  if (sizes.size > 1) add({ code: 'mixed-sizes', severity: 'info', category: 'boxes', message: `The pages are not all the same size (${[...sizes].slice(0, 4).join(', ')}${sizes.size > 4 ? ', …' : ''} points).` });

  // --- content walk ---
  const fonts = new Map<string, FontInfo>();
  const families = new Map<string, Set<number>>();
  const spots = new Map<string, { alternate: string; pages: Set<number> }>();
  const spotAlternates = new Map<string, Set<string>>();
  const iccUsed = new Map<string, IccInfo>();
  const blend = new Set<string>();
  const overprintPages = new Set<number>();
  const overprintModes = new Set<string>();
  const transparencyPages = new Set<number>();
  let softMasks = 0;
  let alpha = false;
  let imageCount = 0;
  let minImg: number | null = null;
  let maxImg: number | null = null;
  let lowImg = 0;
  let hairlines = 0;
  let maxInkSeen: number | null = null;
  const seenImages = new Set<string>();
  const seenForms = new Set<string>();
  const forbiddenGs = new Set<string>();
  const psForms = new Set<number>();
  const opi = new Set<number>();

  const noteFamily = (family: string, page: number): void => {
    let s = families.get(family);
    if (!s) families.set(family, (s = new Set()));
    s.add(page);
  };
  const resolveCs = (value: PDFObject | undefined, resources: PDFDict | undefined, depth = 0): CsInfo => {
    const v = resolve(ctx, value);
    if (depth > 6) return { family: 'Unknown' };
    if (v instanceof PDFName) {
      const t = v.decodeText();
      if (t === 'DeviceGray' || t === 'G') return { family: 'DeviceGray' };
      if (t === 'DeviceRGB' || t === 'RGB') return { family: 'DeviceRGB' };
      if (t === 'DeviceCMYK' || t === 'CMYK') return { family: 'DeviceCMYK' };
      if (t === 'Pattern') return { family: 'Pattern' };
      const named = dictOf(ctx, resources?.get(N('ColorSpace')))?.get(N(t));
      return named !== undefined ? resolveCs(named, resources, depth + 1) : { family: 'Unknown' };
    }
    if (v instanceof PDFArray) {
      const a = items(v);
      const kind = nameOf(ctx, a[0])?.decodeText();
      if (kind === 'ICCBased') {
        const s = resolve(ctx, a[1]);
        const n = s instanceof PDFRawStream ? (numberOf(ctx, s.dict.get(N('N'))) ?? 0) : 0;
        const ref = a[1] instanceof PDFRef ? refKey(a[1]) : 'direct';
        return { family: `ICCBased-${n === 1 ? 'Gray' : n === 3 ? 'RGB' : n === 4 ? 'CMYK' : n}`, icc: { n, bytes: streamBytes(ctx, a[1]), ref } };
      }
      if (kind === 'CalGray' || kind === 'CalRGB' || kind === 'Lab') return { family: kind };
      if (kind === 'Indexed' || kind === 'I') {
        const base = resolveCs(a[1], resources, depth + 1);
        return { family: `Indexed(${base.family})`, ...(base.icc ? { icc: base.icc } : {}) };
      }
      if (kind === 'Pattern') return { family: 'Pattern' };
      if (kind === 'Separation') {
        const nm = nameOf(ctx, a[1])?.decodeText() ?? '?';
        const alt = resolveCs(a[2], resources, depth + 1);
        return { family: nm === 'None' ? 'Separation(None)' : 'Separation', spots: nm === 'All' || nm === 'None' ? [] : [nm], ...(nm === 'All' ? { alternate: 'All' } : { alternate: alt.family }) };
      }
      if (kind === 'DeviceN') {
        const nms = items(arrayOf(ctx, a[1])).map((o) => nameOf(ctx, o)?.decodeText() ?? '?');
        const alt = resolveCs(a[2], resources, depth + 1);
        return { family: 'DeviceN', spots: nms.filter((m) => !['Cyan', 'Magenta', 'Yellow', 'Black', 'None'].includes(m)), alternate: alt.family };
      }
    }
    return { family: 'Unknown' };
  };
  const registerCs = (cs: CsInfo, page: number): void => {
    noteFamily(cs.family, page);
    if (cs.spots) {
      for (const name of cs.spots) {
        let e = spots.get(name);
        if (!e) spots.set(name, (e = { alternate: cs.alternate ?? '', pages: new Set() }));
        e.pages.add(page);
        let alts = spotAlternates.get(name);
        if (!alts) spotAlternates.set(name, (alts = new Set()));
        alts.add(cs.alternate ?? '');
      }
    }
    if (cs.icc && !iccUsed.has(cs.icc.ref + cs.icc.n)) {
      iccUsed.set(cs.icc.ref + cs.icc.n, cs.icc.bytes ? parseIcc(cs.icc.bytes, 'colour space', cs.icc.n) : { use: 'colour space', components: cs.icc.n, space: '', profileClass: '', version: '', description: '', valid: false, problem: 'the profile stream could not be read' });
    }
  };
  const fontOf = (resources: PDFDict | undefined, name: string, page: number): void => {
    const raw = dictOf(ctx, resources?.get(N('Font')))?.get(N(name));
    const f = dictOf(ctx, raw);
    if (!f) return;
    const key = raw instanceof PDFRef ? refKey(raw) : `direct:${name}:${page}`;
    let rec = fonts.get(key);
    if (!rec) {
      const subtype = nameOf(ctx, f.get(N('Subtype')))?.decodeText() ?? '?';
      let target = f;
      if (subtype === 'Type0') target = dictOf(ctx, items(arrayOf(ctx, f.get(N('DescendantFonts'))))[0]) ?? f;
      const base = nameOf(ctx, f.get(N('BaseFont')))?.decodeText() ?? name;
      const desc = dictOf(ctx, target.get(N('FontDescriptor')));
      const fileKey = desc ? ['FontFile', 'FontFile2', 'FontFile3'].find((k) => desc.has(N(k))) : undefined;
      let restricted = false;
      if (fileKey === 'FontFile2') {
        const b = streamBytes(ctx, desc?.get(N('FontFile2')));
        if (b) restricted = ttRestricted(b);
      }
      rec = { name: base, subtype, embedded: subtype === 'Type3' ? true : !!fileKey, subset: /^[A-Z]{6}\+/.test(base), restricted, standard14: STD14.test(base.replace(/^[A-Z]{6}\+/, '')), pages: [] };
      fonts.set(key, rec);
    }
    if (!rec.pages.includes(page)) rec.pages.push(page);
  };

  const gsNote = (resources: PDFDict | undefined, name: string, page: number): void => {
    const g = dictOf(ctx, dictOf(ctx, resources?.get(N('ExtGState')))?.get(N(name)));
    if (!g) return;
    const ca = numberOf(ctx, g.get(N('CA')));
    const ca2 = numberOf(ctx, g.get(N('ca')));
    if ((ca !== undefined && ca < 1) || (ca2 !== undefined && ca2 < 1)) {
      alpha = true;
      transparencyPages.add(page);
    }
    const bm = resolve(ctx, g.get(N('BM')));
    const bmName = bm instanceof PDFName ? bm.decodeText() : bm instanceof PDFArray ? (nameOf(ctx, items(bm)[0])?.decodeText() ?? '') : '';
    if (bmName && bmName !== 'Normal' && bmName !== 'Compatible') {
      blend.add(bmName);
      transparencyPages.add(page);
    }
    const sm = resolve(ctx, g.get(N('SMask')));
    if (sm && !(sm instanceof PDFName)) {
      softMasks++;
      transparencyPages.add(page);
    }
    const op = resolve(ctx, g.get(N('OP')));
    const op2 = resolve(ctx, g.get(N('op')));
    const truthy = (o: unknown): boolean => (o as { value?: boolean } | undefined)?.value === true;
    if (truthy(op) || truthy(op2)) {
      overprintPages.add(page);
      overprintModes.add(`${truthy(op) ? 'stroke' : ''}${truthy(op) && truthy(op2) ? '+' : ''}${truthy(op2) ? 'fill' : ''} OPM ${numberOf(ctx, g.get(N('OPM'))) ?? 0}`);
    }
    for (const k of ['TR', 'TR2', 'HT']) {
      const v = resolve(ctx, g.get(N(k)));
      if (v !== undefined && !(v instanceof PDFName && ['Identity', 'Default'].includes(v.decodeText()))) forbiddenGs.add(k);
    }
  };

  const walk = (bytes: Uint8Array, resources: PDFDict | undefined, base: Matrix, page: number, depth: number): void => {
    if (depth > 8) return;
    let ops;
    try {
      ops = parseContent(bytes);
    } catch {
      notes.push(`Page ${page + 1}: part of the content could not be read and was not checked.`);
      return;
    }
    let ctm = base;
    const stack: Matrix[] = [];
    let fillCs: CsInfo = { family: 'DeviceGray' };
    let strokeCs: CsInfo = { family: 'DeviceGray' };
    const num = (a: Array<{ t: string; v?: unknown }>): number[] => a.filter((t) => t.t === 'num').map((t) => t.v as number);
    const tac = (n: number[]): void => {
      if (n.length === 4) {
        const sum = n[0]! + n[1]! + n[2]! + n[3]!;
        if (maxInkSeen === null || sum > maxInkSeen) maxInkSeen = sum;
      }
    };
    for (const op of ops) {
      switch (op.op) {
        case 'q': stack.push(ctm); break;
        case 'Q': ctm = stack.pop() ?? ctm; break;
        case 'cm': if (op.args.length === 6 && op.args.every((a) => a.t === 'num')) ctm = mul(op.args.map((a) => (a.t === 'num' ? a.v : 0)) as Matrix, ctm); break;
        case 'g': case 'G': registerCs({ family: 'DeviceGray' }, page); break;
        case 'rg': case 'RG': registerCs({ family: 'DeviceRGB' }, page); break;
        case 'k': case 'K': registerCs({ family: 'DeviceCMYK' }, page); tac(num(op.args)); break;
        case 'cs': case 'CS': {
          const cs = resolveCs(op.args[0]?.t === 'name' ? PDFName.of(op.args[0].v) : undefined, resources);
          if (op.op === 'cs') fillCs = cs; else strokeCs = cs;
          registerCs(cs, page);
          break;
        }
        case 'sc': case 'scn': case 'SC': case 'SCN': {
          const cs = op.op === 'sc' || op.op === 'scn' ? fillCs : strokeCs;
          const n = num(op.args);
          if (cs.family === 'DeviceCMYK' || cs.family === 'ICCBased-CMYK') tac(n);
          const patternName = op.args.find((a) => a.t === 'name');
          if (patternName && patternName.t === 'name') {
            const pat = dictOf(ctx, dictOf(ctx, resources?.get(N('Pattern')))?.get(N(patternName.v)));
            const shading = dictOf(ctx, pat?.get(N('Shading')));
            if (shading) registerCs(resolveCs(shading.get(N('ColorSpace')), resources), page);
            if (pat && numberOf(ctx, pat.get(N('PatternType'))) === 1) {
              const data = streamBytes(ctx, dictOf(ctx, resources?.get(N('Pattern')))?.get(N(patternName.v)));
              if (data) walk(data, dictOf(ctx, pat.get(N('Resources'))) ?? resources, base, page, depth + 1);
            }
          }
          break;
        }
        case 'sh': {
          const sh = dictOf(ctx, dictOf(ctx, resources?.get(N('Shading')))?.get(N(op.args[0]?.t === 'name' ? op.args[0].v : '')));
          if (sh) registerCs(resolveCs(sh.get(N('ColorSpace')), resources), page);
          break;
        }
        case 'gs': if (op.args[0]?.t === 'name') gsNote(resources, op.args[0].v, page); break;
        case 'w': { const v = num(op.args)[0]; if (v !== undefined && v * Math.sqrt(Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2])) < 0.25) hairlines++; break; }
        case 'Tf': if (op.args[0]?.t === 'name') fontOf(resources, op.args[0].v, page); break;
        case 'BI': imageCount++; break;
        case 'Do': {
          const nm = op.args[0]?.t === 'name' ? op.args[0].v : '';
          const raw = dictOf(ctx, resources?.get(N('XObject')))?.get(N(nm));
          const target = resolve(ctx, raw);
          if (!(target instanceof PDFRawStream)) break;
          const sub = nameOf(ctx, target.dict.get(N('Subtype')))?.decodeText();
          if (sub === 'PS') psForms.add(page);
          if (target.dict.has(N('OPI')) || target.dict.has(N('OPI 1.3')) || target.dict.has(N('OPI 2.0'))) opi.add(page);
          if (sub === 'Image') {
            const key = raw instanceof PDFRef ? refKey(raw) : `direct:${nm}`;
            const w = numberOf(ctx, target.dict.get(N('Width'))) ?? 0;
            const h = numberOf(ctx, target.dict.get(N('Height'))) ?? 0;
            const wPt = Math.hypot(ctm[0], ctm[1]);
            const hPt = Math.hypot(ctm[2], ctm[3]);
            const isMask = (resolve(ctx, target.dict.get(N('ImageMask'))) as { value?: boolean } | undefined)?.value === true;
            const cs = isMask ? ({ family: 'ImageMask' } as CsInfo) : resolveCs(target.dict.get(N('ColorSpace')), resources);
            if (!isMask) registerCs(cs, page);
            const smask = target.dict.get(N('SMask'));
            if (smask !== undefined) {
              softMasks++;
              transparencyPages.add(page);
            }
            if (target.dict.has(N('Alternates'))) opi.add(page);
            const bpc = numberOf(ctx, target.dict.get(N('BitsPerComponent'))) ?? 8;
            if (w > 0 && h > 0 && wPt > 0.01 && hPt > 0.01) {
              const dpi = Math.min(w / (wPt / 72), h / (hPt / 72));
              const bitonal = isMask || bpc === 1;
              const need = bitonal ? Math.max(minDpi * 2, 300) : minDpi;
              imageCount += seenImages.has(`${key}@${page}`) ? 0 : 1;
              seenImages.add(`${key}@${page}`);
              minImg = minImg === null ? dpi : Math.min(minImg, dpi);
              maxImg = maxImg === null ? dpi : Math.max(maxImg, dpi);
              if (dpi < need) {
                lowImg++;
                add({ code: dpi < need / 2 ? 'image-resolution-low' : 'image-resolution-marginal', severity: dpi < need / 2 ? 'error' : 'warning', category: 'images', page, message: `A ${bitonal ? 'black-and-white ' : ''}picture on page ${page + 1} prints at ${Math.round(dpi)} ppi (${w}×${h} pixels at ${fmt(wPt / 72)}×${fmt(hPt / 72)} in); ${Math.round(need)} ppi or more is expected.` });
              }
            }
            if (!isMask && cs.family === 'Unknown') add({ code: 'image-colour-unknown', severity: 'warning', category: 'colour', page, message: `A picture on page ${page + 1} uses a colour space Paperwright could not identify.` });
            const filters = FILTER_OF(ctx, target.dict);
            if (filters.includes('LZWDecode') && x) add({ code: 'lzw', severity: 'info', category: 'images', page, message: `A picture on page ${page + 1} uses LZW compression, which older PDF/X-1a workflows reject.` });
            // total ink in a raw CMYK picture
            if (!isMask && (cs.family === 'DeviceCMYK' || cs.family === 'ICCBased-CMYK') && bpc === 8 && filters.every((f) => f === 'FlateDecode') && w * h <= 25_000_000) {
              const data = streamBytes(ctx, raw);
              if (data && data.length >= w * h * 4) {
                let best = 0;
                const step = Math.max(1, Math.floor((w * h) / 400000));
                for (let p = 0; p < w * h; p += step) {
                  const s = (data[p * 4]! + data[p * 4 + 1]! + data[p * 4 + 2]! + data[p * 4 + 3]!) / 255;
                  if (s > best) best = s;
                }
                if (maxInkSeen === null || best > maxInkSeen) maxInkSeen = best;
              }
            }
          } else if (sub === 'Form') {
            const key = `${raw instanceof PDFRef ? refKey(raw) : nm}@${page}@${ctm.map((q) => q.toFixed(2)).join(',')}`;
            if (seenForms.has(key)) break;
            seenForms.add(key);
            const group = dictOf(ctx, target.dict.get(N('Group')));
            if (group && nameOf(ctx, group.get(N('S')))?.decodeText() === 'Transparency') transparencyPages.add(page);
            const data = streamBytes(ctx, raw);
            if (!data) break;
            const mm6 = items(arrayOf(ctx, target.dict.get(N('Matrix')))).map((v) => numberOf(ctx, v) ?? 0);
            walk(data, dictOf(ctx, target.dict.get(N('Resources'))) ?? resources, mul(mm6.length === 6 ? (mm6 as Matrix) : [1, 0, 0, 1, 0, 0], ctm), page, depth + 1);
          }
          break;
        }
        default: break;
      }
    }
  };

  pages.forEach((p, i) => {
    const resources = dictOf(ctx, inherited(ctx, p.node, 'Resources'));
    const group = dictOf(ctx, p.node.get(N('Group')));
    if (group && nameOf(ctx, group.get(N('S')))?.decodeText() === 'Transparency') {
      // a page group alone does not make the page transparent, but with the page group colour space it is worth listing
      const gcs = group.get(N('CS'));
      if (gcs !== undefined) registerCs(resolveCs(gcs, resources), i);
    }
    try {
      for (const s of pageContentStreams(ctx, p.node)) walk(s.bytes, resources, [1, 0, 0, 1, 0, 0], i, 0);
    } catch {
      notes.push(`Page ${i + 1}: the content could not be read and was not checked.`);
    }
    // annotation appearances: fonts, colours and pictures they draw, and whether they print
    let printing = 0;
    for (const a of items(arrayOf(ctx, p.node.get(N('Annots'))))) {
      const d = dictOf(ctx, a);
      if (!d) continue;
      const sub = nameOf(ctx, d.get(N('Subtype')))?.decodeText();
      if (sub === 'Popup') continue;
      const flags = numberOf(ctx, d.get(N('F'))) ?? 0;
      if ((flags & 4) !== 0 && (flags & 2) === 0 && sub !== 'Link') printing++;
      const ap = dictOf(ctx, d.get(N('AP')));
      const normal = ap?.get(N('N'));
      const n = resolve(ctx, normal);
      const candidates: PDFObject[] = n instanceof PDFRawStream ? [normal as PDFObject] : n instanceof PDFDict ? [...n.values()] : [];
      for (const c of candidates) {
        const st = resolve(ctx, c);
        if (!(st instanceof PDFRawStream)) continue;
        const data = streamBytes(ctx, c);
        if (data) walk(data, dictOf(ctx, st.dict.get(N('Resources'))) ?? resources, [1, 0, 0, 1, 0, 0], i, 1);
      }
    }
    if (printing > 0) add({ code: 'annotations-print', severity: sev('info', 'warning'), category: 'document', page: i, message: `Page ${i + 1} has ${printing} annotation${printing === 1 ? '' : 's'} (comments, stamps or form fields) that will print. Remove or flatten ${printing === 1 ? 'it' : 'them'} if they should not appear in the output.` });
  });

  // --- findings from the content ---
  for (const f of fonts.values()) {
    const pg = f.pages.map((p) => p + 1).join(', ');
    if (!f.embedded) {
      add({ code: 'font-not-embedded', severity: 'error', category: 'fonts', page: f.pages[0] as number, message: `The font ${f.name} is not embedded (pages ${pg}).${f.standard14 ? ' It is one of the 14 standard fonts, which viewers supply themselves but output devices may not.' : ' The printer will substitute another font and the text will reflow or change shape.'}` });
    } else if (f.restricted) {
      add({ code: 'font-licence', severity: 'warning', category: 'fonts', page: f.pages[0] as number, message: `The font ${f.name} is embedded, but its licence bits say embedding is restricted (pages ${pg}); check that you may distribute it.` });
    }
    if (f.subtype === 'Type3') add({ code: 'font-type3', severity: 'info', category: 'fonts', page: f.pages[0] as number, message: `${f.name} is a Type 3 font (drawn as small graphics): it prints, but hinting and some output devices treat it differently.` });
  }
  for (const [family, set] of families) {
    const pg = [...set].sort((a, b) => a - b);
    if (family === 'Unknown') add({ code: 'colour-unknown', severity: 'warning', category: 'colour', page: pg[0] as number, message: 'Some colours use a colour space Paperwright could not identify.' });
    if (family === 'DeviceRGB' || family === 'ICCBased-RGB' || family === 'CalRGB') {
      add({ code: 'rgb-colour', severity: profile === 'pdfx1a' ? 'error' : profile === 'print' ? 'warning' : 'info', category: 'colour', page: pg[0] as number, message: `${family === 'DeviceRGB' ? 'Device RGB' : family} colours are used on page${pg.length === 1 ? '' : 's'} ${pg.map((p) => p + 1).join(', ')}. ${profile === 'pdfx1a' ? 'PDF/X-1a allows only gray, CMYK and spot colours.' : 'RGB is converted to CMYK at output; the result depends on the printer\'s conversion. Convert in the source application for predictable colour.'}` });
    }
    if (profile === 'pdfx1a' && (family.startsWith('ICCBased') || family === 'CalRGB' || family === 'CalGray' || family === 'Lab')) {
      add({ code: 'colour-not-allowed', severity: 'error', category: 'colour', page: pg[0] as number, message: `${family} is used on page${pg.length === 1 ? '' : 's'} ${pg.map((p) => p + 1).join(', ')}; PDF/X-1a does not allow ICC-based, calibrated or Lab colours.` });
    }
    if (family === 'Lab') add({ code: 'lab-colour', severity: 'info', category: 'colour', page: pg[0] as number, message: 'Lab colours are used; check how the output device converts them.' });
  }
  for (const p of iccUsed.values()) {
    icc.push(p);
    if (!p.valid) add({ code: 'icc-invalid', severity: 'error', category: 'colour', message: `An embedded ICC colour profile is not usable: ${p.problem}.` });
  }
  for (const [name, alts] of spotAlternates) {
    if (alts.size > 1) add({ code: 'spot-inconsistent', severity: 'warning', category: 'colour', message: `The spot colour ${name} is defined with different alternate colour spaces (${[...alts].join(', ')}); it may print inconsistently.` });
  }
  if (spots.size > 0) add({ code: 'spot-colours', severity: 'info', category: 'colour', message: `Spot colours used: ${[...spots.keys()].join(', ')}. Each prints on its own plate.` });
  if (spots.has('Registration') ) add({ code: 'registration-colour', severity: 'info', category: 'colour', message: 'The Registration colour is used; it prints on every plate (normally for crop and registration marks only).' });
  if (maxInkSeen !== null && maxInkSeen > maxInk + 0.001) add({ code: 'ink-coverage', severity: 'warning', category: 'colour', message: `Total ink reaches ${Math.round(maxInkSeen * 100)} % (C+M+Y+K); the limit set for this check is ${Math.round(maxInk * 100)} %. Coated sheet-fed offset usually allows 300–330 %, uncoated and newsprint less. (Checked: vector colours and uncompressed or Flate CMYK pictures; JPEG pictures are not decoded.)` });
  const tpages = [...transparencyPages].sort((a, b) => a - b);
  if (tpages.length > 0) {
    const hard = profile === 'pdfx1a' || profile === 'pdfx3';
    add({ code: 'transparency', severity: hard ? 'error' : 'info', category: 'transparency', page: tpages[0] as number, message: `Transparency is used on page${tpages.length === 1 ? '' : 's'} ${tpages.map((p) => p + 1).join(', ')} (${[alpha ? 'opacity below 100 %' : '', blend.size ? `blend modes ${[...blend].join(', ')}` : '', softMasks ? `${softMasks} soft mask${softMasks === 1 ? '' : 's'}` : ''].filter(Boolean).join('; ') || 'transparency groups'}). ${hard ? `${profileLabel} does not allow transparency: use Flatten transparency (pictures replace it, then run this check again) or flatten it in the source application.` : 'The output device must support transparency, or it must be flattened before printing.'}` });
  }
  if (overprintPages.size > 0) add({ code: 'overprint', severity: 'info', category: 'graphics', page: [...overprintPages][0] as number, message: `Overprint is set on page${overprintPages.size === 1 ? '' : 's'} ${[...overprintPages].sort((a, b) => a - b).map((p) => p + 1).join(', ')} (${[...overprintModes].join('; ')}). Check it on an overprint preview before printing; the preview in Paperwright does not simulate it.` });
  if (hairlines > 0) add({ code: 'hairlines', severity: 'warning', category: 'graphics', message: `${hairlines} line${hairlines === 1 ? '' : 's'} thinner than 0.25 pt (including zero-width lines, which print as thin as the device can). Thin lines can disappear or print unevenly.` });
  if (forbiddenGs.size > 0) add({ code: 'transfer-functions', severity: sev('warning', 'error'), category: 'graphics', message: `Transfer functions or halftones are set (${[...forbiddenGs].join(', ')}); ${x ? `${profileLabel} does not allow them` : 'they change tone values at output'}.` });
  if (psForms.size > 0) add({ code: 'postscript-xobject', severity: sev('warning', 'error'), category: 'graphics', page: [...psForms][0] as number, message: 'The file contains PostScript XObjects, which are not allowed in PDF/X and are ignored by many viewers.' });
  if (opi.size > 0) add({ code: 'opi', severity: sev('warning', 'error'), category: 'images', page: [...opi][0] as number, message: 'The file contains OPI links or alternate images (placeholders for high-resolution pictures); resolve them before output.' });
  if (pages.length === 0) notes.push('The document has no pages.');
  if (x) notes.push(`${profileLabel} has more requirements than the ones checked here; passing these checks does not make a file ${profileLabel}.`);

  const order = { error: 0, warning: 1, info: 2 } as const;
  findings.sort((a, b) => order[a.severity] - order[b.severity] || (a.page ?? -1) - (b.page ?? -1));
  return {
    profile,
    pageCount: pages.length,
    pdfVersion,
    claimsPdfX,
    findings,
    inventory: {
      fonts: [...fonts.values()].sort((a, b) => a.name.localeCompare(b.name)),
      colourFamilies: [...families.entries()].map(([family, s]) => ({ family, pages: [...s].sort((a, b) => a - b) })).sort((a, b) => a.family.localeCompare(b.family)),
      spotColours: [...spots.entries()].map(([name, v]) => ({ name, alternate: v.alternate, pages: [...v.pages].sort((a, b) => a - b) })),
      iccProfiles: icc,
      outputIntents: intents,
      images: { count: imageCount, minDpi: minImg === null ? null : Math.round(minImg), maxDpi: maxImg === null ? null : Math.round(maxImg), belowMinimum: lowImg },
      transparency: { pages: tpages, softMasks, blendModes: [...blend], alpha },
      overprint: { pages: [...overprintPages].sort((a, b) => a - b), modes: [...overprintModes] },
      maxInkPercent: maxInkSeen === null ? null : Math.round(maxInkSeen * 100),
      hairlines,
    },
    pages: geometry,
    notes,
    statement: STATEMENT,
  };
}

/** OS/2 fsType: bit 1 (0x0002) means the font must not be embedded; 0x0200 means bitmap-only embedding. */
function ttRestricted(b: Uint8Array): boolean {
  if (b.length < 12) return false;
  const tables = ((b[4] ?? 0) << 8) | (b[5] ?? 0);
  for (let i = 0; i < Math.min(tables, 64); i++) {
    const e = 12 + i * 16;
    if (e + 16 > b.length) break;
    if (tag4(b, e) === 'OS/2') {
      const off = u32(b, e + 8);
      if (off + 10 > b.length) return false;
      const fs = ((b[off + 8] ?? 0) << 8) | (b[off + 9] ?? 0);
      return (fs & 0x0002) !== 0 || (fs & 0x0200) !== 0;
    }
  }
  return false;
}
