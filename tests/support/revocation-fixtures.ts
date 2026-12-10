/**
 * OCSP responses and CRLs made by OpenSSL for the test PKI, and OpenSSL's own verdicts on them, so the revocation data
 * Paperwright reads and checks was produced (and can be judged) by software that shares no code with it.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Pki } from './signing-fixtures';

function sh(cmd: string, args: string[], cwd: string): { out: Uint8Array; text: string; status: number } {
  const r = spawnSync(cmd, args, { cwd, maxBuffer: 1 << 28 });
  return { out: new Uint8Array(r.stdout), text: `${r.stdout?.toString() ?? ''}${r.stderr?.toString() ?? ''}`, status: r.status ?? -1 };
}
function must(cmd: string, args: string[], cwd: string): Uint8Array {
  const r = sh(cmd, args, cwd);
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed: ${r.text}`);
  return r.out;
}
const read = (dir: string, f: string): Uint8Array => new Uint8Array(fs.readFileSync(path.join(dir, f)));

export type IssuerName = 'ca' | 'int';
let counter = 0;

/** The CA configuration plus what `openssl ca -gencrl` needs. */
function crlConfig(pki: Pki): string {
  const file = path.join(pki.dir, 'crl.cnf');
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, fs.readFileSync(path.join(pki.dir, 'ca.cnf'), 'utf8').replace('[CA_default]\n', '[CA_default]\ncrlnumber=./crlnumber\ndefault_crl_days=30\n'));
    fs.writeFileSync(path.join(pki.dir, 'crlnumber'), '01\n');
  }
  return 'crl.cnf';
}

export interface OcspOptions {
  /** Who issued the certificate (default 'ca'). */
  issuer?: IssuerName;
  /** Sign with this responder instead of the issuer ({cert, key} file names inside the PKI directory). */
  responder?: { cert: string; key: string };
  /** Validity of the response in days. */
  days?: number;
  /** Also put the responder's certificate in the response. */
  includeResponder?: boolean;
}

/** An OCSP response about `certFile` (a PEM file name inside the PKI directory), answered from the CA database. */
export function ocspResponse(pki: Pki, certFile: string, options: OcspOptions = {}): Uint8Array {
  const dir = pki.dir;
  const issuer = options.issuer ?? 'ca';
  const n = ++counter;
  must('openssl', ['ocsp', '-issuer', `${issuer}.pem`, '-cert', certFile, '-reqout', `q${n}.req`, '-no_nonce'], dir);
  const responder = options.responder ?? { cert: `${issuer}.pem`, key: `${issuer}.key` };
  const args = ['ocsp', '-index', 'index.txt', '-CA', `${issuer}.pem`, '-rsigner', responder.cert, '-rkey', responder.key, '-reqin', `q${n}.req`, '-respout', `q${n}.resp`, '-ndays', String(options.days ?? 7)];
  if (options.includeResponder === false) args.push('-resp_no_certs');
  must('openssl', args, dir);
  return read(dir, `q${n}.resp`);
}

/** OpenSSL's own verdict on a response: whether it verified, and what it says about the certificate. */
export function opensslOcspVerdict(pki: Pki, response: Uint8Array, certFile: string, issuer: IssuerName = 'ca', extra: string[] = []): { verified: boolean; status: string; text: string } {
  const dir = pki.dir;
  const file = `v${++counter}.resp`;
  fs.writeFileSync(path.join(dir, file), response);
  const r = sh('openssl', ['ocsp', '-respin', file, '-issuer', `${issuer}.pem`, '-cert', certFile, '-CAfile', 'ca.pem', ...extra], dir);
  const status = /: (good|revoked|unknown)/.exec(r.text)?.[1] ?? 'none';
  return { verified: /Response verify OK/.test(r.text), status, text: r.text };
}

/** Marks a certificate revoked in the CA database (so responses and lists made afterwards say so). */
export function revoke(pki: Pki, certFile: string, issuer: IssuerName = 'ca'): void {
  must('openssl', ['ca', '-config', crlConfig(pki), '-cert', `${issuer}.pem`, '-keyfile', `${issuer}.key`, '-revoke', certFile], pki.dir);
}

/** A CRL from the CA database. */
export function crl(pki: Pki, issuer: IssuerName = 'ca', days = 30): Uint8Array {
  const out = `c${++counter}.crl`;
  must('openssl', ['ca', '-gencrl', '-config', crlConfig(pki), '-cert', `${issuer}.pem`, '-keyfile', `${issuer}.key`, '-crldays', String(days), '-out', `${out}.pem`], pki.dir);
  return must('openssl', ['crl', '-in', `${out}.pem`, '-outform', 'DER'], pki.dir);
}

export function opensslCrlVerdict(pki: Pki, der: Uint8Array, issuer: IssuerName = 'ca'): { verified: boolean; text: string } {
  const file = `v${++counter}.crl`;
  fs.writeFileSync(path.join(pki.dir, file), der);
  const r = sh('openssl', ['crl', '-inform', 'DER', '-in', file, '-CAfile', `${issuer}.pem`, '-noout', '-verify'], pki.dir);
  return { verified: /verify OK/.test(r.text), text: r.text };
}

/** A responder certificate issued by the CA, with or without the OCSP-signing usage. Returns file names inside the PKI directory. */
export function makeResponder(pki: Pki, name: string, withUsage = true): { cert: string; key: string; der: Uint8Array } {
  const dir = pki.dir;
  fs.writeFileSync(path.join(dir, `${name}-ca.cnf`), `${fs.readFileSync(path.join(dir, 'ca.cnf'), 'utf8')}\n[v3_ocsp]\nbasicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature\n${withUsage ? 'extendedKeyUsage=OCSPSigning\n' : 'extendedKeyUsage=emailProtection\n'}`);
  must('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${name}.key`, '-out', `${name}.csr`, '-subj', `/CN=Test OCSP Responder ${name}/O=Paperwright Tests`], dir);
  must('openssl', ['ca', '-batch', '-config', `${name}-ca.cnf`, '-cert', 'ca.pem', '-keyfile', 'ca.key', '-in', `${name}.csr`, '-out', `${name}.pem`, '-days', '1000', '-extensions', 'v3_ocsp', '-notext'], dir);
  return { cert: `${name}.pem`, key: `${name}.key`, der: must('openssl', ['x509', '-in', `${name}.pem`, '-outform', 'DER'], dir) };
}

/** A second, unrelated authority that signs a response about a certificate it did not issue. */
export function rogueOcsp(pki: Pki, certFile: string): Uint8Array {
  const dir = pki.dir;
  const n = ++counter;
  fs.writeFileSync(path.join(dir, `rogue${n}.cnf`), '[req]\ndistinguished_name=dn\nprompt=no\n[dn]\nCN=x\n[v3_ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n');
  // A look-alike root with the same name, but a different key.
  must('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', `rogue${n}.key`, '-out', `rogue${n}.pem`, '-subj', '/CN=Paperwright Test Root/O=Paperwright Tests', '-days', '30', '-config', `rogue${n}.cnf`, '-extensions', 'v3_ca'], dir);
  must('openssl', ['ocsp', '-issuer', 'ca.pem', '-cert', certFile, '-reqout', `rq${n}.req`, '-no_nonce'], dir);
  must('openssl', ['ocsp', '-index', 'index.txt', '-CA', 'ca.pem', '-rsigner', `rogue${n}.pem`, '-rkey', `rogue${n}.key`, '-reqin', `rq${n}.req`, '-respout', `rq${n}.resp`, '-ndays', '7'], dir);
  return read(dir, `rq${n}.resp`);
}
