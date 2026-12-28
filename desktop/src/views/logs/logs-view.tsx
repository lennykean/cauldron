import type { ContainerSummary, DockerClient } from '@cauldron/api-client';
import { markOf, nameOf } from '@cauldron/shared';
import { useEffect, useMemo, useState } from 'react';
import { useHost } from '../../host/host.ts';
import { Cell } from '../../model/cell.ts';
import { useEngine, useLists } from '../../model/engine.ts';
import { JoinedLogs } from '../../model/joined-logs.ts';
import type { LogSource } from '../../model/logs.ts';
import { resolvePath, type LinePlace } from '../../model/places.ts';
import { isHelper } from '../../model/items.ts';
import { isIn, projectOf, serviceName } from '../../model/projects.ts';
import { Empty } from '../../ui/empty.tsx';
import { Waiting } from '../../ui/progress.tsx';
import { NoEngine } from '../no-engine.tsx';
import { FIRST, LogPanel, type LogLook } from './log-panel.tsx';

const FIRST_TIME: LogLook = { times: false, wrap: true };

/** What all containers of a project write, as `docker compose logs --follow` shows it. */
export function LogsView({ project, state }: { project: string; state: unknown }) {
  const host = useHost();
  const { docker } = useEngine();
  const { status, error, known } = useLists();
  const look = useMemo(() => new Cell({ ...FIRST_TIME, ...(state as Partial<LogLook> | undefined) }), []);
  useEffect(() => look.subscribe(() => host.remember(look.get())), [host, look]);
  useEffect(() => host.title(`${project}: Logs`), [host, project]);
  const sources = useSources(project);
  const [tail, setTail] = useState<number | undefined>(FIRST);
  const { logs, loaded } = useJoinedLogs(docker, sources, tail);

  const openFile = async ({ path, ...place }: LinePlace, source: LogSource | undefined) => {
    if (!source) return;
    const { Config } = await docker.containers.inspect(source.id);
    host.do({ action: 'files', container: source.id, path: resolvePath(Config.WorkingDir, path), ...place });
  };

  if (status === 'failed') return <NoEngine error={error} />;
  if (!known.has('container')) return <Waiting />;
  if (sources.length === 0) return <Empty title={`${project} has no containers`} />;
  return (
    <LogPanel
      key={tail ?? 'all'}
      logs={logs}
      loaded={loaded}
      look={look}
      sources={sources}
      onAll={tail === undefined ? undefined : () => setTail(undefined)}
      onLink={(address) => host.do({ action: 'browse', address })}
      onFile={(place, source) => void openFile(place, source).catch(() => host.do({ action: 'notify', kind: 'error', text: `${source!.name} was removed` }))}
    />
  );
}

/** All containers that this project has now. Each name keeps its color, also when another container takes it. */
function useSources(project: string): (LogSource & { runs: boolean })[] {
  const { containers } = useLists();
  const [names] = useState<string[]>([]);
  return useMemo(() => {
    // Its editor and terminals write nothing there. Two of its Compose projects can both have a `db`.
    const isShown = (container: ContainerSummary) => isIn(container, project) && !isHelper(container) && !markOf(container);
    const shortName = (container: ContainerSummary) => (projectOf(container) === project ? serviceName(container) : nameOf(container));
    const members = containers.filter(isShown).sort((a, b) => shortName(a).localeCompare(shortName(b), 'en', { numeric: true }));
    return members.map((container) => {
      const name = shortName(container);
      if (!names.includes(name)) names.push(name);
      return { id: container.Id, name, index: names.indexOf(name), runs: container.State === 'running' };
    });
  }, [containers, project, names]);
}

function useJoinedLogs(docker: DockerClient, sources: (LogSource & { runs: boolean })[], tail: number | undefined): { logs: JoinedLogs; loaded: boolean } {
  const [loaded, setLoaded] = useState(false);
  const { logs, stopped } = useMemo(() => {
    const stopped = new AbortController();
    return { logs: new JoinedLogs(docker, tail, stopped.signal), stopped };
  }, [docker, tail]);
  useEffect(() => () => stopped.abort(), [stopped]);
  useEffect(() => {
    if (sources.length > 0) void logs.follow(sources).then(() => setLoaded(true));
  }, [logs, sources]);
  return { logs, loaded };
}
