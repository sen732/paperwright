import { useState } from 'react';
import { ALL_PERMISSIONS, type Permissions } from '../../engine/security/standard-handler';
import { Dialog } from './Dialog';
import type { OutputChoice, ProtectSettings } from '../state/document-controller';

/** Asks for the password of a protected file. */
export function PasswordDialog(props: { fileName: string; wrong: boolean; onConfirm(password: string): void; onCancel(): void }) {
  const [password, setPassword] = useState('');
  return (
    <Dialog
      title="Password required"
      testId="password-dialog"
      onCancel={props.onCancel}
      actions={
        <>
          <button type="button" onClick={props.onCancel}>Cancel</button>
          <button type="button" disabled={password === ''} onClick={() => props.onConfirm(password)}>
            Open
          </button>
        </>
      }
    >
      <p>{props.fileName} is password protected.</p>
      <label>
        Password
        <input
          aria-label="Password"
          type="password"
          data-autofocus
          autoComplete="off"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && password !== '' && (e.preventDefault(), props.onConfirm(password))}
        />
      </label>
      {props.wrong && <p className="pw-error">That password was not accepted. Try again.</p>}
    </Dialog>
  );
}

const LABELS: Array<[keyof Permissions, string]> = [
  ['print', 'Printing'],
  ['printHighQuality', 'High-quality printing'],
  ['modify', 'Changing the document'],
  ['assemble', 'Inserting, deleting and rotating pages'],
  ['copy', 'Copying text and pictures'],
  ['accessibility', 'Text for screen readers'],
  ['annotate', 'Adding comments'],
  ['fillForms', 'Filling in forms'],
];

/** Sets the passwords and permissions the document is saved with. */
export function ProtectDialog(props: { onConfirm(settings: ProtectSettings): void; onCancel(): void; title?: string }) {
  const [user, setUser] = useState('');
  const [again, setAgain] = useState('');
  const [owner, setOwner] = useState('');
  const [strength, setStrength] = useState<'aes256' | 'aes128'>('aes256');
  const [permissions, setPermissions] = useState<Permissions>({ ...ALL_PERMISSIONS });
  const restricted = Object.values(permissions).some((v) => !v);
  const invalid =
    user !== again ? 'The two opening passwords are not the same.' :
    owner === '' ? 'Give a permissions password: it is what keeps the restrictions in force.' :
    owner === user && restricted ? 'Use a different permissions password, or the restrictions mean nothing: anyone who can open the document could lift them.' :
    user.length > 127 || owner.length > 127 ? 'Passwords can have 127 characters at most.' : null;
  return (
    <Dialog
      title={props.title ?? 'Protect with a password'}
      testId="protect-dialog"
      onCancel={props.onCancel}
      actions={
        <>
          <button type="button" onClick={props.onCancel}>Cancel</button>
          <button type="button" disabled={invalid !== null} onClick={() => props.onConfirm({ userPassword: user, ownerPassword: owner, permissions, strength })}>
            Protect
          </button>
        </>
      }
    >
      <label>
        Password to open (leave empty to let anyone open it)
        <input aria-label="Opening password" type="password" autoComplete="off" value={user} onChange={(e) => setUser(e.target.value)} />
      </label>
      <label>
        Opening password again
        <input aria-label="Opening password again" type="password" autoComplete="off" value={again} onChange={(e) => setAgain(e.target.value)} />
      </label>
      <label>
        Password to change the permissions
        <input aria-label="Permissions password" type="password" autoComplete="off" value={owner} onChange={(e) => setOwner(e.target.value)} />
      </label>
      <label>
        Strength
        <select aria-label="Strength" value={strength} onChange={(e) => setStrength(e.target.value as 'aes256' | 'aes128')}>
          <option value="aes256">AES 256-bit (recommended)</option>
          <option value="aes128">AES 128-bit (older readers)</option>
        </select>
      </label>
      <fieldset>
        <legend>Allow</legend>
        {LABELS.map(([key, label]) => (
          <label key={key}>
            <input type="checkbox" checked={permissions[key]} onChange={(e) => setPermissions({ ...permissions, [key]: e.target.checked })} /> {label}
          </label>
        ))}
      </fieldset>
      <p className={invalid ? 'pw-error' : 'pw-hint'}>{invalid ?? 'The passwords are kept in memory only while the document is open. Forgotten passwords cannot be recovered. Programs that ignore permissions can still do what the document forbids once it is open.'}</p>
    </Dialog>
  );
}

/** Asks the reader to confirm a step that weakens protection. */
export function ConfirmDialog(props: { message: string; okLabel: string; onConfirm(): void; onCancel(): void }) {
  return (
    <Dialog
      title="Confirm"
      testId="confirm-dialog"
      onCancel={props.onCancel}
      actions={
        <>
          <button type="button" onClick={props.onCancel} data-autofocus>Cancel</button>
          <button type="button" onClick={props.onConfirm}>{props.okLabel}</button>
        </>
      }
    >
      <p>{props.message}</p>
    </Dialog>
  );
}

/** A new file is made from protected material: it is protected with new passwords, or the reader says it may be saved without protection. */
export function OutputProtectionDialog(props: { message: string; onChoose(choice: OutputChoice): void; onCancel(): void }) {
  const [protect, setProtect] = useState(false);
  if (protect) return <ProtectDialog title="Protect the new file" onCancel={props.onCancel} onConfirm={(settings) => props.onChoose({ kind: 'fresh', settings })} />;
  return (
    <Dialog
      title="Protection of the new file"
      testId="output-protection-dialog"
      onCancel={props.onCancel}
      actions={
        <>
          <button type="button" onClick={props.onCancel} data-autofocus>Cancel</button>
          <button type="button" onClick={() => props.onChoose({ kind: 'plain' })}>Save without protection</button>
          <button type="button" onClick={() => setProtect(true)}>Protect with new passwords…</button>
        </>
      }
    >
      <p>{props.message}</p>
    </Dialog>
  );
}
