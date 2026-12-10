/** Recipient keys and certificates made by OpenSSL, for the public-key encryption tests. */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseCertificate, type Certificate } from '../../src/engine/signature/x509';

export interface Recipient {
  name: string;
  dir: string;
  keyPem: string;
  certPem: string;
  certDer: Uint8Array;
  pkcs8: Uint8Array;
  certificate: Certificate;
  p12: Uint8Array;
  p12Password: string;
}
const run = (args: string[], cwd: string): void => {
  const r = spawnSync('openssl', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`openssl ${args.join(' ')}: ${r.stderr}`);
};

export function makeRecipient(name: string, bits = 2048): Recipient {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-rcpt-'));
  run(['req', '-x509', '-newkey', `rsa:${bits}`, '-nodes', '-keyout', 'k.pem', '-out', 'c.pem', '-days', '30', '-subj', `/CN=${name}`, '-addext', 'keyUsage=keyEncipherment,dataEncipherment'], dir);
  run(['x509', '-in', 'c.pem', '-outform', 'DER', '-out', 'c.der'], dir);
  run(['pkcs8', '-topk8', '-nocrypt', '-in', 'k.pem', '-outform', 'DER', '-out', 'k.der'], dir);
  run(['pkcs12', '-export', '-inkey', 'k.pem', '-in', 'c.pem', '-out', 'r.p12', '-passout', 'pass:pw', '-keypbe', 'PBE-SHA1-3DES', '-certpbe', 'PBE-SHA1-3DES', '-macalg', 'sha1'], dir);
  const read = (f: string): Uint8Array => new Uint8Array(fs.readFileSync(path.join(dir, f)));
  const certDer = read('c.der');
  return { name, dir, keyPem: path.join(dir, 'k.pem'), certPem: path.join(dir, 'c.pem'), certDer, pkcs8: read('k.der'), certificate: parseCertificate(certDer), p12: read('r.p12'), p12Password: 'pw' };
}
export const cleanup = (...r: Recipient[]): void => r.forEach((x) => fs.rmSync(x.dir, { recursive: true, force: true }));
