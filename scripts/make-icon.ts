/**
 * Draws packaging/windows/paperwright.svg into packaging/windows/paperwright.ico (the sizes Windows asks for). The .ico is committed, so
 * this only has to run again when the drawing changes:  node --import tsx scripts/make-icon.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'packaging', 'windows');
const svg = fs.readFileSync(path.join(dir, 'paperwright.svg'));
const sizes = [16, 20, 24, 32, 40, 48, 64, 128, 256];
const pictures = await Promise.all(sizes.map((s) => sharp(svg, { density: Math.max(72, (72 * s) / 128) }).resize(s, s).png().toBuffer()));

const head = Buffer.alloc(6 + 16 * sizes.length);
head.writeUInt16LE(1, 2);
head.writeUInt16LE(sizes.length, 4);
let offset = head.length;
sizes.forEach((size, i) => {
  const at = 6 + 16 * i;
  head.writeUInt8(size === 256 ? 0 : size, at);
  head.writeUInt8(size === 256 ? 0 : size, at + 1);
  head.writeUInt16LE(1, at + 4);
  head.writeUInt16LE(32, at + 6);
  head.writeUInt32LE(pictures[i]!.length, at + 8);
  head.writeUInt32LE(offset, at + 12);
  offset += pictures[i]!.length;
});
fs.writeFileSync(path.join(dir, 'paperwright.ico'), Buffer.concat([head, ...pictures]));
console.log(`paperwright.ico: ${sizes.join(', ')} px`);
