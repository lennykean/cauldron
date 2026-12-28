import { Activity, useEffect, useState, useSyncExternalStore } from 'react';
import { CauldronClient, DockerClient, MessageConnection, messagePortChannel, type Connection } from '@cauldron/api-client';
import { connectToProxy, DockerStore, explain, nameOf, problems, stateOf } from '@cauldron/shared';
import { openEngine } from '../engine.ts';
import { attachExtensionLifecycleOverlay, isOverlayPhase, requestSuspend, type ExtensionLifecycleState } from '../lifecycle-client.ts';
import { EnvironmentBar } from './EnvironmentBar.tsx';
import { loadProxy, watchProxy } from '../proxy.ts';
import { Announcer } from './Announcer.tsx';
import { Containers } from './Containers.tsx';
import { Footer } from './Footer.tsx';
import { Icon, IconButton } from './Icon.tsx';
import { Logs } from './Logs.tsx';
import { Problem } from './Problem.tsx';
import { ProxyForm } from './ProxyForm.tsx';
import { RunForm } from './RunForm.tsx';

export function App() {
  /** The address of the development proxy, or null for the engine. Undefined until that is known. */
  const [proxy, setProxy] = useState<string | null>();

  useEffect(() => void loadProxy().then((address) => setProxy(address ?? null)), []);
  // It can also change in the editor.
  useEffect(() => watchProxy((address) => setProxy(address ?? null)), []);

  return (
    <Announcer>
      <h1 className="hidden">Cauldron</h1>
      {proxy === null && <WithEngine />}
      {proxy && <WithDocker address={proxy} />}
      <Footer />
    </Announcer>
  );
}

interface Session {
  cauldron?: CauldronClient;
  docker: DockerClient;
  store: DockerStore;
}

function sessionWith(connection: Connection, usesProxy = false): Session {
  const docker = new DockerClient(connection);
  const cauldron = usesProxy ? undefined : new CauldronClient(connection);
  return { docker, cauldron, store: new DockerStore(docker, ['container']) };
}

function WithEngine() {
  const [session, setSession] = useState<Session>();
  const [lifecycle, setLifecycle] = useState<ExtensionLifecycleState>();
  const [failure, setFailure] = useState<string>();
  /** Why there is no engine any more. */
  const [problem, setProblem] = useState<{ text: string; tryAgain: () => void }>();

  useEffect(() => {
    const dispose = attachExtensionLifecycleOverlay((state) => {
      setLifecycle(state);
      if (state.phase === 'problem') setProblem({ text: state.lastError ?? 'Engine stopped unexpectedly.', tryAgain: () => engine.startAgain() });
      else if (state.phase === 'running' || (state.phase === 'stopped' && state.explicitlyStopped)) setProblem(undefined);
      if (state.phase === 'suspended' || state.phase === 'suspending') setFailure(undefined);
    }, () => Array.from(document.querySelectorAll<HTMLElement>('main, footer')));
    let session: Session | undefined;
    const open = () => {
      session?.store.close();
      session = sessionWith(new MessageConnection(messagePortChannel(engine.connect())));
      setSession(session);
      setProblem(undefined);
    };
    const engine = openEngine({ onNewEngine: open, onProblem: (text) => setProblem({ text, tryAgain: () => engine.startAgain() }) });
    open();
    return () => {
      session?.store.close();
      dispose();
      engine.disconnect();
    };
  }, []);

  const suspended = isOverlayPhase(lifecycle?.phase) || lifecycle?.phase === 'restore-pending';
  const stopped = !!problem || lifecycle?.phase === 'problem' || lifecycle?.explicitlyStopped;
  const running = lifecycle?.phase === 'running';
  const warning = failure ?? lifecycle?.recoveryError ?? lifecycle?.checkpointError ?? lifecycle?.settingsError;
  const suspend = () => {
    setFailure(undefined);
    void requestSuspend().catch((error) => setFailure(error instanceof Error ? error.message : 'Checkpoint failed.'));
  };
  return (
    <>
      <EnvironmentBar
        suspended={suspended || !!lifecycle?.explicitlyStopped}
        glyph={lifecycle?.toolbarState ?? 'stopped'}
        label={suspended || lifecycle?.explicitlyStopped ? undefined : running ? 'Running' : stopped ? 'Stopped' : 'Starting…'}
        canSuspend={running && !problem}
        onSuspend={suspend}
      />
      <main>
        {running && warning && (
          <div role="alert" className="banner-alert">
            <Icon name="error" />
            <span>{warning}</span>
            {failure && (
              <>
                <button type="button" className="button secondary" onClick={suspend}>Retry</button>
                <IconButton icon="close" label="Dismiss" onClick={() => setFailure(undefined)} />
              </>
            )}
          </div>
        )}
        {problem ? (
          <Problem title="Engine" text={problem.text} isError>
            <button type="button" className="button" onClick={problem.tryAgain}>Try Again</button>
          </Problem>
        ) : session && <Panel {...session} />}
      </main>
    </>
  );
}

/** A real Docker, for work on the panel. */
function WithDocker({ address }: { address: string }) {
  const [session, setSession] = useState<Session>();
  useEffect(() => {
    const session = sessionWith(connectToProxy(address), true);
    setSession(session);
    return () => session.store.close();
  }, [address]);
  return (
    <>
      <EnvironmentBar glyph="running" label="Docker" />
      <main>{session && <Panel {...session} />}</main>
    </>
  );
}

function Panel({ docker, store, cauldron }: Session) {
  const usesProxy = !cauldron;
  const { status, error, containers, starts } = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const [logsOf, setLogsOf] = useState<string>();
  const shown = containers.find(({ Id }) => Id === logsOf);

  const connected = status === 'connected';
  let problem;
  if (status === 'failed') {
    const { name, detail } = explain(error, usesProxy);
    const { title, text, needsAddress } = problems[name];
    problem = (
      <Problem title={title} text={`${detail} ${text}`} isError={name !== 'starting'}>
        {needsAddress && <ProxyForm />}
      </Problem>
    );
  }
  if (status === 'connecting' && usesProxy) problem = <p className="section connecting">Connecting to Docker…</p>;
  return (
    <>
      {problem}
      {(!usesProxy || connected) && (
        <Activity mode={connected ? 'visible' : 'hidden'}>
          <RunForm docker={docker} />
        </Activity>
      )}
      {connected && <Containers docker={docker} store={store} containers={containers} cauldron={cauldron} logsOf={logsOf} onLogs={setLogsOf} />}
      {connected && shown && <Logs key={shown.Id} docker={docker} id={shown.Id} name={nameOf(shown)} state={stateOf(shown)} starts={starts.get(shown.Id) ?? 0} onClose={() => closeLogs(nameOf(shown), () => setLogsOf(undefined))} />}
    </>
  );
}

/** The focus goes back to the button that opened the logs. */
function closeLogs(name: string, close: () => void): void {
  document.querySelector<HTMLButtonElement>(`button[aria-label=${JSON.stringify(`Logs of ${name}`)}]`)?.focus();
  close();
}
