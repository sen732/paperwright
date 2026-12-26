/**
 * Font files the tests read directly, wherever this machine keeps them: the Linux package locations, Windows' font folders, and the
 * folders in PAPERWRIGHT_TEST_FONT_DIRS (separated by the platform's path separator), searched down to the file name. The path is
 * returned with forward slashes, so it can be written into a Python string as it is. Throws, naming the file, when none is found.
 */
import fs from 'node:fs';
import path from 'node:path';

const LINUX: Record<string, string[]> = {
  'DejaVuSans.ttf': ['/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'],
  'Inter-Regular.otf': ['/usr/share/fonts/opentype/inter/Inter-Regular.otf'],
};

function find(dir: string, name: string, depth: number): string | null {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const e of entries) if (e.isFile() && e.name.toLowerCase() === name.toLowerCase()) return path.join(dir, e.name);
  if (depth > 0) for (const e of entries) if (e.isDirectory()) {
    const f = find(path.join(dir, e.name), name, depth - 1);
    if (f) return f;
  }
  return null;
}

export function testFont(name: string): string {
  for (const p of LINUX[name] ?? []) if (fs.existsSync(p)) return p;
  const dirs = (process.env.PAPERWRIGHT_TEST_FONT_DIRS ?? '').split(path.delimiter).filter(Boolean);
  if (process.platform === 'win32') {
    dirs.push(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'Fonts'));
    if (process.env.LOCALAPPDATA) dirs.push(path.join(process.env.LOCALAPPDATA, 'Microsoft', 'Windows', 'Fonts'));
  }
  for (const d of dirs) {
    const f = find(d, name, 4);
    if (f) return f.replace(/\\/g, '/');
  }
  throw new Error(`${name} is needed by this test and was not found (Linux font folders, Windows font folders, PAPERWRIGHT_TEST_FONT_DIRS)`);
}
