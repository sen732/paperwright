/**
 * The typefaces installed on this computer. Only names and small tables are read for the list; a font file goes to the window when
 * text is set in it. The window names a font by an id from the list, never by a path, so it cannot ask for other files.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { makeError } from '../shared/errors';
import { firstFontOffset, readFontInfo, tableDirectory, type FontFileInfo } from '../shared/font-names';
import { IPC_CHANNELS, validateFontIdArgs, type InstalledFontFamily } from '../shared/ipc';
import type { IpcHandler } from './ipc-handlers';
import { isTrustedSender } from './security';

const MAX_FILES = 6000;
const MAX_FONT_BYTES = 60 * 1024 * 1024;

/** The folders where this system keeps fonts, those of the computer first and those of the person after. */
export function fontFolders(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string): string[] {
  if (platform === 'win32') return [path.join(env.WINDIR ?? 'C:\\Windows', 'Fonts'), ...(env.LOCALAPPDATA ? [path.join(env.LOCALAPPDATA, 'Microsoft', 'Windows', 'Fonts')] : [])];
  if (platform === 'darwin') return ['/System/Library/Fonts', '/Library/Fonts', path.join(home, 'Library', 'Fonts')];
  return ['/usr/share/fonts', '/usr/local/share/fonts', path.join(home, '.local', 'share', 'fonts'), path.join(home, '.fonts')];
}

async function fontFiles(folder: string, out: string[], depth = 0): Promise<void> {
  let entries;
  try {
    entries = await fs.readdir(folder, { withFileTypes: true });
  } catch {
    return; // not there, or not readable
  }
  for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (out.length >= MAX_FILES) return;
    const p = path.join(folder, e.name);
    if (e.isDirectory() && depth < 5) await fontFiles(p, out, depth + 1);
    else if ((e.isFile() || e.isSymbolicLink()) && /\.(ttf|otf|ttc)$/i.test(e.name)) out.push(p);
  }
}

/** Names and style of a font file, or null when it cannot be used (damaged, a symbol font, or not allowed in documents). */
export async function inspectFont(file: string): Promise<FontFileInfo | null> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(file, 'r');
    const read = async (position: number, length: number): Promise<Uint8Array> => {
      const b = new Uint8Array(length);
      const { bytesRead } = await (handle as fs.FileHandle).read(b, 0, length, position);
      return b.subarray(0, bytesRead);
    };
    const start = firstFontOffset(await read(0, 16));
    const dir = tableDirectory(await read(start, 12 + 200 * 16));
    if (!dir) return null;
    const some = new Map<string, Uint8Array>();
    for (const [tag, most] of [['name', 262144], ['OS/2', 128], ['cmap', 1024]] as const) {
      const r = dir.get(tag);
      if (r) some.set(tag, await read(r.offset, Math.min(r.length, most)));
    }
    const info = readFontInfo((tag) => some.get(tag) ?? null);
    const cmap = some.get('cmap');
    if (!info || info.problem || !cmap || cmap.length < 4) return null;
    const v = new DataView(cmap.buffer, cmap.byteOffset, cmap.byteLength);
    // a symbol font has no table of ordinary (Unicode) letters
    let letters = false;
    for (let i = 0; i < v.getUint16(2) && 4 + i * 8 + 8 <= cmap.length; i++) {
      const platform = v.getUint16(4 + i * 8);
      const encoding = v.getUint16(6 + i * 8);
      if (platform === 0 || (platform === 3 && (encoding === 1 || encoding === 10))) letters = true;
    }
    return letters && (dir.has('glyf') || dir.has('CFF ')) ? info : null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export interface FontLibrary {
  list(): Promise<InstalledFontFamily[]>;
  read(id: string): Promise<Uint8Array | null>;
}

export function createFontLibrary(folders: readonly string[]): FontLibrary {
  const paths = new Map<string, string>();
  let listed: Promise<InstalledFontFamily[]> | null = null;

  const build = async (): Promise<InstalledFontFamily[]> => {
    const files: string[] = [];
    for (const f of folders) await fontFiles(f, files);
    const found: Array<{ file: string; info: FontFileInfo }> = [];
    let next = 0;
    await Promise.all(
      Array.from({ length: 8 }, async () => {
        while (next < files.length) {
          const file = files[next++] as string;
          const info = await inspectFont(file);
          if (info) found.push({ file, info });
        }
      }),
    );
    found.sort((a, b) => (a.file < b.file ? -1 : 1));
    const families = new Map<string, Array<{ file: string; info: FontFileInfo }>>();
    for (const f of found) families.set(f.info.family, [...(families.get(f.info.family) ?? []), f]);
    const out: InstalledFontFamily[] = [];
    for (const [family, members] of families) {
      const entry: InstalledFontFamily = { family, names: {}, ids: {} };
      for (const [key, bold, italic] of [['regular', false, false], ['bold', true, false], ['italic', false, true], ['boldItalic', true, true]] as const) {
        const target = bold ? 700 : 400;
        // the weight nearest to ordinary or bold; condensed and other narrow styles only when there is nothing else
        const score = (m: { info: FontFileInfo }): number => Math.abs(m.info.weight - target) + (/cond|narrow|extended|expanded/i.test(m.info.style) ? 500 : 0);
        const best = members.filter((m) => m.info.bold === bold && m.info.italic === italic).sort((a, b) => score(a) - score(b))[0];
        if (!best) continue;
        const id = `font-${paths.size + 1}`;
        paths.set(id, best.file);
        entry.ids[key] = id;
        entry.names[key] = best.info.postScript;
      }
      if (Object.keys(entry.ids).length > 0) out.push(entry);
    }
    return out.sort((a, b) => a.family.localeCompare(b.family, 'en'));
  };

  return {
    list: () => (listed ??= build()),
    read: async (id) => {
      const file = paths.get(id);
      if (!file) return null;
      try {
        if ((await fs.stat(file)).size > MAX_FONT_BYTES) return null;
        return new Uint8Array(await fs.readFile(file));
      } catch {
        return null;
      }
    },
  };
}

export function createFontHandlers(library = createFontLibrary(fontFolders(process.platform, process.env, os.homedir()))): Record<typeof IPC_CHANNELS.listFonts | typeof IPC_CHANNELS.readFont, IpcHandler> {
  return {
    [IPC_CHANNELS.listFonts]: async (event, ...args): Promise<InstalledFontFamily[]> => {
      if (!isTrustedSender(event.senderFrame?.url) || args.length !== 0) throw makeError('invalid-request');
      return library.list();
    },
    [IPC_CHANNELS.readFont]: async (event, ...args): Promise<Uint8Array | null> => {
      if (!isTrustedSender(event.senderFrame?.url) || !validateFontIdArgs(args)) throw makeError('invalid-request');
      return library.read(args[0]);
    },
  };
}
