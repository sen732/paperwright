/**
 * Converts a picture file with Pillow (PNG to JPEG, or a picture to a one-page PDF), by the target's extension. This replaces
 * ImageMagick's `convert`, which Windows does not have: there `convert` is a system tool that converts disks, not pictures.
 * Returns the exit status, 0 on success.
 */
import { spawnSync, type SpawnSyncOptions, type SpawnSyncReturns } from 'node:child_process';

export function convertImage(from: string, to: string): number | null {
  const script = 'import sys\nfrom PIL import Image\nImage.open(sys.argv[1]).convert("RGB").save(sys.argv[2])';
  return spawnSync('python3', ['-I', '-c', script, from, to], { encoding: 'utf8' }).status;
}

/**
 * ImageMagick with `convert`'s arguments: `magick` (ImageMagick 7, and the only name on Windows, where `convert` is a disk
 * tool) when it is installed, otherwise `convert` (ImageMagick 6 on Linux).
 */
const magick = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['magick'], { encoding: 'utf8' }).status === 0;
export function imageMagick(args: string[], options: SpawnSyncOptions = {}): SpawnSyncReturns<Buffer> {
  return spawnSync(magick ? 'magick' : 'convert', args, { ...options, encoding: 'buffer' }) as SpawnSyncReturns<Buffer>;
}
