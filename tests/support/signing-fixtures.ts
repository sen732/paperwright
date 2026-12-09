/**
 * Certificates, keys and signed PDFs made with OpenSSL, so that what Paperwright verifies was produced by software that
 * shares no code with it, and what Paperwright signs can be checked by pdfsig and OpenSSL.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface Identity {
  keyPem: string;
  certPem: string;
  certDer: Uint8Array;
  /** The issuing certificate(s), when there are any. */
  chainPem: string[];
  chainDer: Uint8Array[];
  p12: Uint8Array;
  p12Password: string;
}

export interface Pki {
  dir: string;
  caCertDer: Uint8Array;
  caCertPem: string;
  /** An intermediate CA signed by the root. */
  intermediateDer: Uint8Array;
  alice: Identity;
  bobEc: Identity;
  selfSigned: Identity;
  expired: Identity;
  viaIntermediate: Identity;
  /** A certificate whose key may not be used for signing (key encipherment only). */
  noSigning: Identity;
  cleanup(): void;
}

function sh(cmd: string, args: string[], cwd: string, input?: Uint8Array): Uint8Array {
  const r = spawnSync(cmd, args, { cwd, ...(input ? { input } : {}), maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed: ${r.stderr?.toString()}`);
  return new Uint8Array(r.stdout);
}
const read = (file: string): Uint8Array => new Uint8Array(fs.readFileSync(file));
const pemToDer = (dir: string, pem: string): Uint8Array => sh('openssl', ['x509', '-in', pem, '-outform', 'DER'], dir);

export function makePki(): Pki {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-pki-'));
  const w = (name: string, text: string): void => fs.writeFileSync(path.join(dir, name), text);
  w('ca.cnf', `[req]\ndistinguished_name=dn\nprompt=no\n[dn]\nCN=x\n[v3_ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\n[v3_int]\nbasicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid\n[v3_leaf]\nbasicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature,nonRepudiation\nextendedKeyUsage=emailProtection\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid\n[v3_enc]\nbasicConstraints=CA:FALSE\nkeyUsage=critical,keyEncipherment\nsubjectKeyIdentifier=hash\n[ca]\ndefault_ca=CA_default\n[CA_default]\ndir=.\ndatabase=./index.txt\nnew_certs_dir=.\nserial=./serial\ndefault_md=sha256\npolicy=pol\nunique_subject=no\ncopy_extensions=none\n[pol]\ncommonName=supplied\n`);
  w('index.txt', '');
  w('serial', '1000\n');
  sh('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-subj', '/CN=Paperwright Test Root/O=Paperwright Tests', '-days', '3650', '-config', 'ca.cnf', '-extensions', 'v3_ca'], dir);
  // Intermediate.
  sh('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'int.key', '-out', 'int.csr', '-subj', '/CN=Paperwright Test Intermediate/O=Paperwright Tests'], dir);
  sh('openssl', ['ca', '-batch', '-config', 'ca.cnf', '-cert', 'ca.pem', '-keyfile', 'ca.key', '-in', 'int.csr', '-out', 'int.pem', '-days', '3000', '-extensions', 'v3_int', '-notext'], dir);

  const issue = (name: string, cn: string, opts: { algo?: 'rsa' | 'ec'; issuer?: 'ca' | 'int'; ext?: string; start?: string; end?: string; password?: string } = {}): Identity => {
    const algo = opts.algo ?? 'rsa';
    const issuer = opts.issuer ?? 'ca';
    const keyArgs = algo === 'rsa' ? ['-newkey', 'rsa:2048'] : ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1'];
    sh('openssl', ['req', ...keyArgs, '-nodes', '-keyout', `${name}.key`, '-out', `${name}.csr`, '-subj', `/CN=${cn}/O=Paperwright Tests/emailAddress=${name}@example.test`], dir);
    const dates = opts.start ? ['-startdate', opts.start, '-enddate', opts.end as string] : ['-days', '1000'];
    sh('openssl', ['ca', '-batch', '-config', 'ca.cnf', '-cert', `${issuer === 'ca' ? 'ca' : 'int'}.pem`, '-keyfile', `${issuer === 'ca' ? 'ca' : 'int'}.key`, '-in', `${name}.csr`, '-out', `${name}.pem`, ...dates, '-extensions', opts.ext ?? 'v3_leaf', '-notext'], dir);
    const password = opts.password ?? 'p12-pass-123';
    const chain = issuer === 'int' ? ['int.pem', 'ca.pem'] : ['ca.pem'];
    const chainFile = path.join(dir, `${name}-chain.pem`);
    fs.writeFileSync(chainFile, chain.map((c) => fs.readFileSync(path.join(dir, c), 'utf8')).join(''));
    sh('openssl', ['pkcs12', '-export', '-inkey', `${name}.key`, '-in', `${name}.pem`, '-certfile', `${name}-chain.pem`, '-out', `${name}.p12`, '-passout', `pass:${password}`, '-name', cn], dir);
    return {
      keyPem: fs.readFileSync(path.join(dir, `${name}.key`), 'utf8'),
      certPem: fs.readFileSync(path.join(dir, `${name}.pem`), 'utf8'),
      certDer: pemToDer(dir, `${name}.pem`),
      chainPem: chain.map((c) => fs.readFileSync(path.join(dir, c), 'utf8')),
      chainDer: chain.map((c) => pemToDer(dir, c)),
      p12: read(path.join(dir, `${name}.p12`)),
      p12Password: password,
    };
  };
  const alice = issue('alice', 'Alice Example');
  const bobEc = issue('bob', 'Bob Elliptic', { algo: 'ec' });
  const expired = issue('old', 'Old Signer', { start: '20200101000000Z', end: '20210101000000Z' });
  const viaIntermediate = issue('carol', 'Carol Delegated', { issuer: 'int' });
  const noSigning = issue('enc', 'Encryption Only', { ext: 'v3_enc' });
  // Self-signed leaf.
  sh('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'self.key', '-out', 'self.pem', '-subj', '/CN=Self Signer', '-days', '1000', '-addext', 'keyUsage=digitalSignature'], dir);
  sh('openssl', ['pkcs12', '-export', '-inkey', 'self.key', '-in', 'self.pem', '-out', 'self.p12', '-passout', 'pass:p12-pass-123'], dir);
  const selfSigned: Identity = { keyPem: fs.readFileSync(path.join(dir, 'self.key'), 'utf8'), certPem: fs.readFileSync(path.join(dir, 'self.pem'), 'utf8'), certDer: pemToDer(dir, 'self.pem'), chainPem: [], chainDer: [], p12: read(path.join(dir, 'self.p12')), p12Password: 'p12-pass-123' };
  return { dir, caCertDer: pemToDer(dir, 'ca.pem'), caCertPem: fs.readFileSync(path.join(dir, 'ca.pem'), 'utf8'), intermediateDer: pemToDer(dir, 'int.pem'), alice, bobEc, selfSigned, expired, viaIntermediate, noSigning, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const enc = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0) & 255);
const SIG_HEX = 12000;

/** A one-page PDF with an empty signature field and a signature dictionary holding placeholders. Returns the file and where the placeholders are. */
export function unsignedPdfWithPlaceholder(extra = ''): { bytes: Uint8Array; contentsStart: number; contentsEnd: number; rangeAt: number } {
  const stream = 'BT /F1 18 Tf 72 700 Td (Signed document body) Tj ET';
  const parts: string[] = [];
  const offsets: number[] = [];
  let out = '%PDF-1.7\n%âãÏÓ\n';
  const add = (n: number, body: string): void => {
    offsets[n] = out.length;
    out += `${n} 0 obj\n${body}\nendobj\n`;
  };
  void parts;
  add(1, '<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [5 0 R] /SigFlags 3 >> >>');
  add(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  add(3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Annots [5 0 R] /Resources << /Font << /F1 7 0 R >> >> >>');
  add(4, `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  add(5, '<< /Type /Annot /Subtype /Widget /FT /Sig /T (Signature1) /Rect [50 50 250 100] /F 132 /P 3 0 R /V 6 0 R >>');
  const placeholderHex = '0'.repeat(SIG_HEX);
  const rangeText = '/ByteRange [0 0000000000 0000000000 0000000000]';
  offsets[6] = out.length;
  const head = `6 0 obj\n<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /adbe.pkcs7.detached ${rangeText} /M (D:20261209120000+08'00') /Name (Test Signer) /Reason (Testing) /Location (Manila) ${extra}/Contents <`;
  out += head;
  const contentsStart = out.length - 1;
  const rangeAt = out.indexOf(rangeText, offsets[6]) + '/ByteRange '.length;
  out += `${placeholderHex}>`;
  const contentsEnd = out.length;
  out += ' >>\nendobj\n';
  add(7, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const xref = out.length;
  out += 'xref\n0 8\n0000000000 65535 f \n';
  for (let n = 1; n <= 7; n++) out += `${String(offsets[n]).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return { bytes: enc(out), contentsStart, contentsEnd, rangeAt };
}

/** Signs a placeholder file with OpenSSL (detached CMS over the two byte ranges) and writes it in. */
export function signWithOpenSsl(pki: Pki, who: Identity, base: ReturnType<typeof unsignedPdfWithPlaceholder>, args: string[] = []): Uint8Array {
  const { bytes, contentsStart, contentsEnd, rangeAt } = base;
  const copy = Uint8Array.from(bytes);
  const range = `[0 ${String(contentsStart).padStart(10, '0')} ${String(contentsEnd).padStart(10, '0')} ${String(copy.length - contentsEnd).padStart(10, '0')}]`;
  copy.set(enc(range), rangeAt);
  const signed = new Uint8Array(contentsStart + (copy.length - contentsEnd));
  signed.set(copy.subarray(0, contentsStart), 0);
  signed.set(copy.subarray(contentsEnd), contentsStart);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-sign-'));
  try {
    fs.writeFileSync(path.join(dir, 'k.pem'), who.keyPem);
    fs.writeFileSync(path.join(dir, 'c.pem'), who.certPem);
    fs.writeFileSync(path.join(dir, 'chain.pem'), who.chainPem.join('') || '');
    fs.writeFileSync(path.join(dir, 'data'), signed);
    const chainArgs = who.chainPem.length > 0 ? ['-certfile', 'chain.pem'] : [];
    const der = sh('openssl', ['cms', '-sign', '-binary', '-in', 'data', '-signer', 'c.pem', '-inkey', 'k.pem', ...chainArgs, '-outform', 'DER', ...(args.includes('-md') ? [] : ['-md', 'sha256']), ...args], dir);
    if (der.length * 2 > SIG_HEX) throw new Error('the placeholder is too small for this signature');
    const hex = Array.from(der, (b) => b.toString(16).padStart(2, '0')).join('').padEnd(SIG_HEX, '0');
    copy.set(enc(hex), contentsStart + 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  void pki;
  return copy;
}
