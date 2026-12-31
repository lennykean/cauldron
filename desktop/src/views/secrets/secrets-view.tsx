// Logins and Secrets: everything that belongs to the person and not to a project, and who may use it. The values are
// not here, and nobody can have them shown.

import type { ContainerSummary, Logins } from '@cauldron/api-client';
import { messageOf } from '@cauldron/shared';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useHost } from '../../host/host.ts';
import { useEngine, useLists } from '../../model/engine.ts';
import { ago } from '../../model/format.ts';
import { HOME, PROGRAMS, protectionOf, secretsOf, whoOf, type HomeFiles, type SecretPermission, type SecretRow } from '../../model/secrets.ts';
import { useNow } from '../../model/use-now.ts';
import type { LoginTask, ViewParams } from '../../protocol.ts';
import { mountOption } from '../../../../extension/container-tools/src/readers.ts';
import { Button } from '../../ui/button.tsx';
import { Empty } from '../../ui/empty.tsx';
import { Icon } from '../../ui/icon.tsx';
import { showMenu } from '../../ui/menu.tsx';
import { Page } from '../../ui/page.tsx';
import { Waiting } from '../../ui/progress.tsx';
import styles from './secrets.module.css';

/** Nobody says when a file is new. */
const AGAIN = 3000;
/** After the engine has gone, or has not answered. */
const RETRY = 1000;
const NO_FILES: HomeFiles = { entries: [], others: new Map() };
const NONE: readonly ContainerSummary[] = [];

/** Taken back while somebody looks at the page: the line stays, with what they have to know. */
type TakenBack = ReadonlyMap<string, SecretPermission>;
const keyOf = (row: SecretRow, { login, project, at }: SecretPermission) => `${row.id} ${login} ${project.id} ${at ?? ''}`;

export function SecretsView({ find }: ViewParams['logins']) {
  const host = useHost();
  const { cauldron } = useEngine();
  const { logins, error } = useLogins();
  const { files, look } = useFiles(logins);
  const containers = useLists().containers ?? NONE;
  const now = useNow();
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [takenBack, setTakenBack] = useState<TakenBack>(new Map());
  useEffect(() => host.title('Logins and Secrets'), [host]);
  const sections = useMemo(() => logins && files && secretsOf(logins, files, containers), [logins, files, containers]);
  useFound(find, sections, setOpen);

  const manage = (task: LoginTask) => host.do({ action: 'logins', ...task });
  if (!logins) return error ? <Empty title="Cannot list the logins">{messageOf(error)}</Empty> : <Waiting />;
  if (logins.lock === 'closed') {
    const isGone = logins.protection?.kind === 'browser';
    return (
      <Empty title="Logins and secrets are locked" actions={<Button look="solid" onClick={() => manage({ task: 'unlock' })}>Unlock…</Button>}>
        {isGone ? 'The browser has lost the key.' : `Opens with your ${logins.protection?.kind}`}
      </Empty>
    );
  }
  if (!sections) return <Waiting />;

  const fold = (id: string) => setOpen((known) => (known.has(id) ? new Set([...known].filter((one) => one !== id)) : new Set(known).add(id)));
  const takeBack = async (row: SecretRow, permission: SecretPermission) => {
    try {
      await cauldron.logins.forbid(permission.login, permission.project, { at: permission.at ?? undefined });
      setTakenBack((known) => new Map(known).set(keyOf(row, permission), permission));
    } catch (error) {
      host.do({ action: 'notify', kind: 'error', text: `Cannot revoke this: ${messageOf(error)}` });
    }
    void look();
  };
  const { text, action } = protectionOf(logins.protection);
  const add = (element: Element) =>
    showMenu(
      [
        { label: 'Login…', icon: 'network', run: () => manage({ task: 'add', kind: 'login' }) },
        { label: 'SSH Key…', icon: 'key', run: () => manage({ task: 'add', kind: 'ssh' }) },
        { label: 'Variables…', icon: 'code', run: () => manage({ task: 'add', kind: 'variable' }) },
        { label: 'File or Folder…', icon: 'file', run: () => manage({ task: 'add', kind: 'file' }) },
      ],
      element,
    );

  return (
    <Page
      title="Logins and Secrets"
      meta="Environments ask first"
      actions={
        <Button look="solid" icon="plus" aria-haspopup="menu" onClick={({ currentTarget }) => add(currentTarget)}>
          Add
        </Button>
      }
    >
      <p className={styles.kept}>
        <Icon name="lock" />
        <span>
          {text}{' '}
          <Button link onClick={() => manage({ task: 'protect' })}>
            {action}
          </Button>
        </span>
      </p>
      {logins.lock === 'lost' && <p className={styles.lost}>The browser has lost the key, so earlier logins, variables and files are gone.</p>}
      <div className={styles.secrets}>
        <div className={styles.heads} aria-hidden>
          <span>Access</span>
          <span>Last used</span>
        </div>
        {sections.map(({ id, title, rows }) => (
          <section key={id} aria-label={title}>
            <h2>{title}</h2>
            {rows.length === 0 && <p className={styles.note}>None</p>}
            {rows.map((row) => (
              <Line key={row.id} row={row} now={now} isOpen={open.has(row.id)} takenBack={takenBack} onFold={() => fold(row.id)} onTakeBack={(permission) => void takeBack(row, permission)} />
            ))}
          </section>
        ))}
        <p className={styles.others}>Not listed: GitHub logins of extensions, forgotten on reload</p>
      </div>
    </Page>
  );
}

interface LineProps {
  row: SecretRow;
  now: number;
  isOpen: boolean;
  takenBack: TakenBack;
  onFold(): void;
  onTakeBack(permission: SecretPermission): void;
}

function Line({ row, now, isOpen, takenBack, onFold, onTakeBack }: LineProps) {
  const { id, name, about, used } = row;
  // Nobody notes it when somebody starts a container with a file by hand.
  const when = used ? `${ago(Math.max(now - used.time, 0))}, ${used.by}` : row.path ? '' : 'Never';
  return (
    <div className={styles.secret} data-open={isOpen || undefined}>
      <button type="button" id={`secret ${id}`} className={styles.row} aria-expanded={isOpen} onClick={onFold}>
        <Icon name={isOpen ? 'down' : 'right'} />
        <span className={styles.name} title={name}>
          {name}
        </span>
        <span className={styles.about} title={about}>
          {about}
        </span>
        <span className={styles.who}>{whoOf(row)}</span>
        <span className={styles.used} title={when}>
          {when}
        </span>
      </button>
      {isOpen && <Details row={row} now={now} takenBack={takenBack} onTakeBack={onTakeBack} />}
    </div>
  );
}

function Details({ row, now, takenBack, onTakeBack }: Pick<LineProps, 'row' | 'now' | 'takenBack' | 'onTakeBack'>) {
  const host = useHost();
  const { login, name, path, key, isFolder, isMissing, canReplace, origin, permissions, containers } = row;
  const known = new Set(permissions.map((permission) => keyOf(row, permission)));
  const gone = [...takenBack].filter(([key]) => key.startsWith(`${row.id} `) && !known.has(key)).map(([, permission]) => permission);
  const which = login ? { id: login } : { path: path! };
  const isOfProgram = !path && !canReplace && !key;
  return (
    <div className={styles.details}>
      {origin && <p>{origin}</p>}
      {permissions.map((permission) => (
        <div key={keyOf(row, permission)} className={styles.project}>
          <UserLink permission={permission} />
          <span>{permission.covers}</span>
          <Button link aria-label={`Revoke ${name} for ${permission.project.name}`} onClick={() => onTakeBack(permission)}>
            Revoke
          </Button>
          <span className={styles.used}>{permission.used ? ago(Math.max(now - permission.used.time, 0)) : path ? '' : 'Never'}</span>
        </div>
      ))}
      {gone.map((permission) => (
        <div key={keyOf(row, permission)} className={styles.project} data-gone>
          <UserLink permission={permission} />
          <span role="status">{permission.after ? `Revoked. ${permission.after}` : 'Revoked'}</span>
        </div>
      ))}
      {containers.map((container) => (
        <div key={container.name} className={styles.project}>
          <Button link onClick={() => host.do({ action: 'open', view: 'container', params: { container: container.name } })}>
            {container.name}
          </Button>
          <span>Mounted at {container.at} until the container is removed</span>
        </div>
      ))}
      <div className={styles.actions}>
        {path && !isMissing && (
          <>
            <Button small look="outlined" onClick={() => host.do({ action: 'files', home: true, path })}>
              {isFolder ? 'Open Folder' : 'Open'}
            </Button>
            <Button small look="outlined" tip={mountOption(name)} onClick={() => host.do({ action: 'copy', text: mountOption(name) })}>
              Copy -v Option
            </Button>
          </>
        )}
        {key && (
          <Button small look="outlined" tip="For your account at the server" onClick={() => host.do({ action: 'copy', text: key })}>
            Copy Public Key
          </Button>
        )}
        {canReplace && (
          <Button small look="outlined" onClick={() => host.do({ action: 'logins', task: 'replace', ...which })}>
            Replace…
          </Button>
        )}
        <Button small look="outlined" onClick={() => host.do({ action: 'logins', task: 'remove', ...which })}>
          Remove…
        </Button>
      </div>
      {isOfProgram && <p>To switch accounts, sign in again in {name}.</p>}
    </div>
  );
}

function UserLink({ permission: { project, isContainer } }: { permission: SecretPermission }) {
  const host = useHost();
  const { id, name } = project;
  return isContainer ? (
    <Button link onClick={() => host.do({ action: 'open', view: 'container', params: { container: id } })}>
      {name}
    </Button>
  ) : (
    <Button link tip={`${name} access`} onClick={() => host.do({ action: 'open', view: 'access', params: { project: name } })}>
      {name}
    </Button>
  );
}

/** Always as they are now: a question in the window can change them at any time. */
function useLogins() {
  const { cauldron } = useEngine();
  const [logins, setLogins] = useState<Logins>();
  const [error, setError] = useState<unknown>();
  useEffect(() => {
    const stopped = new AbortController();
    const { signal } = stopped;
    void (async () => {
      while (!signal.aborted) {
        try {
          for await (const logins of await cauldron.logins.follow({ signal })) {
            setLogins(logins);
            setError(undefined);
          }
        } catch (error) {
          if (!signal.aborted) setError(error);
        }
        if (!signal.aborted) await new Promise((resolve) => setTimeout(resolve, RETRY));
      }
    })();
    return () => stopped.abort();
  }, [cauldron]);
  return { logins, error };
}

/** The files in Cauldron's own home folder. While they are locked, nobody asks for them: that would open a question. */
function useFiles(logins: Logins | undefined) {
  const { cauldron } = useEngine();
  const [files, setFiles] = useState<HomeFiles>();
  const isLocked = !logins || logins.lock === 'closed';
  const below = JSON.stringify(logins?.logins.filter(({ kind, name }) => kind === 'file' && !(name in PROGRAMS)).map(({ name }) => name) ?? []);
  const look = useCallback(async () => {
    if (isLocked) return;
    const place = { host: true } as const;
    const [entries, others] = await Promise.all([
      cauldron.files.list(place, HOME).catch(() => []),
      Promise.all((JSON.parse(below) as string[]).map(async (path) => [path, await cauldron.files.stat(place, path).catch(() => null)] as const)),
    ]);
    const found = { entries, others: new Map(others) };
    setFiles((known) => (known && textOf(known) === textOf(found) ? known : found));
  }, [cauldron, isLocked, below]);
  useEffect(() => {
    void look();
    const clock = setInterval(() => document.hidden || void look(), AGAIN);
    return () => clearInterval(clock);
  }, [look]);
  return { files: isLocked ? NO_FILES : files, look };
}
const textOf = ({ entries, others }: HomeFiles) => JSON.stringify([entries, ...others]);

/** Opens the line that somebody has come for, once. */
function useFound(find: string | undefined, sections: ReturnType<typeof secretsOf> | undefined, setOpen: (open: ReadonlySet<string>) => void): void {
  const isDone = useRef(false);
  useEffect(() => {
    if (!find || !sections || isDone.current) return;
    const row = sections.flatMap(({ rows }) => rows).find(({ id, login, path }) => id === find || login === find || path === find);
    if (!row) return;
    isDone.current = true;
    setOpen(new Set([row.id]));
    const line = document.getElementById(`secret ${row.id}`);
    line?.focus({ preventScroll: true });
    line?.scrollIntoView({ block: 'center' });
  }, [find, sections, setOpen]);
}
