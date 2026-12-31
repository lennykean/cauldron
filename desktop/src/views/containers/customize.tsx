import type { EnvironmentHome } from '@cauldron/api-client';
import { messageOf, nameFrom, type Wish } from '@cauldron/shared';
import { useEffect, useState } from 'react';
import { useEngine } from '../../model/engine.ts';
import { originOf } from '../../model/project-page.ts';
import { mountProblem } from '../../model/environment-home.ts';
import { Button } from '../../ui/button.tsx';
import { Check, Field, Labeled } from '../../ui/field.tsx';
import { Page, PageSection } from '../../ui/page.tsx';
import { readHomeChoices } from '../settings/home-defaults.ts';
import styles from './customize.module.css';

export type NewEnvironment = Extract<Wish, { does: 'create' | 'chooseFolder' }>;

interface CustomizeProps {
  wish: NewEnvironment;
  onCreate(home: EnvironmentHome, name?: string): void;
  onCancel(): void;
}

export function Customize({ wish, onCreate, onCancel }: CustomizeProps) {
  const { cauldron } = useEngine();
  const [choices, setChoices] = useState<Awaited<ReturnType<typeof readHomeChoices>>>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const from = wish.does === 'create' ? wish.from : undefined;
  const [name, setName] = useState(wish.does === 'create' ? wish.name ?? '' : '');
  const [home, setHome] = useState<EnvironmentHome>();
  const [targets, setTargets] = useState<Record<string, string>>({});

  useEffect(() => {
    const stopped = new AbortController();
    const { signal } = stopped;
    setError('');
    setHome(undefined);
    void readHomeChoices(cauldron, undefined, signal).then(
      result => {
        if (signal.aborted) return;
        setChoices(result);
        setHome(result.defaults);
      },
      problem => { if (!signal.aborted) setError(messageOf(problem)); },
    );
    return () => stopped.abort();
  }, [cauldron, revision]);

  const normalized = nameFrom(name);
  const nameProblem = name && normalized.length < 2 ? 'At least two letters or digits.' : undefined;
  const source = from && originOf({ source: from, git: null });
  const bindings = home?.bindings.map(row => ({ ...row, target: targets[row.source] ?? row.target })) ?? [];
  const invalid = bindings.some(({ target, source }) => mountProblem(target, bindings, source));
  return (
    <div className={styles.area} onKeyDown={({ key }) => key === 'Escape' && onCancel()}>
      <Page title="Customize" meta={source}>
        <form className={styles.form} onSubmit={event => {
          event.preventDefault();
          if (home && !nameProblem && !invalid) onCreate({ variables: home.variables, bindings }, normalized || undefined);
        }}>
          {from && (
            <Labeled label="Environment name" problem={nameProblem}>
              <Field autoFocus aria-label="Environment name" placeholder={'template' in from ? from.template : 'Automatic'} value={name} onChange={setName} hint={normalized !== name && normalized} />
            </Labeled>
          )}
          {error ? (
            <div className={styles.actions}>
              <span role="alert">{error}</span>
              <Button small onClick={() => setRevision(n => n + 1)}>Retry</Button>
              <Button small onClick={() => {
                const empty = { variables: [], bindings: [] };
                setChoices({ defaults: empty, available: empty });
                setHome(empty);
                setError('');
              }}>Use None</Button>
            </div>
          ) : !choices || !home ? <span role="status">Loading…</span> : (
            <>
              <PageSection title="Variables">
                <div className={styles.variables}>
                  {!choices.available.variables.length && 'None'}
                  {choices.available.variables.map(name => (
                    <Check key={name} checked={home.variables.includes(name)} onChange={checked =>
                      setHome({ ...home, variables: checked ? [...home.variables, name] : home.variables.filter(other => other !== name) })}>
                      <code>{name}</code>
                    </Check>
                  ))}
                </div>
              </PageSection>
              <PageSection title="Bind mounts">
                {!choices.available.bindings.length && 'None'}
                {choices.available.bindings.map(row => {
                  const { source, readOnly } = row;
                  const target = targets[source] ?? row.target;
                  const checked = home.bindings.some(other => other.source === source);
                  const problem = checked ? mountProblem(target, bindings, source) : undefined;
                  return (
                    <div key={source} className={styles.binding}>
                      <Check checked={checked} onChange={include =>
                        setHome({ ...home, bindings: include ? [...home.bindings, row] : home.bindings.filter(other => other.source !== source) })}>
                        <code>{source}</code>
                      </Check>
                      <Field mono aria-label={`Mount path ${source}`} disabled={!checked} value={target} hint={readOnly ? 'Read-only' : undefined}
                        onChange={value => setTargets({ ...targets, [source]: value })} problem={problem} />
                      {problem && <span role="alert">{problem}</span>}
                    </div>
                  );
                })}
              </PageSection>
              {(choices.available.variables.length > 0 || choices.available.bindings.length > 0) && (
                <div className={styles.actions}>
                  <Button small onClick={() => { setHome(choices.defaults); setTargets({}); }}>Restore Defaults</Button>
                  <Button small onClick={() => setHome({ variables: [], bindings: [] })}>Clear All</Button>
                </div>
              )}
            </>
          )}
          <div className={styles.actions}>
            <Button type="submit" look="solid" disabled={!home || !!nameProblem || invalid}>{!from ? 'Open Folder…' : wish.does === 'create' && !wish.runs ? 'Clone without Running' : 'Create Environment'}</Button>
            <Button look="outlined" autoFocus={!from} onClick={onCancel}>Cancel</Button>
          </div>
        </form>
      </Page>
    </div>
  );
}
