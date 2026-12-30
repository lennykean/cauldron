import { ApiError, type LoginProject, type Logins } from '@cauldron/api-client';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { nameIn } from '../../../../extension/container-tools/src/readers.ts';
import { useHost } from '../../host/host.ts';
import { useEngine, useLists } from '../../model/engine.ts';
import { Button, IconButton } from '../../ui/button.tsx';
import { itemsOf, projectNeeds, requested, type Item, type Kind, type Need } from './home-data.ts';
import { selection } from './home-defaults.ts';
import styles from './home.module.css';

interface HomeProps {
  kind: Kind;
  title: string;
  action: ReactNode;
  children(items: Item[], revision: number): ReactNode;
}

export function HomeSection({ kind, title, action, children }: HomeProps) {
  const host = useHost();
  const { cauldron } = useEngine();
  const [snapshot, setSnapshot] = useState<{ lock: Logins['lock']; items: Item[] }>();
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision(n => n + 1);

  useEffect(() => {
    const stopped = new AbortController();
    const { signal } = stopped;
    setFailed(false);
    void (async () => {
      try {
        for await (const { logins, lock } of await cauldron.logins.follow({ signal })) {
          if (signal.aborted) return;
          setSnapshot({ lock, items: lock === 'closed' ? [] : itemsOf(logins, kind) });
        }
      } catch {
        if (signal.aborted) return;
      }
      if (!signal.aborted) setFailed(true);
    })();
    return () => stopped.abort();
  }, [cauldron, kind, revision]);

  const open = !failed && snapshot && snapshot.lock !== 'closed';
  return (
    <section>
      <div className={styles.header}>
        <h2>{title}</h2>
        {open && action}
        <IconButton icon="reload" label="Refresh" onClick={refresh} />
      </div>
      {failed ? <p role="alert">Cannot load {title.toLowerCase()}.</p>
        : !snapshot ? <span role="status">Loading…</span>
        : snapshot.lock === 'closed' ? (
          <Button look="outlined" icon="lock" onClick={() => host.do({ action: 'logins', task: 'unlock' })}>Unlock…</Button>
        ) : (
          <>
            {snapshot.lock === 'lost' && <p role="alert">The browser lost the key to earlier logins and files.</p>}
            <Requests kind={kind} items={snapshot.items} revision={revision} />
            {children(snapshot.items, revision)}
          </>
        )}
    </section>
  );
}

function Project({ project }: { project: LoginProject }) {
  const host = useHost();
  const { containers } = useLists();
  const container = containers.some(({ Id }) => Id === project.id);
  return container ? (
    <Button link onClick={() => host.do({ action: 'open', view: 'container', params: { container: project.id } })}>{project.name} (container)</Button>
  ) : (
    <Button link tip="Environment access" onClick={() => host.do({ action: 'open', view: 'access', params: { project: project.id } })}>{project.name}</Button>
  );
}

function Change({ label, name, change }: { label: string; name: string; change(): Promise<unknown> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = async () => {
    setBusy(true);
    setError('');
    try {
      await change();
    } catch (error) {
      setError(error instanceof ApiError && error.status === 403 ? 'Access denied.' : 'Cannot change access.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Button small look="outlined" aria-label={label + ' ' + name} disabled={busy} onClick={run}>{busy ? 'Waiting…' : label}</Button>
      {error && <span role="alert">{error}</span>}
    </>
  );
}

export function Scope({ name, items }: { name: string; items: Item[] }) {
  const { cauldron } = useEngine();
  const all = items.some(item => !item.isSecret);
  return (
    <div className={styles.scope}>
      {!items.some(item => item.grants.length) && !all && 'Ask first'}
      {all && <span>All environments</span>}
      {items.flatMap(item => item.grants.map(({ project, mayWrite }) => (
        <div className={styles.line} key={item.id + '/' + project.id}>
          <Project project={project} />
          <span>{mayWrite ? 'Read and write' : 'Read'}</span>
          {item.name === name ? (
            <Change label="Revoke" name={nameIn(name) + ' for ' + project.name} change={() => cauldron.logins.forbid(item.id, project)} />
          ) : <span>via <code>{nameIn(item.name)}</code></span>}
        </div>
      )))}
    </div>
  );
}

function Requests({ kind, items, revision }: { kind: Kind; items: Item[]; revision: number }) {
  const { cauldron } = useEngine();
  const [needs, setNeeds] = useState<Need[]>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const stopped = new AbortController();
    const { signal } = stopped;
    setFailed(false);
    void projectNeeds(cauldron, kind, signal).then(
      result => { if (!signal.aborted) setNeeds(result); },
      () => { if (!signal.aborted) setFailed(true); },
    );
    return () => stopped.abort();
  }, [cauldron, kind, revision]);
  if (failed) return <p role="alert">Cannot load environment requests.</p>;
  const pending = needs?.filter(need => requested(items, need));
  if (!pending?.length) return null;
  return (
    <div className={styles.requests}>
      <h3>Environment requests</h3>
      {pending.map(({ project, name, write }) => (
        <div className={styles.line} key={project.id + '/' + name}>
          <Project project={project} />
          <code>{nameIn(name)}</code>
          <span>{write ? 'Read and write' : 'Read'}</span>
          <Change label="Give…" name={nameIn(name) + ' to ' + project.name} change={async () => {
            const answer = await cauldron.environments.ask(project.name, name);
            if (answer.state !== 'allowed') throw new Error('Access unchanged');
          }} />
        </div>
      ))}
    </div>
  );
}

interface DefaultsProps {
  kind: Kind;
  names: string[];
  revision: number;
  children(toggle: (name: string) => ReactNode): ReactNode;
}

export function useDefaults(kind: Kind, names: string[], revision: number) {
  const host = useHost();
  const { cauldron } = useEngine();
  const saving = useRef<Promise<unknown> | undefined>(undefined);
  const [saved, setSaved] = useState<string[]>();
  const [phase, setPhase] = useState<'loading' | 'ready' | 'saving' | 'failed'>('loading');
  const [error, setError] = useState('');
  useEffect(() => {
    const stopped = new AbortController();
    setPhase('loading');
    setError('');
    const read = async () => {
      // A refresh while the editor is saving must see the outcome of that save.
      if (saving.current) await saving.current;
      stopped.signal.throwIfAborted();
      return selection(cauldron, kind, stopped.signal);
    };
    void read().then(result => {
      if (stopped.signal.aborted) return;
      setSaved(result);
      setPhase('ready');
    }, () => { if (!stopped.signal.aborted) setPhase('failed'); });
    return () => stopped.abort();
  }, [cauldron, kind, revision]);
  const enabled = [...new Set(saved ?? names)];
  const save = async (next: string[]) => {
    setError('');
    setPhase('saving');
    try {
      const request = host.ask('updateHomeDefaults', { kind, names: next, previous: saved ?? null });
      saving.current = request;
      const answer = await request;
      if (!answer?.ok) {
        setError(answer?.error ?? 'Cannot save defaults.');
        return false;
      }
      setSaved(next);
      return true;
    } catch {
      setError('Cannot save defaults.');
      return false;
    } finally {
      saving.current = undefined;
      setPhase('ready');
    }
  };
  return { phase, enabled, save, error };
}

export function Defaults({ kind, names, revision, children }: DefaultsProps) {
  const { phase, enabled, save, error } = useDefaults(kind, names, revision);
  const toggle = (name: string) => (
    <label className={styles.check}>
      <input type="checkbox" disabled={phase !== 'ready'} checked={enabled.includes(name)}
        aria-label={'Default ' + nameIn(name)}
        onChange={event => void save(event.target.checked ? [...enabled, name] : enabled.filter(entry => entry !== name))} />
      Default
    </label>
  );
  return (
    <>
      {phase === 'failed' ? <p role="alert">Cannot load defaults.</p> : phase === 'loading' ? <span role="status">Loading…</span> : (
        <div className={styles.line}>
          <Button link disabled={phase !== 'ready' || !enabled.length} onClick={() => void save([])}>Clear defaults</Button>
          {phase === 'saving' && <span role="status">Saving…</span>}
          {error && <span role="alert">{error}</span>}
        </div>
      )}
      {children(phase === 'loading' || phase === 'failed' ? () => null : toggle)}
    </>
  );
}
