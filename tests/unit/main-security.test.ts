import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  APP_ENTRY_URL,
  APP_ORIGIN,
  buildContentSecurityPolicy,
  isAllowedNavigation,
  isTrustedSender,
  mimeTypeFor,
  resolveAppAsset,
  securityHeaders,
} from '../../src/main/security';
import { ALL_IPC_CHANNELS, IPC_CHANNELS, isOpenPdfFilesResult } from '../../src/shared/ipc';

// Resolved for the current platform: '/opt/app/renderer' on POSIX, 'C:\\opt\\app\\renderer' on Windows.
const ROOT = path.resolve('/opt/app/renderer');
const SECRET = path.resolve(ROOT, '..', 'secret');

describe('Content-Security-Policy', () => {
  const csp = buildContentSecurityPolicy();
  const directives = Object.fromEntries(
    csp.split(';').map((d) => {
      const [name, ...values] = d.trim().split(/\s+/);
      return [name, values];
    }),
  ) as Record<string, string[]>;

  it('denies everything by default', () => {
    assert.deepEqual(directives['default-src'], ["'none'"]);
  });

  it('never allows remote origins, unsafe-eval or unsafe-inline', () => {
    assert.doesNotMatch(csp, /https?:/);
    // Exact quoted tokens: 'wasm-unsafe-eval' (WebAssembly only, needed by pdf.js
    // image decoders) is deliberately allowed and is NOT JavaScript eval.
    assert.doesNotMatch(csp, /'unsafe-eval'/);
    assert.doesNotMatch(csp, /'unsafe-inline'/);
    assert.doesNotMatch(csp, /\*/);
  });

  it('blocks plugins, framing, base-uri and form posts', () => {
    assert.deepEqual(directives['object-src'], ["'none'"]);
    assert.deepEqual(directives['frame-src'], ["'none'"]);
    assert.deepEqual(directives['frame-ancestors'], ["'none'"]);
    assert.deepEqual(directives['base-uri'], ["'none'"]);
    assert.deepEqual(directives['form-action'], ["'none'"]);
  });

  it('permits only what pdf.js needs: own scripts, workers, wasm, blob/data images', () => {
    assert.deepEqual(directives['script-src'], ["'self'", "'wasm-unsafe-eval'"]);
    assert.deepEqual(directives['worker-src'], ["'self'"]);
    assert.ok(directives['img-src']?.includes('blob:'));
    assert.deepEqual(directives['connect-src'], ["'self'"]);
  });

  it('is attached to responses together with other hardening headers', () => {
    const headers = securityHeaders();
    assert.equal(headers['content-security-policy'], csp);
    assert.equal(headers['x-content-type-options'], 'nosniff');
  });
});

describe('navigation and sender checks', () => {
  it('allows only the app origin', () => {
    assert.equal(isAllowedNavigation(APP_ENTRY_URL), true);
    assert.equal(isAllowedNavigation(`${APP_ORIGIN}/other.html`), true);
    assert.equal(isAllowedNavigation('https://example.com/'), false);
    assert.equal(isAllowedNavigation('file:///etc/passwd'), false);
    assert.equal(isAllowedNavigation('http://paperwright.app/'), false);
    assert.equal(isAllowedNavigation(`${APP_ORIGIN}.evil.com/`), false);
    assert.equal(isAllowedNavigation(`${APP_ORIGIN}@evil.com/`), false);
  });

  it('trusts IPC only from app frames', () => {
    assert.equal(isTrustedSender(APP_ENTRY_URL), true);
    assert.equal(isTrustedSender('https://example.com'), false);
    assert.equal(isTrustedSender(''), false);
    assert.equal(isTrustedSender(null), false);
    assert.equal(isTrustedSender(undefined), false);
  });
});

describe('resolveAppAsset (path traversal protection)', () => {
  it('maps normal requests to files inside the root', () => {
    assert.equal(resolveAppAsset(ROOT, `${APP_ORIGIN}/index.html`), path.join(ROOT, 'index.html'));
    assert.equal(
      resolveAppAsset(ROOT, `${APP_ORIGIN}/pdfjs/cmaps/a.bcmap`),
      path.join(ROOT, 'pdfjs', 'cmaps', 'a.bcmap'),
    );
    assert.equal(resolveAppAsset(ROOT, `${APP_ORIGIN}/`), path.join(ROOT, 'index.html'));
  });

  it('rejects other origins and schemes', () => {
    assert.equal(resolveAppAsset(ROOT, 'https://app/index.html'), null);
    assert.equal(resolveAppAsset(ROOT, 'paperwright://evil/index.html'), null);
    assert.equal(resolveAppAsset(ROOT, 'not a url'), null);
  });

  it('rejects traversal in every encoding', () => {
    const attempts = [
      `${APP_ORIGIN}/../secret`,
      `${APP_ORIGIN}/%2e%2e/secret`,
      `${APP_ORIGIN}/%2E%2E%2Fsecret`,
      `${APP_ORIGIN}/a/../../secret`,
      `${APP_ORIGIN}/..%5csecret`,
      `${APP_ORIGIN}/a%00b`,
      `${APP_ORIGIN}/%`,
      // Windows-specific shapes: a drive letter or backslashes smuggled into the path.
      `${APP_ORIGIN}/C:/Windows/win.ini`,
      `${APP_ORIGIN}/C%3A%5CWindows%5Cwin.ini`,
      `${APP_ORIGIN}/..%5C..%5Csecret`,
    ];
    for (const url of attempts) {
      const resolved = resolveAppAsset(ROOT, url);
      assert.ok(
        resolved === null || resolved.startsWith(`${ROOT}${path.sep}`),
        `${url} resolved outside the root: ${resolved}`,
      );
      if (resolved !== null) {
        // Independent containment check: the path relative to the root must not climb out or be absolute.
        const relative = path.relative(ROOT, resolved);
        assert.ok(relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative), `${url} -> ${relative}`);
      }
      assert.notEqual(resolved, SECRET);
    }
  });

  it('never resolves to the root directory itself', () => {
    assert.notEqual(resolveAppAsset(ROOT, `${APP_ORIGIN}/.`), ROOT);
  });
});

describe('mimeTypeFor', () => {
  it('serves wasm and modules with correct types', () => {
    assert.equal(mimeTypeFor('x.wasm'), 'application/wasm');
    assert.match(mimeTypeFor('app.js'), /javascript/);
    assert.match(mimeTypeFor('worker.mjs'), /javascript/);
    assert.match(mimeTypeFor('a.css'), /css/);
    assert.equal(mimeTypeFor('unknown.bin'), 'application/octet-stream');
  });
});

describe('IPC contract', () => {
  it('exposes exactly the documented channels, all namespaced', () => {
    assert.deepEqual(ALL_IPC_CHANNELS, [IPC_CHANNELS.openPdfFiles]);
    for (const channel of ALL_IPC_CHANNELS) assert.match(channel, /^paperwright:/);
  });

  it('validates open-file results strictly', () => {
    const data = new Uint8Array([1]);
    assert.equal(isOpenPdfFilesResult({ canceled: true, files: [] }), true);
    assert.equal(
      isOpenPdfFilesResult({ canceled: false, files: [{ ok: true, name: 'a.pdf', size: 1, data }] }),
      true,
    );
    assert.equal(
      isOpenPdfFilesResult({
        canceled: false,
        files: [{ ok: false, name: 'b.pdf', code: 'not-a-pdf', message: 'no' }],
      }),
      true,
    );
    assert.equal(isOpenPdfFilesResult(null), false);
    assert.equal(isOpenPdfFilesResult({ canceled: 'no', files: [] }), false);
    assert.equal(isOpenPdfFilesResult({ canceled: false, files: [{ ok: true, name: 'a' }] }), false);
    assert.equal(isOpenPdfFilesResult({ canceled: false, files: [{ ok: true, name: 'a', size: 1, data: 'str' }] }), false);
    assert.equal(isOpenPdfFilesResult({ canceled: false, files: [42] }), false);
  });
});
