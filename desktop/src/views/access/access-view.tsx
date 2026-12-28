// What the programs of a project may use. One look shows what is open, and one click takes it back.

import type { AccessState, EnvironmentNeed, Logins, ProjectAccess } from '@cauldron/api-client';
import { messageOf } from '@cauldron/shared';
import { useCallback, useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import { useHost } from '../../host/host.ts';
import { byWhom, refusedOf, sectionsOf, wishesOf, type AccessRow } from '../../model/access.ts';
import { useEngine } from '../../model/engine.ts';
import { ago } from '../../model/format.ts';
import { useNow } from '../../model/use-now.ts';
import { Button } from '../../ui/button.tsx';
import { Empty } from '../../ui/empty.tsx';
import { Page } from '../../ui/page.tsx';
import { Waiting } from '../../ui/progress.tsx';
import { StopOther } from '../containers/stop-other.tsx';
import styles from './access.module.css';

const STATES: Record<AccessState, string> = { never: 'Never', asks: 'Asks first', always: 'Always' };
/** For what the engine does not say by itself, such as the last use. */
const AGAIN = 3000;
const NO_LOGINS: Pick<Logins, 'logins' | 'refusals'> = { logins: [], refusals: [] };

export function AccessView({ project }: { project: string }) {
  const host = useHost();
  const { access, logins, needs, error, change, ask } = useAccess(project);
  useEffect(() => host.title('Access'), [host]);
  /** Those that somebody has taken back here. The engine does not know them any more. */
  const [takenBack, setTakenBack] = useState<readonly AccessRow[]>([]);
  /** The question in the window of Cauldron is open. */
  const [asked, setAsked] = useState<{ id: string; state: AccessState }>();
  /** What somebody has given here. */
  const [given, setGiven] = useState<ReadonlySet<string>>(new Set());
  const [isAsking, setAsking] = useState<string>();
  const wishes = useMemo(() => wishesOf(needs, given), [needs, given]);
  const sections = useMemo(() => access && sectionsOf(access, logins, takenBack), [access, logins, takenBack]);
  const refused = useMemo(() => (access ? refusedOf(access, logins) : []), [access, logins]);
  const now = useNow();

  if (!access || !sections) return error ? <Empty title={`Cannot show the access of ${project}`}>{messageOf(error)}</Empty> : <Waiting />;
  const { name } = access.project;
  const choose = async (row: AccessRow, state: AccessState) => {
    setAsked({ id: row.id, state });
    try {
      await change(access, row, state);
      if (row.login) setTakenBack((rows) => [...rows.filter(({ id }) => id !== row.id), { ...row, state, states: [state] }]);
    } catch (error) {
      // They have said no, and know it.
      if ((error as { status?: number }).status !== 403) host.do({ action: 'notify', kind: 'error', text: `Cannot change this: ${messageOf(error)}` });
    } finally {
      setAsked(undefined);
    }
  };
  const give = async (need: string) => {
    setAsking(need);
    try {
      const { state } = await ask(name, need);
      if (state === 'allowed') setGiven((given) => new Set(given).add(need));
    } catch (error) {
      if ((error as { status?: number }).status !== 403) host.do({ action: 'notify', kind: 'error', text: `Cannot give ${need} to ${name}: ${messageOf(error)}` });
    } finally {
      setAsking(undefined);
    }
  };
  const stops = (container: string) => <StopOther name={container} project={name} />;
  const isNever = access.lines.some(({ id, state }) => id === 'containers/docker' && state === 'never');

  return (
    <Page title={`${name} access`}>
      <div className={styles.access}>
        <div className={styles.heads} aria-hidden>
          <span className={styles.used}>Last used</span>
          {Object.values(STATES).map((label) => (
            <span key={label}>{label}</span>
          ))}
        </div>
        {sections.map(({ id, title, note, rows }) => (
          <section key={id} aria-label={title}>
            <h2>{title}</h2>
            {note && <p className={styles.note}>{note}</p>}
            {rows.map((row) => (
              <Line key={row.id} row={row} now={now} asked={asked?.id === row.id ? asked.state : undefined} isBusy={!!asked} onChoose={(state) => void choose(row, state)} onOpen={({ id }) => host.do({ action: 'open', view: 'logins', params: { find: id } })} />
            ))}
            {rows.length === 0 && (id !== 'files' || wishes.length === 0) && <p className={styles.note}>None</p>}
            {id === 'files' &&
              wishes.map(({ name, text, isGiven }) => (
                <p key={name} className={styles.note}>
                  <code>{name}</code> {text}{' '}
                  {!isGiven && (
                    <Button link aria-label={`Give ${name}…`} disabled={isAsking !== undefined} onClick={() => void give(name)}>
                      Give…
                    </Button>
                  )}
                </p>
              ))}
            {id === 'programs' && isNever && access.running.length > 0 && (
              <div className={styles.note} data-still>
                Still running:{' '}
                {access.running.map((container) => (
                  <div key={container} className={styles.running}>
                    {container} {stops(container)}
                  </div>
                ))}
              </div>
            )}
            {id === 'projects' &&
              access.leftovers.map(({ container, kind, what, project }) => (
                <div key={`${container} ${kind} ${what}`} className={styles.note}>
                  {container} still uses the {kind} {what}
                  {project && ` of ${project.name}`} {stops(container)}
                </div>
              ))}
          </section>
        ))}
        {refused.length > 0 && (
          <section aria-label="Refused">
            <h2>Refused</h2>
            {refused.map(({ id, what, reason, time, by }) => (
              <div key={id} className={styles.row}>
                <code title={what}>{what}</code>
                <span className={styles.covers}>{reason}</span>
                <Used time={time} now={now} by={byWhom(by)} />
              </div>
            ))}
          </section>
        )}
      </div>
    </Page>
  );
}

interface LineProps {
  row: AccessRow;
  now: number;
  /** What somebody has chosen, as long as it does not count yet. */
  asked: AccessState | undefined;
  isBusy: boolean;
  onChoose(state: AccessState): void;
  /** Shows a login, variable or file with those of all projects. */
  onOpen(login: NonNullable<AccessRow['login']>): void;
}

function Line({ row: { what, covers, used, state, states, after, login }, now, asked, isBusy, onChoose, onOpen }: LineProps) {
  const id = useId();
  return (
    <>
      <div className={styles.row} role="radiogroup" aria-labelledby={`${id}-what`} aria-describedby={`${id}-covers`}>
        <span id={`${id}-what`} className={styles.what} title={what}>
          {login ? (
            <Button link onClick={() => onOpen(login)}>
              {what}
            </Button>
          ) : (
            what
          )}
        </span>
        <span id={`${id}-covers`} className={styles.covers}>
          {covers}
        </span>
        {used ? <Used time={used.time} now={now} by={byWhom(used.by)} /> : <span className={styles.used} />}
        {(Object.keys(STATES) as AccessState[]).map((one) => (
          <span key={one} className={styles.state}>
            {(states.includes(one) || one === state) && (
              <label data-asked={asked === one || undefined}>
                <input type="radio" name={id} aria-label={STATES[one]} checked={state === one} disabled={isBusy} onChange={() => onChoose(one)} />
              </label>
            )}
          </span>
        ))}
      </div>
      {after && state !== 'always' && <p className={styles.note}>{after}</p>}
    </>
  );
}

function Used({ time, now, by }: { time: number; now: number; by: string }): ReactNode {
  const text = `${ago(Math.max(now - time, 0))}, ${by}`;
  return (
    <span className={styles.used} title={text}>
      {text}
    </span>
  );
}

function useAccess(project: string) {
  const { cauldron } = useEngine();
  const [access, setAccess] = useState<ProjectAccess>();
  const [logins, setLogins] = useState(NO_LOGINS);
  const [needs, setNeeds] = useState<readonly EnvironmentNeed[]>([]);
  const [error, setError] = useState<unknown>();

  const look = useCallback(
    (signal?: AbortSignal) =>
      Promise.all([cauldron.access.get(project, { signal }), cauldron.logins.list({ signal }), cauldron.environments.list({ signal })]).then(
        ([access, logins, environments]) => {
          setAccess(access);
          setLogins(logins);
          setNeeds(environments.find(({ name }) => name === access.project.name)?.needs ?? []);
          setError(undefined);
        },
        (error) => signal?.aborted || (setAccess(undefined), setError(error)),
      ),
    [cauldron, project],
  );
  useEffect(() => {
    const stopped = new AbortController();
    void look(stopped.signal);
    const clock = setInterval(() => document.hidden || void look(stopped.signal), AGAIN);
    return () => {
      clearInterval(clock);
      stopped.abort();
    };
  }, [look]);

  /** To allow more, the window of Cauldron asks first. Then this takes until somebody has answered. */
  const change = async ({ project }: ProjectAccess, { id, login }: AccessRow, state: AccessState) => {
    if (login) await cauldron.logins.forbid(login.id, project, { at: login.at });
    else setAccess(await cauldron.access.change(project.id, { id, state }));
    await look();
  };
  /** The window of Cauldron asks for it. */
  const ask = async (name: string, need: string) => {
    const answer = await cauldron.environments.ask(name, need);
    await look();
    return answer;
  };
  return { access, logins, needs, error, change, ask };
}
