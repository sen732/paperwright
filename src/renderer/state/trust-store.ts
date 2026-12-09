/**
 * Certificates the reader has chosen to trust when checking signatures. They are public information, kept in the
 * application's local storage; nothing here is ever a private key or a password.
 */

import { parseCertificate, fingerprint } from '../../engine/signature/x509';

const KEY = 'pw.trustedCertificates';

const b64 = (b: Uint8Array): string => btoa(String.fromCharCode(...b));
const unb64 = (s: string): Uint8Array => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export function loadTrusted(): Uint8Array[] {
  try {
    const raw = window.localStorage.getItem(KEY);
    const list = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string').map(unb64) : [];
  } catch {
    return [];
  }
}

function save(list: readonly Uint8Array[]): void {
  try {
    window.localStorage.setItem(KEY, JSON.stringify(list.map(b64)));
  } catch {
    /* storage may be unavailable: the choice then lasts until the window closes */
  }
}

export interface TrustedInfo {
  commonName: string;
  issuer: string;
  notAfter: string;
  fingerprintSha256: string;
}

export async function describeTrusted(): Promise<TrustedInfo[]> {
  const out: TrustedInfo[] = [];
  for (const der of loadTrusted()) {
    try {
      const c = parseCertificate(der);
      out.push({ commonName: c.commonName, issuer: c.issuer, notAfter: c.notAfter.toISOString().slice(0, 10), fingerprintSha256: await fingerprint(c) });
    } catch {
      /* ignore a stored entry that cannot be read */
    }
  }
  return out;
}

/** Adds certificates from a file (DER, or PEM with one or more certificates). Returns how many were added. */
export function addTrustedFromFile(bytes: Uint8Array): number {
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 64));
  const found: Uint8Array[] = [];
  if (head.includes('-----BEGIN')) {
    const text = new TextDecoder('latin1').decode(bytes);
    for (const m of text.matchAll(/-----BEGIN (?:TRUSTED |X509 )?CERTIFICATE-----([\s\S]*?)-----END (?:TRUSTED |X509 )?CERTIFICATE-----/g)) found.push(unb64((m[1] as string).replace(/\s+/g, '')));
  } else found.push(bytes);
  const list = loadTrusted();
  let added = 0;
  for (const der of found) {
    parseCertificate(der); // throws when it is not a certificate
    if (!list.some((x) => x.length === der.length && x.every((v, i) => v === der[i]))) {
      list.push(der);
      added++;
    }
  }
  save(list);
  return added;
}

export async function removeTrusted(fingerprintSha256: string): Promise<void> {
  const keep: Uint8Array[] = [];
  for (const der of loadTrusted()) {
    try {
      if ((await fingerprint(parseCertificate(der))) !== fingerprintSha256) keep.push(der);
    } catch {
      /* dropped */
    }
  }
  save(keep);
}
