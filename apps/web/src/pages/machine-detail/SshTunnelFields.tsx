import type { ChangeEvent, ReactNode } from 'react';
import { Field, TextInput } from '../../components/ui/fields';

/** The SSH tunnel values that the add form and the edit form share */
export interface SshTunnelValues {
  sshTunnel: boolean;
  sshUser: string;
  sshPort: number;
  /** A new secret. Empty means "keep the saved one" (or none, when adding). */
  sshPassword: string;
  sshPrivateKey: string;
  sshPassphrase: string;
}

export const EMPTY_SSH_TUNNEL: SshTunnelValues = {
  sshTunnel: false,
  sshUser: 'user',
  sshPort: 22,
  sshPassword: '',
  sshPrivateKey: '',
  sshPassphrase: '',
};

/** What the server has saved for a machine, and what the user asked to remove. Only on the edit form. */
export interface SavedSshSettings {
  hasPassword: boolean;
  hasPrivateKey: boolean;
  hasPassphrase: boolean;
  /** The SHA256 fingerprint of the control's host key, or empty before the first connection */
  hostKey: string;
  removePassword: boolean;
  removePrivateKey: boolean;
  removePassphrase: boolean;
  forgetHostKey: boolean;
  /** A new IP address or SSH port moves the saved secret: the server refuses the save until the user types it again or removes it */
  mustTypeAgain: { password: boolean; privateKey: boolean; passphrase: boolean };
  /**
   * A new IP address or SSH port moves a saved secret, also after the user typed it again or removed it.
   * With the tunnel off, the boxes show while this is true, so they do not close while the user types.
   */
  secretsMove: boolean;
  toggle: (what: 'removePassword' | 'removePrivateKey' | 'removePassphrase' | 'forgetHostKey') => void;
}

interface SshTunnelFieldsProps {
  idPrefix: string;
  values: SshTunnelValues;
  onChange: <Key extends keyof SshTunnelValues>(field: Key, value: SshTunnelValues[Key]) => void;
  saved?: SavedSshSettings;
  disabled?: boolean;
}

const LINK_CLASSES = 'border-0 bg-transparent p-0 font-semibold text-primary-text underline-offset-2 hover:underline';

/** The text under a secret box: what happens to the secret on save */
function secretHint(what: string, typed: string, saved: boolean | undefined, removing: boolean | undefined): string {
  if (typed !== '') return `This new ${what} is saved with the settings.`;
  if (removing) return `The saved ${what} is removed with the settings.`;
  if (saved) return `A ${what} is saved. Leave this empty to keep it.`;
  return `No ${what} is saved.`;
}

interface SecretHintProps {
  what: 'password' | 'passphrase' | 'key';
  typed: string;
  hasSaved: boolean | undefined;
  removing: boolean | undefined;
  /** The same sentences as the refusal of the server (checkSavedPasswordsStay) */
  mustTypeAgain: boolean | undefined;
  onToggleRemove: (() => void) | undefined;
  children?: ReactNode;
}

/** The hint of a secret box, with its Remove link. A secret that must be typed again is told in a live region, as for the FTP password. */
function SecretHint({ what, typed, hasSaved, removing, mustTypeAgain, onToggleRemove, children }: SecretHintProps) {
  return (
    <>
      <span aria-live="polite">
        {mustTypeAgain && (
          <span className="font-semibold text-primary-text">
            {`Type the ${what} again. You changed the IP address or the SSH port. `
              + `Chatter does not send a saved ${what} to a new address. To use no ${what}, click Remove ${what}.`}
          </span>
        )}
      </span>
      {!mustTypeAgain && secretHint(what, typed, hasSaved, removing)}{' '}
      {children}
      {hasSaved && onToggleRemove && (
        <button type="button" className={LINK_CLASSES} onClick={onToggleRemove}>
          {removing ? `Keep ${what}` : `Remove ${what}`}
        </button>
      )}
    </>
  );
}

/**
 * "SSH tunnel (encrypted LSV2)": newer HEIDENHAIN controls answer LSV2 only through SSH.
 * The server never sends a saved password, key or passphrase back, so the boxes start empty.
 */
export function SshTunnelFields({ idPrefix, values, onChange, saved, disabled }: SshTunnelFieldsProps) {
  const id = (name: string) => `${idPrefix}-ssh-${name}`;

  const readKeyFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (file) onChange('sshPrivateKey', await file.text());
    event.target.value = '';
  };

  return (
    <fieldset className="m-0 flex flex-col gap-3 border-0 p-0">
      <legend className="mb-2.5 p-0 font-bold">SSH tunnel (encrypted LSV2)</legend>
      <label className="inline-flex items-center gap-2 text-zinc-100">
        <input
          type="checkbox"
          checked={values.sshTunnel}
          onChange={event => onChange('sshTunnel', event.target.checked)}
          disabled={disabled}
          className="size-4 accent-primary"
        />
        Reach LSV2 through an SSH tunnel
      </label>
      <p className="m-0 text-xs text-zinc-300">
        Turn this on when the control takes the connection on port 19000 but never answers: newer TNC software allows LSV2 only through SSH.
      </p>
      {/* With the tunnel off, the boxes still show while a saved secret moves, so the user can type it again or remove it */}
      {(values.sshTunnel || saved?.secretsMove) && (
        <div className="grid grid-cols-[repeat(auto-fit,minmax(12.5rem,1fr))] gap-3.5">
          <Field id={id('user')} label="SSH username">
            <TextInput
              id={id('user')}
              value={values.sshUser}
              onChange={event => onChange('sshUser', event.target.value)}
              placeholder="user"
              autoComplete="off"
              disabled={disabled}
            />
          </Field>
          <Field id={id('port')} label="SSH port">
            <TextInput
              id={id('port')}
              type="number"
              mono
              value={values.sshPort}
              onChange={event => onChange('sshPort', parseInt(event.target.value) || 22)}
              disabled={disabled}
            />
          </Field>
          <Field
            id={id('password')}
            label="SSH password (if the control takes one)"
            hint={<SecretHint
              what="password"
              typed={values.sshPassword}
              hasSaved={saved?.hasPassword}
              removing={saved?.removePassword}
              mustTypeAgain={saved?.mustTypeAgain.password}
              onToggleRemove={saved && (() => saved.toggle('removePassword'))}
            />}
          >
            <TextInput
              id={id('password')}
              type="password"
              autoComplete="new-password"
              value={values.sshPassword}
              onChange={event => onChange('sshPassword', event.target.value)}
              aria-describedby={`${id('password')}-hint`}
              disabled={disabled}
            />
          </Field>
          <Field
            id={id('passphrase')}
            label="Key passphrase (if the key has one)"
            hint={<SecretHint
              what="passphrase"
              typed={values.sshPassphrase}
              hasSaved={saved?.hasPassphrase}
              removing={saved?.removePassphrase}
              mustTypeAgain={saved?.mustTypeAgain.passphrase}
              onToggleRemove={saved && (() => saved.toggle('removePassphrase'))}
            />}
          >
            <TextInput
              id={id('passphrase')}
              type="password"
              autoComplete="new-password"
              value={values.sshPassphrase}
              onChange={event => onChange('sshPassphrase', event.target.value)}
              aria-describedby={`${id('passphrase')}-hint`}
              disabled={disabled}
            />
          </Field>
          <Field
            id={id('key')}
            className="col-span-full"
            label="Private key"
            hint={<SecretHint
              what="key"
              typed={values.sshPrivateKey}
              hasSaved={saved?.hasPrivateKey}
              removing={saved?.removePrivateKey}
              mustTypeAgain={saved?.mustTypeAgain.privateKey}
              onToggleRemove={saved && (() => saved.toggle('removePrivateKey'))}
            >
              Paste the whole key, from -----BEGIN to -----END, or pick the key file. The key gives a shell on the control: use a key for Chatter only.{' '}
            </SecretHint>}
          >
            <textarea
              id={id('key')}
              rows={4}
              spellCheck={false}
              autoComplete="off"
              value={values.sshPrivateKey}
              onChange={event => onChange('sshPrivateKey', event.target.value)}
              placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
              aria-describedby={`${id('key')}-hint`}
              disabled={disabled}
              className="rounded-md border border-zinc-700 bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-50 placeholder:text-zinc-400"
            />
            <input
              type="file"
              aria-label="Private key file"
              onChange={readKeyFile}
              disabled={disabled}
              className="text-xs text-zinc-300"
            />
          </Field>
          {saved && (
            <div className="col-span-full flex flex-col gap-1">
              <span className="text-xs font-semibold text-zinc-300">Host key of the control</span>
              {saved.hostKey ? (
                <div className="flex flex-wrap items-center gap-2">
                  <code className={saved.forgetHostKey ? 'text-xs text-zinc-400 line-through' : 'text-xs text-zinc-100'}>{saved.hostKey}</code>
                  <button type="button" className={LINK_CLASSES} onClick={() => saved.toggle('forgetHostKey')}>
                    {saved.forgetHostKey ? 'Keep host key' : 'Forget host key'}
                  </button>
                </div>
              ) : (
                <span className="text-xs text-zinc-300">Saved at the first connection. After that, Chatter refuses a control that shows another key.</span>
              )}
              {saved.forgetHostKey && (
                <span className="text-xs text-zinc-300">Chatter trusts the key that the control shows at the next connection. Do this only when the control was replaced or reinstalled.</span>
              )}
            </div>
          )}
        </div>
      )}
    </fieldset>
  );
}
