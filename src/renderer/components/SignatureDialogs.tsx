import { useEffect, useState } from 'react';
import type { SignatureReport, Verdict } from '../../engine/signature/inspect';
import type { SignRequest } from '../state/document-controller';
import type { TrustedInfo } from '../state/trust-store';
import { Dialog } from './Dialog';

const VERDICT_LABEL: Record<Verdict, string> = {
  valid: 'Intact and signer trusted',
  'valid-untrusted': 'Intact, but the signer is not trusted',
  modified: 'Document changed after signing',
  invalid: 'Not valid',
  unsupported: 'Cannot be checked',
  unsigned: 'Not signed yet',
};
const TRUST_LABEL: Record<string, string> = {
  trusted: 'Chains to a certificate you trust',
  'untrusted-root': 'Chains to a certificate you have not chosen to trust',
  'self-signed': 'Certified by the signer itself',
  'incomplete-chain': 'The issuing certificates are missing',
  'bad-chain': 'The certificate chain is not valid',
  expired: 'A certificate has expired',
  'not-yet-valid': 'A certificate is not valid yet',
  'wrong-key-usage': 'The certificate is not meant for signing',
  unchecked: 'Not checked',
};

const REVOCATION_SHORT: Record<SignatureReport['revocation'], string> = {
  'not-checked': 'revocation not checked',
  good: 'embedded revocation data: not revoked',
  revoked: 'embedded revocation data: REVOKED',
  inconclusive: 'revocation data does not settle it',
};

function revocationLine(r: SignatureReport): string {
  switch (r.revocation) {
    case 'not-checked':
      return 'Revocation: not checked (offline, and the file carries no revocation data), so a revoked certificate would not be noticed';
    case 'good':
      return 'Revocation: embedded OCSP/CRL data, signed by the issuer or an authorised responder, says no certificate of the chain was revoked (this does not make the signer trusted)';
    case 'revoked':
      return 'Revocation: embedded, checked data says a certificate of the chain was REVOKED';
    default:
      return 'Revocation: the file carries revocation data, but it does not establish the status of every certificate of the chain';
  }
}

const when = (iso: string | null): string => {
  if (!iso) return 'not stated';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
};

/** Lists the signatures of the document with what could be checked, and manages the certificates the reader trusts. */
export function SignaturesDialog(props: {
  reports: readonly SignatureReport[] | undefined;
  trusted: readonly TrustedInfo[];
  onTrustFile(file: File): Promise<string | null>;
  onUntrust(fingerprint: string): void;
  onAddValidation(files: File[]): Promise<string | null>;
  onClose(): void;
}) {
  const [message, setMessage] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  return (
    <Dialog title="Digital signatures" testId="signatures-dialog" onCancel={props.onClose} actions={<button type="button" onClick={props.onClose} data-autofocus>Close</button>}>
      {props.reports === undefined && <p>Checking…</p>}
      {props.reports?.length === 0 && <p>This document has no digital signatures.</p>}
      <ul className="pw-signatures">
        {props.reports?.map((r, i) => (
          <li key={`${r.fieldName}-${i}`} data-verdict={r.verdict}>
            <strong>{r.fieldName || 'Signature'}</strong>: <span className="pw-verdict">{VERDICT_LABEL[r.verdict]}{r.verdict === 'valid' ? ` (${REVOCATION_SHORT[r.revocation]})` : ''}</span>
            <div>{r.summary}</div>
            {r.signer && (
              <dl>
                <dt>Signer</dt>
                <dd>{r.signer.commonName}</dd>
                <dt>Certificate</dt>
                <dd>{r.signer.subject} (issued by {r.signer.issuer}), valid {when(r.signer.notBefore)} to {when(r.signer.notAfter)}</dd>
                <dt>Signing time</dt>
                <dd>{r.timestamp?.valid && r.timestamp.authority === 'trusted' ? `${when(r.timestamp.time)} (timestamp by ${r.timestamp.authorityName ?? 'a trusted authority'})` : `${when(r.claimedTime)} (only as stated by the signer's computer)`}</dd>
                {r.reason && (<><dt>Reason</dt><dd>{r.reason}</dd></>)}
                {r.location && (<><dt>Location</dt><dd>{r.location}</dd></>)}
                {r.page !== null && (<><dt>Page</dt><dd>{r.page + 1}</dd></>)}
                <dt>Trust</dt>
                <dd>{TRUST_LABEL[r.trust] ?? r.trust}{r.chain.length > 0 ? `: ${r.chain.join(' → ')}` : ''}</dd>
                <dt>Checks, each on its own</dt>
                <dd>
                  <ul className="pw-sigchecks" data-testid="signature-checks">
                    <li>Cryptographic signature: {r.integrity ? 'correct for the bytes it covers' : 'does not match the bytes it covers'}</li>
                    <li>Certificate chain: {TRUST_LABEL[r.trust] ?? r.trust}</li>
                    <li>{revocationLine(r)}</li>
                    {r.validation && (
                      <li data-testid="validation-data">
                        Long-term validation data: embedded {r.validation.embedded.certificates} certificates, {r.validation.embedded.ocsps + r.validation.embedded.inSignature.ocsps} OCSP responses, {r.validation.embedded.crls + r.validation.embedded.inSignature.crls} revocation lists{r.validation.embedded.vriEntry ? ' (with an entry for this signature)' : ''}{r.validation.embedded.addedAfterSigning ? ', added after signing' : ''}; cryptographically checked: OCSP {r.validation.dataChecked.ocsp.verified} of {r.validation.dataChecked.ocsp.total}, CRL {r.validation.dataChecked.crl.verified} of {r.validation.dataChecked.crl.total}; independently verified: no (nothing outside Paperwright has judged this file)
                      </li>
                    )}
                    <li>Timestamp: {!r.timestamp ? "none; the signing time is only what the signer's computer stated" : !r.timestamp.valid ? `token not valid${r.timestamp.problem ? `: ${r.timestamp.problem}` : ''}` : r.timestamp.authority === 'trusted' ? `token correct for this signature, by ${r.timestamp.authorityName ?? 'an authority'} that you trust (${when(r.timestamp.time)})` : `token correct for this signature, but its authority${r.timestamp.authorityName ? ` (${r.timestamp.authorityName})` : ''} is not trusted (${TRUST_LABEL[r.timestamp.authority] ?? r.timestamp.authority}), so its time is not relied on`}</li>
                    <li>Changes after signing: {r.coversWholeFile ? 'none' : r.laterChanges === 'signatures-only' ? 'only other signatures were added' : r.laterChanges === 'validation-data' ? 'only validation data (certificates, OCSP, CRLs) was added; it does not change what was signed' : r.laterChanges === 'permitted' ? 'changed in ways the certification allows (not covered by the signature)' : r.laterChanges === 'other' ? 'the document was changed or extended' : 'the signature does not cover the whole file'}</li>
                    <li>Document permissions (DocMDP): {!r.docMdp ? 'this is not a certifying signature, so it sets no permissions' : `certification level ${r.docMdp.level} (${r.docMdp.level === 1 ? 'no changes allowed' : r.docMdp.level === 2 ? 'form filling and signing allowed' : 'form filling, signing and comments allowed'}): ${r.docMdp.status === 'respected' ? 'respected' : r.docMdp.status === 'violated' ? 'VIOLATED' : 'could not be evaluated'}. ${r.docMdp.detail}`}</li>
                  </ul>
                </dd>
                <dt>Fingerprint</dt>
                <dd><code>{r.signer.fingerprintSha256}</code></dd>
              </dl>
            )}
            {r.notes.length > 0 && (
              <details>
                <summary>Details and limits</summary>
                <ul>{r.notes.map((n, k) => <li key={k}>{n}</li>)}</ul>
              </details>
            )}
          </li>
        ))}
      </ul>
      <h3>Certificates you trust</h3>
      <p className="pw-hint">A signature is shown as trusted only when its certificate chain reaches one of these. Paperwright works offline, so it cannot check whether a certificate was revoked.</p>
      <ul>
        {props.trusted.length === 0 && <li>None yet.</li>}
        {props.trusted.map((t) => (
          <li key={t.fingerprintSha256}>
            {t.commonName} (until {t.notAfter}) <button type="button" aria-label={`Stop trusting ${t.commonName}`} onClick={() => props.onUntrust(t.fingerprintSha256)}>Remove</button>
          </li>
        ))}
      </ul>
      <label>
        Trust a certificate (.cer, .crt, .pem)
        <input
          type="file"
          aria-label="Certificate to trust"
          accept=".cer,.crt,.pem,.der"
          onChange={async (e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (file) setMessage(await props.onTrustFile(file));
          }}
        />
      </label>
      {message && <p className="pw-error">{message}</p>}
      {props.reports && props.reports.some((r) => r.verdict !== 'unsigned') && (
        <>
          <h3>Validation data</h3>
          <p className="pw-hint">
            Paperwright never goes online. Obtain certificates, OCSP responses and revocation lists (CRLs) from the certificate authority, then add them here: they are stored in the document without touching existing signatures. Adding data does not make it
            valid. The checks above say, separately, whether the data is signed by the right issuer, whether the chain is trusted and whether it settles revocation.
          </p>
          <label>
            Add validation data (certificates, OCSP responses, CRLs)
            <input
              type="file"
              multiple
              aria-label="Validation data files"
              accept=".cer,.crt,.pem,.der,.crl,.ocsp,.ors,.resp"
              onChange={async (e) => {
                const files = Array.from(e.target.files ?? []);
                e.target.value = '';
                if (files.length === 0) return;
                setNote(null);
                setMessage(await props.onAddValidation(files));
              }}
            />
          </label>
          {note && <p role="status">{note}</p>}
        </>
      )}
    </Dialog>
  );
}

/** Collects what is needed to sign: the certificate file and its password, and what to write on the signature. */
export function SignDialog(props: {
  pageCount: number;
  page: number;
  rect: boolean;
  canCertify: boolean;
  /** Empty signature fields of the document that can be signed in place. */
  emptyFields: string[];
  onSubmit(request: SignRequest): Promise<string | null>;
  onCancel(): void;
}) {
  const [files, setFiles] = useState<File[]>([]);
  const [password, setPassword] = useState('');
  const [reason, setReason] = useState('');
  const [location, setLocation] = useState('');
  const [contact, setContact] = useState('');
  const [certify, setCertify] = useState<'' | '1' | '2' | '3'>('');
  const [cades, setCades] = useState(false);
  const [hash, setHash] = useState<'SHA-256' | 'SHA-384' | 'SHA-512'>('SHA-256');
  const [page, setPage] = useState(props.page);
  const [fieldName, setFieldName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => setError(null), [files, password]);
  const submit = async (): Promise<void> => {
    setBusy(true);
    try {
      const bytes = await Promise.all(files.map(async (f) => new Uint8Array(await f.arrayBuffer())));
      const message = await props.onSubmit({
        files: bytes,
        password,
        page,
        ...(fieldName ? { fieldName } : {}),
        ...(reason ? { reason } : {}),
        ...(location ? { location } : {}),
        ...(contact ? { contact } : {}),
        ...(certify ? { certify: Number(certify) as 1 | 2 | 3 } : {}),
        ...(cades ? { cades: true } : {}),
        hash,
      });
      if (message) setError(message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      title="Sign this document"
      testId="sign-dialog"
      onCancel={props.onCancel}
      actions={
        <>
          <button type="button" onClick={props.onCancel}>Cancel</button>
          <button type="button" disabled={busy || files.length === 0} onClick={() => void submit()}>
            Sign and save a copy…
          </button>
        </>
      }
    >
      <p>{props.rect ? `The signature box is on page ${props.page}.` : 'An invisible signature: it appears in the signature list, not on the page.'} The signed copy is saved as a new file; the original is not changed.</p>
      {!props.rect && props.emptyFields.length > 0 && (
        <label>
          Sign in the signature field
          <select aria-label="Signature field" value={fieldName} onChange={(e) => setFieldName(e.target.value)}>
            <option value="">None: sign without a visible box</option>
            {props.emptyFields.map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        </label>
      )}
      {!props.rect && fieldName === '' && (
        <label>
          Page
          <input aria-label="Signature page" type="number" min={1} max={props.pageCount} value={page} onChange={(e) => setPage(Math.max(1, Math.min(props.pageCount, Number(e.target.value) || 1)))} />
        </label>
      )}
      <label>
        Certificate file (.p12, .pfx, or PEM files with the key and certificate)
        <input aria-label="Certificate file" type="file" multiple accept=".p12,.pfx,.pem,.key,.crt,.cer" onChange={(e) => setFiles(Array.from(e.target.files ?? []))} />
      </label>
      <label>
        Certificate password
        <input aria-label="Certificate password" type="password" autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} />
      </label>
      <label>
        Reason
        <input aria-label="Reason" value={reason} onChange={(e) => setReason(e.target.value)} />
      </label>
      <label>
        Location
        <input aria-label="Location" value={location} onChange={(e) => setLocation(e.target.value)} />
      </label>
      <label>
        Contact information
        <input aria-label="Contact information" value={contact} onChange={(e) => setContact(e.target.value)} />
      </label>
      <label>
        Hash
        <select aria-label="Hash" value={hash} onChange={(e) => setHash(e.target.value as typeof hash)}>
          <option value="SHA-256">SHA-256</option>
          <option value="SHA-384">SHA-384</option>
          <option value="SHA-512">SHA-512</option>
        </select>
      </label>
      <label>
        <input type="checkbox" checked={cades} onChange={(e) => setCades(e.target.checked)} /> PAdES (ETSI.CAdES.detached) format
      </label>
      {props.canCertify && (
        <label>
          Certify the document
          <select aria-label="Certify" value={certify} onChange={(e) => setCertify(e.target.value as typeof certify)}>
            <option value="">No: an ordinary signature</option>
            <option value="1">Yes: no changes allowed afterwards</option>
            <option value="2">Yes: form filling and signing allowed</option>
            <option value="3">Yes: also comments allowed</option>
          </select>
        </label>
      )}
      <p className="pw-hint">The password is used once to open the certificate file and is not kept. Whether your certificate has been revoked is not checked (Paperwright works offline).</p>
      {error && <p className="pw-error" role="alert">{error}</p>}
    </Dialog>
  );
}
