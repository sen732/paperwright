/**
 * pdf.js asset directories (CMaps, standard fonts, WASM, ICC profiles) in the Node engine.
 *
 * Windows failure being pinned (owner-reported, 45 tests): every open failed with
 * `Invalid factory url: "C:\...\pdfjs-dist\cmaps\" must include trailing slash`, because the
 * directory string ended with the platform separator (a backslash on Windows) and pdf.js requires a
 * forward slash. These tests check the contract itself, and that pdf.js really reads the files.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { describe, it } from 'node:test';
import { createNodePdfEngine, nodeAssetUrls, toPdfJsDirectory } from '../../src/engine/node/node-engine';

describe('toPdfJsDirectory', () => {
  it('ends with a forward slash and has no backslash for Windows paths, including spaces and non-ASCII', () => {
    const cases: Array<[string, string]> = [
      ['C:\\Users\\Test User\\paperwright\\node_modules\\pdfjs-dist\\cmaps', 'C:/Users/Test User/paperwright/node_modules/pdfjs-dist/cmaps/'],
      ['C:\\Users\\Test User\\Документы\\p é\\wasm\\', 'C:/Users/Test User/Документы/p é/wasm/'],
      ['\\\\server\\share\\pdfjs\\iccs', '//server/share/pdfjs/iccs/'],
      ['D:\\a\\b\\\\', 'D:/a/b/'],
    ];
    for (const [input, expected] of cases) {
      const result = toPdfJsDirectory(input, '\\');
      assert.equal(result, expected);
      assert.ok(result.endsWith('/') && !result.includes('\\'));
    }
  });

  it('leaves POSIX paths alone, including a backslash that is part of a file name', () => {
    assert.equal(toPdfJsDirectory('/home/test user/pdfjs/cmaps', '/'), '/home/test user/pdfjs/cmaps/');
    assert.equal(toPdfJsDirectory('/home/odd\\name/cmaps/', '/'), '/home/odd\\name/cmaps/');
  });
});

describe('the Node engine asset directories on this platform', () => {
  const urls = nodeAssetUrls();

  it('satisfy the pdf.js contract: a string ending in a forward slash, still a filesystem path', () => {
    for (const [name, value] of Object.entries(urls)) {
      assert.ok(value.endsWith('/'), `${name} must end with "/": ${value}`);
      assert.ok(!value.startsWith('file:'), `${name} must stay a filesystem path (pdf.js passes it to fs.readFile)`);
    }
  });

  it('point at real directories whose files can be read by appending a name, as pdf.js does', async () => {
    for (const [name, value] of Object.entries(urls)) {
      const entries = (await fs.readdir(value, { withFileTypes: true })).filter((e) => e.isFile());
      assert.ok(entries.length > 0, `${name}: ${value} has files`);
      const bytes = await fs.readFile(`${value}${entries[0]!.name}`);
      assert.ok(bytes.length > 0, `${name}: read ${entries[0]!.name}`);
    }
  });
});

/** A one-page PDF whose only text uses a NON-embedded Japanese font with a predefined CMap. */
function cmapPdf(): Uint8Array {
  const stream = 'BT /F1 24 Tf 20 40 Td <00480065006C006C006F> Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type0 /BaseFont /HeiseiMin-W3 /Encoding /UniJIS-UCS2-H /DescendantFonts [6 0 R] >>',
    '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /HeiseiMin-W3 /CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 2 >> /DW 1000 >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  out += offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

describe('pdf.js really reads its local assets (offline)', () => {
  it('decodes text that needs a CMap read from the local cmaps directory', async () => {
    const session = await createNodePdfEngine().open(cmapPdf());
    try {
      assert.equal((await session.getText(1)).trim(), 'Hello');
    } finally {
      await session.destroy();
    }
  });

  it('control: with the CMap directory missing, the same file does NOT decode, so the test is sensitive', async () => {
    const broken = createNodePdfEngine({ ...nodeAssetUrls(), cMapUrl: '/definitely/not/a/real/dir/cmaps/' });
    const session = await broken.open(cmapPdf());
    try {
      assert.notEqual((await session.getText(1)).trim(), 'Hello');
    } finally {
      await session.destroy();
    }
  });

  it('rejects a directory string without a trailing forward slash, exactly as on Windows before the fix', async () => {
    const backslashStyle = createNodePdfEngine({ ...nodeAssetUrls(), cMapUrl: 'C:\\pdfjs-dist\\cmaps\\' });
    await assert.rejects(() => backslashStyle.open(cmapPdf()), /trailing slash/);
  });
});
