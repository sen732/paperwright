/**
 * Other formats to PDF: pictures and text without any outside program, office documents through the local LibreOffice. Output is read
 * back by poppler (text, images, page boxes), and the pictures are compared byte for byte with the originals.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import sharp from 'sharp';
import { imagesToPdf, jpegOrientation, textIsDrawable, textToPdf } from '../../src/engine/convert/import';
import { locateSoffice, officeStatus, officeToPdf, versionProgram } from '../../src/main/convert/soffice';
import { have } from '../support/ocr-fixtures';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-imp-t-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
let n = 0;
const file = (bytes: Uint8Array | string, ext = 'pdf'): string => {
  const f = path.join(dir, `f${n++}.${ext}`);
  fs.writeFileSync(f, bytes);
  return f;
};
const text = (f: string): string => spawnSync('pdftotext', ['-raw', '-enc', 'UTF-8', f, '-'], { encoding: 'utf8' }).stdout;
const info = (f: string, page = 1): string => spawnSync('pdfinfo', ['-box', '-f', String(page), '-l', String(page), f], { encoding: 'utf8' }).stdout;
const py = (code: string, ...args: string[]): string => {
  const r = spawnSync('python3', ['-I', '-c', code, ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout;
};
const hasPy = (m: string): boolean => spawnSync('python3', ['-I', '-c', `import ${m}`]).status === 0;
const soffice = have('soffice');

/** A picture whose four quarters have different colours, so a wrong turn is seen. */
async function quadrants(w: number, h: number): Promise<import("sharp").Sharp> {
  const q = (c: string, left: number, top: number) => ({ input: { create: { width: w / 2, height: h / 2, channels: 3 as const, background: c } }, left, top });
  return sharp({ create: { width: w, height: h, channels: 3, background: '#000000' } }).composite([q('#ff0000', 0, 0), q('#00ff00', w / 2, 0), q('#0000ff', 0, h / 2), q('#ffff00', w / 2, h / 2)]);
}
const cornerColours = async (png: Buffer): Promise<string[]> => {
  const { data, info: i } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
  const px = (x: number, y: number): string => [0, 1, 2].map((k) => ((data[(y * i.width + x) * i.channels + k] as number) > 127 ? 'f' : '0')).join('');
  return [px(5, 5), px(i.width - 6, 5), px(5, i.height - 6), px(i.width - 6, i.height - 6)];
};

describe('pictures to PDF', () => {
  it('embeds PNG and JPEG unchanged, one per page, on fitted or standard pages', async (t) => {
    if (!have('pdfimages')) return t.skip('poppler missing');
    const png = await (await quadrants(400, 300)).png().toBuffer();
    const jpg = await (await quadrants(300, 400)).jpeg({ quality: 90 }).toBuffer();
    const fit = await imagesToPdf([{ name: 'a.png', kind: 'png', data: new Uint8Array(png) }, { name: 'b.jpg', kind: 'jpeg', data: new Uint8Array(jpg) }], { pageSize: 'fit', margin: 0 });
    const f = file(fit.bytes);
    assert.match(info(f), /Pages:\s+2/);
    assert.match(info(f), /Page\s+1 size:\s+400 x 300/);
    assert.match(info(f, 2), /Page\s+2 size:\s+300 x 400/);
    // the JPEG is stored as it was: poppler extracts exactly the same bytes
    const out = path.join(dir, 'ex');
    spawnSync('pdfimages', ['-all', f, out]);
    const files = fs.readdirSync(dir).filter((x) => x.startsWith('ex-'));
    const jpegOut = files.find((x) => x.endsWith('.jpg'));
    assert.ok(jpegOut, files.join(','));
    assert.equal(Buffer.compare(fs.readFileSync(path.join(dir, jpegOut)), jpg), 0, 'the JPEG data is the very same bytes');
    const a4 = await imagesToPdf([{ name: 'a.png', kind: 'png', data: new Uint8Array(png) }], { pageSize: 'a4', margin: 36 });
    const g = file(a4.bytes);
    assert.match(info(g), /Page\s+1 size:\s+841\.\d+ x 595\.\d+/, 'a wide picture gets a landscape A4 page');
    await assert.rejects(imagesToPdf([{ name: 'x.png', kind: 'png', data: new Uint8Array([1, 2, 3]) }], { pageSize: 'fit', margin: 0 }), /could not be read/);
    await assert.rejects(imagesToPdf([], { pageSize: 'fit', margin: 0 }));
  });

  it('turns a picture the way the camera said (EXIF orientation) without touching its pixels', async (t) => {
    if (!have('pdftoppm')) return t.skip('poppler missing');
    for (const orientation of [1, 3, 6, 8]) {
      const base = await (await quadrants(400, 200)).jpeg({ quality: 95 }).withMetadata({ orientation }).toBuffer();
      assert.equal(jpegOrientation(new Uint8Array(base)), orientation);
      const r = await imagesToPdf([{ name: 'p.jpg', kind: 'jpeg', data: new Uint8Array(base) }], { pageSize: 'fit', margin: 0 });
      const f = file(r.bytes);
      const png = spawnSync('pdftoppm', ['-r', '72', '-png', '-singlefile', f, path.join(dir, `o${orientation}`)]);
      assert.equal(png.status, 0);
      const shown = fs.readFileSync(path.join(dir, `o${orientation}.png`));
      // what a viewer that honours the orientation shows
      const expected = await sharp(base).rotate().png().toBuffer();
      const a = await sharp(shown).metadata();
      const b = await sharp(expected).metadata();
      assert.deepEqual([a.width, a.height], [b.width, b.height], `orientation ${orientation}: size`);
      assert.deepEqual(await cornerColours(shown), await cornerColours(expected), `orientation ${orientation}: the corners are where they should be`);
    }
  });
});

describe('text to PDF', () => {
  const o = { pageSize: 'a4' as const, fontSize: 11, monospace: false, margin: 54 };
  it('wraps, paginates and keeps every line, checked by poppler', async () => {
    const lines = Array.from({ length: 120 }, (_, i) => `Line ${i + 1}: ${'word '.repeat(i % 25)}end`);
    const r = await textToPdf(lines.join('\n') + '\n\fNew page after a form feed', o);
    const f = file(r.bytes);
    const pages = Number(/Pages:\s+(\d+)/.exec(info(f))?.[1]);
    assert.ok(pages >= 3, `pages ${pages}`);
    const got = text(f).replace(/\s+/g, ' ');
    const want = lines.join(' ').replace(/\s+/g, ' ');
    assert.ok(got.includes(want.slice(0, 2000)), 'the first lines are the same');
    assert.ok(got.includes('Line 120') && got.includes('New page after a form feed'));
    assert.equal(r.replaced, 0);
    // a very long word is broken instead of running off the page
    const w = await textToPdf('x'.repeat(400), o);
    assert.ok(/x{20}/.test(text(file(w.bytes))));
  });
  it('says how many characters it could not draw', async () => {
    assert.equal(await textIsDrawable('café naïve Zürich €'), true);
    assert.equal(await textIsDrawable('日本語'), false);
    const r = await textToPdf('Hello 日本語 world', o);
    assert.equal(r.replaced, 3);
    assert.match(r.warnings[0] ?? '', /3 characters/);
    assert.ok(text(file(r.bytes)).includes('Hello ??? world'));
  });
});

describe('office documents to PDF with the local converter', () => {
  it('converts Word, Excel, PowerPoint, RTF, HTML and OpenDocument files and reports the text it can read back', async (t) => {
    if (!soffice || !hasPy('docx') || !hasPy('openpyxl') || !hasPy('pptx')) return t.skip('LibreOffice or the python office libraries are missing');
    const s = await officeStatus();
    assert.ok(s.available && s.version);
    py('import docx,openpyxl,pptx,sys\nd=docx.Document();d.add_heading("Contract heading",1);d.add_paragraph("Payable within thirty days, Zürich.");d.save(sys.argv[1]+"/a.docx")\nw=openpyxl.Workbook();ws=w.active;ws.append(["Item","Cost"]);ws.append(["Widget",12.5]);w.save(sys.argv[1]+"/b.xlsx")\np=pptx.Presentation();sl=p.slides.add_slide(p.slide_layouts[0]);sl.shapes.title.text="Slide title here";p.save(sys.argv[1]+"/c.pptx")', dir);
    fs.writeFileSync(path.join(dir, 'd.rtf'), String.raw`{\rtf1\ansi Rich text body}`);
    fs.writeFileSync(path.join(dir, 'e.html'), '<html><body><h1>Web page title</h1><p>Paragraph text.</p></body></html>');
    const cases: Array<[string, string]> = [['a', 'docx'], ['b', 'xlsx'], ['c', 'pptx'], ['d', 'rtf'], ['e', 'html']];
    const expect: Record<string, RegExp> = { a: /Contract heading[\s\S]*Payable within thirty days, Zürich\./, b: /Item\s+Cost[\s\S]*Widget\s+12\.5/, c: /Slide title here/, d: /Rich text body/, e: /Web page title[\s\S]*Paragraph text\./ };
    for (const [stem, ext] of cases) {
      const pdf = await officeToPdf(new Uint8Array(fs.readFileSync(path.join(dir, `${stem}.${ext}`))), ext);
      assert.equal(Buffer.from(pdf.subarray(0, 5)).toString(), '%PDF-');
      const f = file(pdf);
      assert.equal(spawnSync('qpdf', ['--check', f]).status, 0, `${ext} output is a valid PDF`);
      assert.match(text(f), expect[stem] as RegExp, `${ext}: ${text(f).slice(0, 200)}`);
    }
  });

  it('refuses unsupported types and damaged files with a reason, and can be cancelled', async (t) => {
    if (!soffice) return t.skip('LibreOffice missing');
    await assert.rejects(officeToPdf(new Uint8Array([1, 2, 3]), 'exe'), /not converted/);
    await assert.rejects(officeToPdf(new Uint8Array(0), 'docx'), /empty/);
    await assert.rejects(officeToPdf(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0, 255, 254, 253]), 'docx'), /could not read|did not produce/);
    const c = new AbortController();
    const p = officeToPdf(new Uint8Array(Buffer.from('<html><body>x</body></html>')), 'html', { signal: c.signal });
    setTimeout(() => c.abort(), 50);
    await assert.rejects(p, /cancel/i);
    // the converter and everything it started are gone (nothing keeps running after Cancel)
    await new Promise((r) => setTimeout(r, 1500));
    const left =
      process.platform === 'win32'
        ? (spawnSync('powershell', ['-NoProfile', '-Command', "Get-CimInstance Win32_Process -Filter \"Name like 'soffice%'\" | Where-Object { $_.CommandLine -like '*paperwright-office-*' } | ForEach-Object { $_.ProcessId }"], { encoding: 'utf8' }).stdout ?? '').trim()
        : (spawnSync('pgrep', ['-f', 'paperwright-office-.*profile'], { encoding: 'utf8' }).stdout ?? '').trim();
    assert.equal(left, '', `converter processes still running: ${left}`);
  });

  it('does not reach out to the network for linked pictures or pages, and leaves no temporary files behind', async (t) => {
    if (!soffice) return t.skip('LibreOffice missing');
    const hits: string[] = [];
    const srv = http.createServer((q, r) => {
      hits.push(`${q.method} ${q.url}`);
      r.writeHead(404);
      r.end();
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as { port: number }).port;
    try {
      const before = fs.readdirSync(os.tmpdir()).filter((x) => x.startsWith('paperwright-office-')).length;
      const html = `<html><body><p>Remote content</p><img src="http://127.0.0.1:${port}/picture.png"><link rel="stylesheet" href="http://127.0.0.1:${port}/style.css"></body></html>`;
      const pdf = await officeToPdf(new Uint8Array(Buffer.from(html)), 'html');
      assert.ok(text(file(pdf)).includes('Remote content'));
      if (hasPy('docx')) {
        py('import docx,sys\nd=docx.Document();d.add_paragraph("x");d.save(sys.argv[1])', path.join(dir, 'base.docx'));
        const out = py(`import zipfile,sys
zin=zipfile.ZipFile(sys.argv[1]);zout=zipfile.ZipFile(sys.argv[2],'w')
for it in zin.infolist():
    data=zin.read(it.filename)
    if it.filename=='word/_rels/document.xml.rels':
        data=data.replace(b'</Relationships>',b'<Relationship Id="rIdX" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="http://127.0.0.1:${port}/linked.png" TargetMode="External"/></Relationships>')
    if it.filename=='word/document.xml':
        pic=b'<w:p><w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><wp:extent cx="914400" cy="914400"/><wp:docPr id="9" name="x"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="9" name="x"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:link="rIdX"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="914400" cy="914400"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>'
        data=data.replace(b'<w:sectPr',pic+b'<w:sectPr',1)
    zout.writestr(it,data)
zout.close()
print("ok")`, path.join(dir, 'base.docx'), path.join(dir, 'linked.docx'));
        assert.equal(out.trim(), 'ok');
        await officeToPdf(new Uint8Array(fs.readFileSync(path.join(dir, 'linked.docx'))), 'docx');
      }
      assert.deepEqual(hits, [], 'no request reached the network');
      assert.ok(fs.readdirSync(os.tmpdir()).filter((x) => x.startsWith('paperwright-office-')).length <= before, 'the private working folder was removed');
    } finally {
      srv.close();
    }
  });

  it('asks the console twin soffice.com for the version on Windows (soffice.exe waits for Enter in a console window)', async () => {
    const all = (): boolean => true;
    const none = (): boolean => false;
    assert.equal(versionProgram('C:\\LO\\program\\soffice.exe', 'win32', all), 'C:\\LO\\program\\soffice.com');
    assert.equal(versionProgram('C:\\LO\\program\\SOFFICE.EXE', 'win32', all), 'C:\\LO\\program\\SOFFICE.com');
    assert.equal(versionProgram('C:\\LO\\program\\soffice.exe', 'win32', none), 'C:\\LO\\program\\soffice.exe');
    assert.equal(versionProgram('/usr/bin/soffice', 'linux', all), '/usr/bin/soffice');
    if (process.platform === 'win32' && soffice) {
      // the real installed program: before the fix this took the full 60 s and said the converter could not be started
      const started = Date.now();
      const s = await officeStatus();
      assert.ok(s.available, s.message);
      assert.match(s.version, /^\d+\.\d+/);
      assert.ok(Date.now() - started < 30_000, `the version check took ${Date.now() - started} ms`);
    }
  });

  it('says plainly when no converter is installed', async () => {
    assert.equal(locateSoffice({ env: { PATH: '' } as NodeJS.ProcessEnv, platform: 'win32', resourcesPath: '/nonexistent' }), null);
    const s = await officeStatus({ env: { PATH: '/nonexistent', PAPERWRIGHT_SOFFICE: '/nonexistent/soffice' } as NodeJS.ProcessEnv, platform: 'win32', resourcesPath: '/nonexistent' });
    if (!s.available) assert.match(s.message, /No office converter was found|could not be started/);
  });
});
