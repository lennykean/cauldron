import type { ContainerDetails, DockerClient } from '@cauldron/api-client';
import { useEffect, useMemo, useState } from 'react';
import { followLogs, LogLines, markStates } from './logs.ts';

/** A container that says nothing does not end its stream either. After this time, there is nothing yet. */
const SILENT = 400;

/** What one container writes. `tail` is how many of the old lines it begins with, or all of them. */
export function useLogs(docker: DockerClient, details: ContainerDetails, starts: number, tail: number | undefined): { logs: LogLines; loaded: boolean } {
  const { Id, State } = details;
  const logs = useMemo(() => new LogLines(), [Id, tail]);
  const [loaded, setLoaded] = useState(false);
  // Every start needs a new stream, because the last one has ended with the container.
  useEffect(() => {
    const stopped = new AbortController();
    const timer = setTimeout(() => setLoaded(true), SILENT);
    followLogs(docker, Id, logs, tail, stopped.signal).then(
      () => setLoaded(true),
      () => {
        // The container is gone, or the connection. The view around this says so.
      },
    );
    return () => {
      clearTimeout(timer);
      stopped.abort();
    };
  }, [docker, Id, logs, tail, State.StartedAt, starts]);
  useEffect(() => markStates(logs, details), [logs, details]);
  return { logs, loaded };
}
