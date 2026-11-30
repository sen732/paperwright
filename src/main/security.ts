/**
 * Electron-free security policy: the app origin, Content-Security-Policy,
 * navigation and IPC-sender checks, and safe resolution of app asset URLs.
 * Kept pure so it can be unit-tested without Electron.
 */

import path from 'node:path';

export const APP_SCHEME = 'paperwright';
export const APP_HOST = 'app';
export const APP_ORIGIN = `${APP_SCHEME}://${APP_HOST}`;
export const APP_ENTRY_URL = `${APP_ORIGIN}/index.html`;

/**
 * The renderer may only load code and data from the app itself. Nothing is
 * fetched from the network; `connect-src 'self'` still allows the app's own
 * scheme (pdf.js fetches its bundled fonts, CMaps and WASM decoders from it).
 */
export function buildContentSecurityPolicy(): string {
  return [
    "default-src 'none'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "worker-src 'self'",
    "style-src 'self'",
    "img-src 'self' data: blob:",
    "font-src 'self' data: blob:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-src 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

/** Only pages of the app itself may be navigated to. */
export function isAllowedNavigation(url: string): boolean {
  return url === APP_ORIGIN || url.startsWith(`${APP_ORIGIN}/`);
}

/** IPC requests are only honoured from frames served by the app origin. */
export function isTrustedSender(frameUrl: string | null | undefined): boolean {
  if (!frameUrl) return false;
  return isAllowedNavigation(frameUrl);
}

/** The subset of `node:path` the resolver uses; `path.win32` and `path.posix` both satisfy it. */
export type PathRules = Pick<typeof path, 'resolve' | 'relative' | 'isAbsolute' | 'sep'>;

/** Windows reserved device names: opening one never reaches a file, wherever it appears in a path. */
const WINDOWS_DEVICE_NAME = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])$/i;

/**
 * One URL path segment is accepted only if it is a plain file or directory NAME on every platform.
 * This is deliberately platform-independent, so the same requests are accepted or refused on
 * Windows and Linux and the rules can be tested anywhere.
 *
 * Rejected: "." and ".."; ":" (a Windows drive letter such as "C:", or an NTFS alternate data
 * stream such as "file:stream"); backslashes; control characters; characters Windows forbids in
 * names (< > " | ? *); a trailing "." or space (Windows silently strips them, so "x." names "x");
 * and Windows device names (CON, NUL, COM1, ... with or without an extension).
 */
function isPlainSegment(segment: string): boolean {
  if (segment === '' || segment === '.' || segment === '..') return false;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f:\\<>"|?*]/.test(segment)) return false;
  if (/[. ]$/.test(segment)) return false;
  const base = segment.split('.')[0] ?? '';
  return !WINDOWS_DEVICE_NAME.test(base.replace(/ +$/, ''));
}

/**
 * Maps a request URL to an absolute file inside `rootDir`, or null if the URL
 * is for another origin, malformed, or could name anything but a plain path below the root.
 *
 * Defence in depth, in this order:
 *  1. origin check;
 *  2. the URL path is decoded ONCE (a second decoding is never applied, so "%252e" stays literal);
 *  3. it is split into segments and every segment must be a plain name (`isPlainSegment`), which
 *     rules out drive letters, UNC-style and absolute-path injection, "..", and backslashes before
 *     any path function sees them;
 *  4. the joined path is resolved with the platform's own path rules, and containment is decided by
 *     `path.relative(root, resolved)` (case-insensitive on Windows, drive-aware), not by a string
 *     prefix.
 *
 * `pathApi` exists so the Windows rules can be tested on any platform; production uses the default.
 */
export function resolveAppAsset(
  rootDir: string,
  requestUrl: string,
  pathApi: PathRules = path,
): string | null {
  let url: URL;
  try {
    url = new URL(requestUrl);
  } catch {
    return null;
  }
  if (url.protocol !== `${APP_SCHEME}:` || url.hostname !== APP_HOST) return null;
  if (url.username !== '' || url.password !== '') return null;

  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return null;
  }
  if (pathname === '' || pathname === '/') pathname = '/index.html';
  if (!pathname.startsWith('/')) return null;

  const segments = pathname.slice(1).split('/');
  if (!segments.every(isPlainSegment)) return null;

  const root = pathApi.resolve(rootDir);
  const resolved = pathApi.resolve(root, ...segments);
  const relative = pathApi.relative(root, resolved);
  if (
    relative === '' ||
    relative === '..' ||
    relative.startsWith(`..${pathApi.sep}`) ||
    pathApi.isAbsolute(relative)
  ) {
    return null;
  }
  return resolved;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.map': 'application/json; charset=utf-8',
};

export function mimeTypeFor(file: string): string {
  return MIME_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
}

/** Headers applied to every response served by the app protocol. */
export function securityHeaders(): Record<string, string> {
  return {
    'content-security-policy': buildContentSecurityPolicy(),
    'x-content-type-options': 'nosniff',
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-resource-policy': 'same-origin',
  };
}
