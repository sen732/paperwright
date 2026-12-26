import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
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
    assert.deepEqual([...ALL_IPC_CHANNELS].sort(), [
      'paperwright:close-file',
      'paperwright:convert-cancel',
      'paperwright:convert-office',
      'paperwright:convert-status',
      'paperwright:export-file',
      'paperwright:export-files',
      'paperwright:export-more-files',
      'paperwright:export-pdf',
      'paperwright:export-pdf-parts',
      'paperwright:forget-recent',
      'paperwright:get-preferences',
      'paperwright:list-fonts',
      'paperwright:list-recent',
      'paperwright:locate-recent',
      'paperwright:ocr-cancel',
      'paperwright:ocr-recognize',
      'paperwright:ocr-status',
      'paperwright:open-pdf-files',
      'paperwright:open-recent',
      'paperwright:pick-convert-files',
      'paperwright:pick-data-file',
      'paperwright:pick-pdf-file',
      'paperwright:pick-pdf-files',
      'paperwright:print',
      'paperwright:read-font',
      'paperwright:recovery-discard',
      'paperwright:recovery-forget',
      'paperwright:recovery-list',
      'paperwright:recovery-open',
      'paperwright:recovery-write',
      'paperwright:report-dirty-count',
      'paperwright:report-open-documents',
      'paperwright:restore-session',
      'paperwright:save-file',
      'paperwright:save-file-as',
      'paperwright:search-index',
      'paperwright:set-preferences',
      'paperwright:take-launch-files',
    ]);
    for (const channel of ALL_IPC_CHANNELS) assert.match(channel, /^paperwright:/);
  });

  it('validates open-file results strictly', () => {
    const data = new Uint8Array([1]);
    assert.equal(isOpenPdfFilesResult({ canceled: true, files: [] }), true);
    assert.equal(
      isOpenPdfFilesResult({ canceled: false, files: [{ ok: true, fileId: 'a'.repeat(32), name: 'a.pdf', size: 1, data }] }),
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
    assert.equal(isOpenPdfFilesResult({ canceled: false, files: [{ ok: true, fileId: 'x', name: 'a', size: 1, data: 'str' }] }), false);
    assert.equal(isOpenPdfFilesResult({ canceled: false, files: [42] }), false);
    assert.equal(isOpenPdfFilesResult({ canceled: false, files: [{ ok: true, name: 'a', size: 1, data }] }), false, 'a file without a handle');
  });
});

// ---------------------------------------------------------------------------------------------
// Regression: Windows drive-letter / absolute-path injection (found by the owner's Windows run).
//
// `paperwright://app/C:/Windows/win.ini` was resolved to `<root>\\C:\\Windows\\win.ini`. That is
// lexically inside the root (so the old prefix check passed) but it embeds a drive-letter segment.
// The independent `path.relative` check in the test above flagged it. These tests run the SAME
// rules for Windows and POSIX path semantics on any platform, via the resolver's `pathApi`.
// ---------------------------------------------------------------------------------------------

const RULE_SETS: Array<[string, typeof path.win32 | typeof path.posix, string]> = [
  ['win32 rules', path.win32, 'C:\\opt\\app\\renderer'],
  ['posix rules', path.posix, '/opt/app/renderer'],
];

const EXPLOIT = 'paperwright://app/C:/Windows/win.ini';

const ATTACKS: string[] = [
  EXPLOIT, // the exact input from the Windows report
  `${APP_ORIGIN}/C:/Windows/win.ini`,
  `${APP_ORIGIN}/c:/windows/win.ini`,
  `${APP_ORIGIN}/C%3A/Windows/win.ini`,
  `${APP_ORIGIN}/C%3a%5cWindows%5cwin.ini`,
  `${APP_ORIGIN}/%43%3A/Windows/win.ini`,
  `${APP_ORIGIN}/C:`,
  `${APP_ORIGIN}/C:Windows/win.ini`, // drive-relative form
  `${APP_ORIGIN}//server/share/x`, // UNC-style, forward slashes
  `${APP_ORIGIN}/%5C%5Cserver%5Cshare%5Cx`, // UNC-style, encoded backslashes
  `${APP_ORIGIN}/\\\\server\\share\\x`,
  `${APP_ORIGIN}/%2F%2Fserver/share/x`,
  `${APP_ORIGIN}/\\\\?\\C:\\Windows\\win.ini`, // extended-length path prefix
  `${APP_ORIGIN}/%5C%5C%3F%5CC%3A%5CWindows%5Cwin.ini`,
  `${APP_ORIGIN}/..%2fsecret`,
  `${APP_ORIGIN}/..%2Fsecret`,
  `${APP_ORIGIN}/a/..%2f..%2fsecret`,
  `${APP_ORIGIN}/..%5csecret`,
  `${APP_ORIGIN}/..%5C..%5Csecret`,
  `${APP_ORIGIN}/a/..\\..\\secret`,
  `${APP_ORIGIN}/a\\..\\..\\secret`,
  `${APP_ORIGIN}/a%00b`,
  `${APP_ORIGIN}/%00`,
  `${APP_ORIGIN}/%`,
  `${APP_ORIGIN}/%E0%A4%A`, // malformed UTF-8 escape
  `${APP_ORIGIN}/%zz`,
  // NTFS alternate data streams and Windows device names/aliases
  `${APP_ORIGIN}/index.html:stream`,
  `${APP_ORIGIN}/index.html::$DATA`,
  `${APP_ORIGIN}/con`,
  `${APP_ORIGIN}/CON.txt`,
  `${APP_ORIGIN}/NUL`,
  `${APP_ORIGIN}/aux.js`,
  `${APP_ORIGIN}/com1`,
  `${APP_ORIGIN}/LPT9.html`,
  `${APP_ORIGIN}/pdfjs/con/x`,
  `${APP_ORIGIN}/index.html.`, // Windows strips a trailing dot
  `${APP_ORIGIN}/index.html%20`, // ... and a trailing space
  `${APP_ORIGIN}/a%3Cb`,
  `${APP_ORIGIN}/a*b`,
  'paperwright://user:pw@app/index.html', // credentials in the authority
];

/**
 * Dot-segment forms that the WHATWG URL parser itself collapses BEFORE the resolver sees them
 * (checked against `new URL(...).pathname`): the parser cannot climb above the root of the URL, so
 * `/../secret` and its %2e spellings become `/secret`. The result must be exactly the contained file,
 * never anything above the root. (Encoded SLASHES, `..%2f`, are not collapsed and are in ATTACKS.)
 */
const COLLAPSED_BY_URL_PARSER: Array<[string, string[]]> = [
  ['/..', ['index.html']],
  ['/../secret', ['secret']],
  ['/%2e%2e/secret', ['secret']],
  ['/.%2e/secret', ['secret']],
  ['/%2e./secret', ['secret']],
  ['/a/../../secret', ['secret']],
  ['/a/b/../../../../secret', ['secret']],
];

describe('resolveAppAsset: drive-letter, UNC and absolute-path injection', () => {
  for (const [label, rules, root] of RULE_SETS) {
    it(`refuses the exact reported exploit under ${label}`, () => {
      assert.equal(resolveAppAsset(root, EXPLOIT, rules), null);
    });

    it(`refuses every attack input under ${label}`, () => {
      for (const url of ATTACKS) {
        assert.equal(resolveAppAsset(root, url, rules), null, `${url} must be refused under ${label}`);
      }
    });

    it(`maps parser-collapsed dot segments to exactly the contained file under ${label}`, () => {
      for (const [urlPath, parts] of COLLAPSED_BY_URL_PARSER) {
        assert.equal(
          resolveAppAsset(root, `${APP_ORIGIN}${urlPath}`, rules),
          rules.resolve(root, ...parts),
          `${urlPath} under ${label}`,
        );
      }
    });

    it(`never returns a path outside the root for any attack input under ${label}`, () => {
      for (const url of ATTACKS) {
        const resolved = resolveAppAsset(root, url, rules);
        if (resolved === null) continue;
        const relative = rules.relative(rules.resolve(root), resolved);
        assert.ok(relative !== '' && !relative.startsWith('..') && !rules.isAbsolute(relative), `${url} -> ${resolved}`);
      }
    });

    it(`still serves legitimate assets inside the root under ${label}`, () => {
      const root0 = rules.resolve(root);
      const cases: Array<[string, string[]]> = [
        ['/', ['index.html']],
        ['/index.html', ['index.html']],
        ['/app.js', ['app.js']],
        ['/styles.css', ['styles.css']],
        ['/pdfjs/pdf.worker.min.mjs', ['pdfjs', 'pdf.worker.min.mjs']],
        ['/pdfjs/cmaps/Adobe-Japan1-UCS2.bcmap', ['pdfjs', 'cmaps', 'Adobe-Japan1-UCS2.bcmap']],
        ['/pdfjs/standard_fonts/FoxitSans.pfb', ['pdfjs', 'standard_fonts', 'FoxitSans.pfb']],
        ['/my%20file.pdf', ['my file.pdf']],
        ['/%D0%B0%D0%B1.js', ['\u0430\u0431.js']],
      ];
      for (const [urlPath, parts] of cases) {
        assert.equal(resolveAppAsset(root, `${APP_ORIGIN}${urlPath}`, rules), rules.resolve(root0, ...parts), urlPath);
      }
    });
  }

  it('decodes once only: a double-encoded traversal stays a literal, contained file name', () => {
    for (const [, rules, root] of RULE_SETS) {
      const resolved = resolveAppAsset(root, `${APP_ORIGIN}/%252e%252e%252fsecret`, rules);
      assert.equal(resolved, rules.resolve(root, '%2e%2e%2fsecret'));
      assert.equal(resolveAppAsset(root, `${APP_ORIGIN}/%255c..%255csecret`, rules), rules.resolve(root, '%5c..%5csecret'));
    }
  });

  it('accepts every real pdf.js asset file name that the build copies (the new rules do not break them)', () => {
    const require = createRequire(import.meta.url);
    const pdfjsDir = path.dirname(require.resolve('pdfjs-dist/package.json'));
    const walk = (dir: string, base: string[]): string[][] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? walk(path.join(dir, e.name), [...base, e.name]) : [[...base, e.name]],
      );
    const files = ['cmaps', 'standard_fonts', 'wasm', 'iccs'].flatMap((d) => walk(path.join(pdfjsDir, d), ['pdfjs', d]));
    assert.ok(files.length > 100, `found ${files.length} asset files`);
    for (const [, rules, root] of RULE_SETS) {
      for (const parts of files) {
        const url = `${APP_ORIGIN}/${parts.map(encodeURIComponent).join('/')}`;
        assert.equal(resolveAppAsset(root, url, rules), rules.resolve(root, ...parts), url);
      }
    }
  });
});

describe('resolveAppAsset against the real file system (this platform)', () => {
  it('never lets any attack input reach a secret file placed next to the root', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pw secure é '));
    try {
      const root = path.join(base, 'renderer');
      fs.mkdirSync(root);
      fs.writeFileSync(path.join(root, 'index.html'), 'APP');
      fs.writeFileSync(path.join(base, 'secret.txt'), 'SECRET');
      const absoluteSecret = path.join(base, 'secret.txt').replace(/\\/g, '/');
      const attacks = [
        ...ATTACKS,
        `${APP_ORIGIN}/../secret.txt`, // collapsed by the URL parser to <root>/secret.txt, which does not exist
        `${APP_ORIGIN}/%2e%2e%2fsecret.txt`,
        `${APP_ORIGIN}/${encodeURI(absoluteSecret)}`, // the secret's absolute path, drive letter included on Windows
        `${APP_ORIGIN}/${absoluteSecret.replace(/^\//, '')}`,
      ];
      for (const url of attacks) {
        const resolved = resolveAppAsset(root, url);
        if (resolved === null) continue;
        let content: string | null = null;
        try {
          content = fs.readFileSync(resolved, 'utf8');
        } catch {
          /* not readable is fine */
        }
        assert.notEqual(content, 'SECRET', `${url} -> ${resolved} served the secret`);
      }
      assert.equal(fs.readFileSync(resolveAppAsset(root, `${APP_ORIGIN}/index.html`) ?? '', 'utf8'), 'APP');
    } finally {
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
