/**
 * RFC 3161 timestamp tokens made by OpenSSL's own `ts` command, and a way to attach one to a CMS signature as the
 * `signatureTimeStampToken` unsigned attribute. The token is checked independently with `openssl ts -verify`.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { concatBytes, ctx, oid, parseAsn1, seq, set, tlv, type Asn1 } from '../../src/engine/signature/der';
import { parseCms } from '../../src/engine/signature/cms';
import type { Pki } from './signing-fixtures';

function sh(cmd: string, args: string[], cwd: string): Uint8Array {
  const r = spawnSync(cmd, args, { cwd, maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed: ${r.stderr?.toString()}`);
  return new Uint8Array(r.stdout);
}

export interface Tsa {
  /** File name stem of its certificate and key. */
  name: string;
  /** Where its files are. */
  dir: string;
  certPem: string;
  certDer: Uint8Array;
}

/**
 * A timestamp authority certificate issued by the test root (or, with `selfIssued`, by itself: an authority nobody trusts).
 * `eku` is the extended key usage extension line: normally critical timeStamping, or something else to test refusal.
 */
export function makeTsa(pki: Pki, name = 'tsa', options: { selfIssued?: boolean; eku?: string } = {}): Tsa {
  const dir = pki.dir;
  const eku = options.eku ?? 'critical,timeStamping';
  fs.writeFileSync(path.join(dir, `${name}.cnf`), `[req]\ndistinguished_name=dn\nprompt=no\n[dn]\nCN=x\n[v3_tsa]\nbasicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=${eku}\nsubjectKeyIdentifier=hash\n`);
  if (options.selfIssued) {
    sh('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${name}.key`, '-out', `${name}.pem`, '-subj', `/CN=Rogue Time Authority ${name}`, '-days', '1000', '-config', `${name}.cnf`, '-extensions', 'v3_tsa'], dir);
  } else {
    sh('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${name}.key`, '-out', `${name}.csr`, '-subj', `/CN=Paperwright Test Time Authority/O=Paperwright Tests`], dir);
    // The root's configuration plus the timestamping extension section.
    fs.writeFileSync(path.join(dir, `${name}-ca.cnf`), `${fs.readFileSync(path.join(dir, 'ca.cnf'), 'utf8')}\n[v3_tsa]\nbasicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=${eku}\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid\n`);
    sh('openssl', ['ca', '-batch', '-config', `${name}-ca.cnf`, '-cert', 'ca.pem', '-keyfile', 'ca.key', '-in', `${name}.csr`, '-out', `${name}.pem`, '-days', '1000', '-extensions', 'v3_tsa', '-notext'], dir);
  }
  const certDer = sh('openssl', ['x509', '-in', `${name}.pem`, '-outform', 'DER'], dir);
  return { name, dir, certPem: fs.readFileSync(path.join(dir, `${name}.pem`), 'utf8'), certDer };
}

/** An RFC 3161 token (a CMS SignedData holding TSTInfo) over `data` with the authority's key. */
export function timestampToken(tsa: Tsa, name: string, data: Uint8Array, hash: 'sha256' | 'sha384' | 'sha512' = 'sha256', includeCert = true): Uint8Array {
  const dir = tsa.dir;
  fs.writeFileSync(path.join(dir, `${name}.data`), data);
  fs.writeFileSync(path.join(dir, `${name}-ts.cnf`), `oid_section=OIDs\n[OIDs]\ntsa_policy1=1.2.3.4.1\n[tsa]\ndefault_tsa=tsa_config1\n[tsa_config1]\ndir=.\nserial=./${name}-tsa.serial\ncrypto_device=builtin\nsigner_cert=./${tsa.name}.pem\ncerts=./${tsa.name}.pem\nsigner_key=./${tsa.name}.key\nsigner_digest=sha256\ndefault_policy=tsa_policy1\nother_policies=tsa_policy1\ndigests=sha256,sha384,sha512\naccuracy=secs:1\nordering=yes\ntsa_name=yes\ness_cert_id_alg=sha256\n`);
  fs.writeFileSync(path.join(dir, `${name}-tsa.serial`), '0A\n');
  sh('openssl', ['ts', '-query', '-data', `${name}.data`, `-${hash}`, '-cert', '-out', `${name}.tsq`], dir);
  sh('openssl', ['ts', '-reply', '-queryfile', `${name}.tsq`, '-config', `${name}-ts.cnf`, '-token_out', '-out', `${name}.tst`], dir);
  void includeCert;
  return new Uint8Array(fs.readFileSync(path.join(dir, `${name}.tst`)));
}

/** OpenSSL's own verdict on a token over `data`: its output text and whether it said "OK". */
export function opensslVerifiesToken(tsa: Tsa, pki: Pki, name: string, token: Uint8Array, data: Uint8Array): { ok: boolean; output: string } {
  const dir = tsa.dir;
  fs.writeFileSync(path.join(dir, `${name}-v.tst`), token);
  fs.writeFileSync(path.join(dir, `${name}-v.data`), data);
  const r = spawnSync('openssl', ['ts', '-verify', '-in', `${name}-v.tst`, '-token_in', '-data', `${name}-v.data`, '-CAfile', path.join(pki.dir, 'ca.pem')], { cwd: dir, encoding: 'utf8' });
  return { ok: r.status === 0 && /Verification: OK/.test(r.stdout + r.stderr), output: `${r.stdout}${r.stderr}` };
}

/** Returns the signature value of the first signer of a DER CMS (the bytes a timestamp covers). */
export function signatureValueOf(cms: Uint8Array): Uint8Array {
  const parsed = parseCms(cms);
  const first = parsed.signers[0];
  if (!first) throw new Error('no signer');
  return first.signature;
}

/**
 * Rewrites a DER CMS so its first signer carries `token` as the unsigned attribute id-aa-timeStampToken. Everything signed is
 * untouched, so the signature itself stays valid.
 */
export function withTimestamp(cms: Uint8Array, token: Uint8Array): Uint8Array {
  const root = parseAsn1(cms);
  const explicit = (root.children[1] as Asn1);
  const signedData = (explicit.children[0] as Asn1);
  const parts = signedData.children;
  const signerInfos = parts[parts.length - 1] as Asn1;
  const signerInfo = (signerInfos.children[0] as Asn1);
  const attribute = seq(oid('1.2.840.113549.1.9.16.2.14'), set(token));
  const rebuiltSigner = seq(...signerInfo.children.map((c) => c.raw), ctx(1, attribute));
  const rebuiltInfos = set(rebuiltSigner, ...signerInfos.children.slice(1).map((c) => c.raw));
  const rebuiltData = seq(...parts.slice(0, -1).map((c) => c.raw), rebuiltInfos);
  return seq(root.children[0]!.raw, ctx(0, rebuiltData));
}
void concatBytes;
void tlv;

/** The same TSTInfo, signed again by another authority's key (to make tokens OpenSSL's `ts` refuses to make, such as a wrong key usage). */
export function resignToken(token: Uint8Array, authority: Tsa, name: string): Uint8Array {
  const dir = authority.dir;
  const info = parseCms(token).content;
  if (!info) throw new Error('no TSTInfo in the token');
  fs.writeFileSync(path.join(dir, `${name}-info.der`), info);
  const der = sh('openssl', ['cms', '-sign', '-binary', '-nodetach', '-inform', 'DER', '-in', `${name}-info.der`, '-signer', `${authority.name}.pem`, '-inkey', `${authority.name}.key`, '-econtent_type', '1.2.840.113549.1.9.16.1.4', '-md', 'sha256', '-outform', 'DER'], dir);
  return der;
}
