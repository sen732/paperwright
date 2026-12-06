/** The real-machine dependencies for helper-build-lib (used by build.ts and package-win.ts). */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import type { HelperBuildDeps } from './helper-build-lib';

export function nodeHelperDeps(root: string): HelperBuildDeps {
  return {
    platform: process.platform,
    env: process.env,
    root,
    fs: {
      isFile: (file) => {
        try {
          return statSync(file).isFile();
        } catch {
          return false;
        }
      },
      readFile: (file) => {
        try {
          return readFileSync(file);
        } catch {
          return undefined;
        }
      },
      exists: (file) => existsSync(file),
      list: (dir) => {
        try {
          return readdirSync(dir);
        } catch {
          return [];
        }
      },
      write: (file, text) => writeFileSync(file, text, 'utf8'),
    },
    run: (command, args) => spawnSync(command, args, { stdio: 'inherit', windowsHide: true }).status ?? 1,
    log: (message) => console.log(message),
  };
}
