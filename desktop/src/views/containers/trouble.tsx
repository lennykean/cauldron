// Why the files of a project could not be had, and what helps. It stands below the field where somebody has typed the
// address, and on the page of a project that has nothing yet.

import type { CreateEnvironmentOptions, EnvironmentSource, EnvironmentStep } from '@cauldron/api-client';
import { wholeRepository } from '@cauldron/shared';
import { useState, type FormEvent, type ReactNode } from 'react';
import { useHost } from '../../host/host.ts';
import { computer } from '../../model/computer.ts';
import { plural } from '../../model/format.ts';
import { serverOf } from '../../model/project-page.ts';
import { Button } from '../../ui/button.tsx';
import { Field } from '../../ui/field.tsx';
import { DownloadActions } from '../download-actions.tsx';
import styles from './trouble.module.css';

interface TroubleProps {
  text: string;
  reason?: EnvironmentStep['reason'];
  /** The last that a program has written. */
  lines?: string[];
  source: EnvironmentSource | null;
  onAgain(change?: Pick<CreateEnvironmentOptions, 'login'> & Partial<Pick<CreateEnvironmentOptions, 'from'>>): void;
}

export function Trouble({ text, reason, lines, source, onAgain }: TroubleProps) {
  if (reason === 'login' && source && 'git' in source) return <NeedsLogin text={text} server={serverOf(source.git)} onLogin={(login) => onAgain({ login })} />;
  const again = (
    <DownloadActions text={text}>
      <Button look="solid" small onClick={() => onAgain()}>
        Try Again
      </Button>
    </DownloadActions>
  );
  if (reason === 'network') {
    const isOffline = !navigator.onLine;
    return (
      <Says text={isOffline ? `${text.split(' Git says: ')[0]} This ${computer} is offline.` : text}>
        {again}
      </Says>
    );
  }
  if (reason === 'branch' && source && 'git' in source) {
    return (
      <Says text={text}>
        <Button look="solid" small onClick={() => onAgain({ from: { git: wholeRepository(source.git) } })}>
          Clone the Default Branch
        </Button>
      </Says>
    );
  }
  return (
    <Says text={text} lines={lines}>
      {again}
    </Says>
  );
}

/** Nothing of the folder is in Cauldron while this asks. */
export function CannotRead({ files, runsOnly, onAgain, onLeaveOut, onCancel }: { files: string[]; runsOnly?: boolean; onAgain(): void; onLeaveOut(): void; onCancel(): void }) {
  const names = files.slice(0, 3);
  const others = files.length - names.length;
  return (
    <Says
      text={`Cannot read ${names.join(', ')}${others > 0 ? ` and ${plural(others, 'more file')}` : ''}. Nothing is copied yet.`}
    >
      <Button look="solid" small onClick={() => onAgain()}>
        Try Again
      </Button>
      <Button look="outlined" small onClick={onLeaveOut}>
        {runsOnly ? 'Run' : 'Open'} Without {files.length === 1 ? 'It' : 'Them'}
      </Button>
      <Button small onClick={onCancel}>
        Cancel
      </Button>
    </Says>
  );
}

/** A sentence, buttons, and in grey what else is possible. */
export function Says({ text, lines = [], note, children }: { text: ReactNode; lines?: string[]; note?: ReactNode; children: ReactNode }) {
  return (
    <section className={styles.says}>
      <p role="alert">{text}</p>
      {lines.length > 0 && <pre>{lines.join('\n')}</pre>}
      <div className={styles.buttons}>{children}</div>
      {note && <p className={styles.note}>{note}</p>}
    </section>
  );
}

/** These take a token with any name. For all others, wci needs to know who it belongs to. */
const TOKENS: Record<string, { name: string; page: string }> = {
  'github.com': { name: 'x-access-token', page: 'https://github.com/settings/personal-access-tokens/new' },
  'gitlab.com': { name: 'oauth2', page: 'https://gitlab.com/-/user_settings/personal_access_tokens' },
};

/** wci uses the login once. This view neither keeps nor remembers it. */
function NeedsLogin({ text, server, onLogin }: { text: string; server: string; onLogin(login: { username: string; password: string }): void }) {
  const host = useHost();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const token = TOKENS[server];
  const isComplete = !!password && (!!token || !!username);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!isComplete) return;
    onLogin({ username: username || token!.name, password });
    setPassword('');
  };
  return (
    <Says text={text} note="Used once, not saved">
      <form className={styles.login} onSubmit={submit}>
        {/* The cursor is here, so that nobody pastes a token next to the address. */}
        {!token && <Field autoFocus aria-label="User name" placeholder="User name" value={username} onChange={setUsername} />}
        <Field type="password" autoFocus={!!token} autoComplete="off" aria-label={token ? 'Token' : 'Password or token'} placeholder={token ? 'Token' : 'Password or token'} value={password} onChange={setPassword} />
        <Button look="solid" type="submit" disabled={!isComplete}>
          Clone
        </Button>
      </form>
      {token && (
        <Button link onClick={() => host.do({ action: 'browse', address: token.page })}>
          Create token at {server}
        </Button>
      )}
    </Says>
  );
}
