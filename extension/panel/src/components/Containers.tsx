import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { CauldronClient, ContainerSummary, DockerClient } from '@cauldron/api-client';
import { aroundOf, attachList, imageOf, insideOf, losesSomething, messageOf, nameOf, portText, portUrl, stateOf, type DockerStore, type Ending } from '@cauldron/shared';
import { askForUnsaved } from '../../../container-tools/unsaved.ts';
import { useAnnounce } from './Announcer.tsx';
import { EndingDialog } from './EndingDialog.tsx';
import { Icon, IconButton } from './Icon.tsx';

interface Props {
  docker: DockerClient;
  store: DockerStore;
  containers: ContainerSummary[];
  cauldron?: CauldronClient;
  /** The container whose logs are open. */
  logsOf: string | undefined;
  onLogs: (id: string | undefined) => void;
}

export function Containers({ containers, ...props }: Props) {
  const heading = useRef<HTMLHeadingElement>(null);
  return (
    <section className="section containers" aria-labelledby="containers">
      <h2 id="containers" ref={heading} tabIndex={-1}>
        Containers <span className="count">{containers.length}</span>
      </h2>
      {containers.length === 0 ? (
        <p className="empty">No containers are running</p>
      ) : (
        <ul ref={attachList}>
          {containers.map((container) => (
            <Row key={container.Id} container={container} onLastRowGone={() => heading.current?.focus()} {...props} />
          ))}
        </ul>
      )}
    </section>
  );
}

type Question = Ending & { act: 'stop' | 'remove'; force: boolean };
const ACTIONS = {
  start: { doing: 'starting', done: 'has started' },
  stop: { doing: 'stopping', done: 'has stopped' },
  remove: { doing: 'removing', done: 'was removed' },
};

const STOPPABLE = ['running', 'paused', 'restarting'];

function Row({ container, docker, store, cauldron, logsOf, onLogs, onLastRowGone }: Omit<Props, 'containers'> & { container: ContainerSummary; onLastRowGone: () => void }) {
  const { Id } = container;
  const ports = container.Ports ?? [];
  const name = nameOf(container);
  const canStop = STOPPABLE.includes(container.State);
  const starts = store.getSnapshot().starts.get(Id);
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [question, setQuestion] = useState<Question>();
  const row = useRef<HTMLLIElement>(null);
  const nameId = useId();
  const announce = useAnnounce();
  useFocusAfter(row, onLastRowGone);

  // A restart may leave the state and ID unchanged.
  useLayoutEffect(() => setQuestion(undefined), [container.State, starts]);

  const checkRun = () => {
    const now = store.getSnapshot();
    if (starts !== now.starts.get(Id) || container.State !== now.containers.find((item) => item.Id === Id)?.State) {
      throw new Error('Container state changed.');
    }
  };

  const act = async (verb: keyof typeof ACTIONS, confirmed?: Question) => {
    if (busy) return;
    const { doing, done } = ACTIONS[verb];
    setError(undefined);
    try {
      if (verb !== 'start' && !confirmed) {
        setBusy('Checking…');
        const around = aroundOf(container);
        const [inside, unsaved] = await Promise.all([canStop ? insideOf({ docker, cauldron }, [Id]) : [], askForUnsaved(around.place)]);
        if (!row.current) return;
        checkRun();
        const ending: Question = { act: verb, force: canStop, ...around, inside, unsaved };
        if (losesSomething(ending)) return setQuestion(ending);
      }
      setQuestion(undefined);
      if (confirmed) checkRun();
      setBusy(doing);
      if (verb === 'remove') await docker.containers.remove(Id, { force: confirmed?.force ?? false });
      else await docker.containers[verb](Id);
      announce(`${name} ${done}`);
      // So that the old state does not show up again for a moment.
      await store.refresh('container');
    } catch (error) {
      setError(`Cannot ${verb} ${name}: ${messageOf(error)}`);
    } finally {
      setBusy(undefined);
    }
  };

  return (
    <li ref={row} data-row={Id} aria-labelledby={nameId}>
      <Icon name={canStop ? 'running' : 'notRunning'} className={canStop ? 'running' : 'not-running'} />
      <div className="details">
        <h3 id={nameId}>{name}</h3>
        <dl>
          <dt>Image</dt>
          <dd className="image">{imageOf(container)}</dd>
          <dt>State</dt>
          <dd>{busy ?? stateOf(container)}</dd>
          {ports.length > 0 && <dt>Ports</dt>}
          {ports.length > 0 && (
            <dd className="ports">
              {ports.map((port) => {
                const text = portText(port);
                const url = !cauldron && portUrl(port);
                return url ? <a key={text} href={url} target="_blank" rel="noreferrer">{text}</a> : <span key={text}>{text}</span>;
              })}
            </dd>
          )}
        </dl>
        {error && (
          <p role="alert" className="message error">
            <Icon name="error" />
            {error}
          </p>
        )}
      </div>
      <div className="actions">
        <IconButton icon="logs" label={`Logs of ${name}`} aria-expanded={logsOf === Id} onClick={() => onLogs(logsOf === Id ? undefined : Id)} />
        {canStop ? (
          <IconButton key="toggle" icon="stop" label={`Stop ${name}`} aria-disabled={!!busy} onClick={() => act('stop')} />
        ) : (
          <IconButton key="toggle" icon="start" label={`Start ${name}`} aria-disabled={!!busy} onClick={() => act('start')} />
        )}
        <IconButton icon="remove" label={`Remove ${name}`} aria-disabled={!!busy} onClick={() => act('remove')} />
      </div>
      {question && <EndingDialog ending={question} onConfirm={() => act(question.act, question)} onCancel={() => setQuestion(undefined)} />}
    </li>
  );
}

/** When a row with the focus disappears, the focus moves to a neighbour instead of getting lost. */
function useFocusAfter(row: React.RefObject<HTMLLIElement | null>, otherwise: () => void) {
  const fallback = useRef(otherwise);
  useEffect(() => void (fallback.current = otherwise));
  useLayoutEffect(() => {
    const element = row.current!;
    return () => {
      if (!element.contains(document.activeElement)) return;
      const neighbour = element.nextElementSibling ?? element.previousElementSibling;
      if (neighbour instanceof HTMLElement) neighbour.focus();
      else fallback.current();
    };
  }, [row]);
}
