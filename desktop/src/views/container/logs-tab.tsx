import type { ContainerDetails } from '@cauldron/api-client';
import { useState } from 'react';
import { useHost } from '../../host/host.ts';
import type { Cell } from '../../model/cell.ts';
import { useEngine } from '../../model/engine.ts';
import { resolvePath } from '../../model/places.ts';
import { useLogs } from '../../model/use-logs.ts';
import { FIRST, LogPanel, type LogLook } from '../logs/log-panel.tsx';

interface LogsTabProps {
  details: ContainerDetails;
  /** How often it has started. It also changes when the whole machine goes back to an earlier moment. */
  starts: number;
  look: Cell<LogLook>;
  onLink(address: string): void;
}

export function LogsTab({ details, starts, look, onLink }: LogsTabProps) {
  const host = useHost();
  const { docker } = useEngine();
  const [all, setAll] = useState(false);
  const { logs, loaded } = useLogs(docker, details, starts, all ? undefined : FIRST);
  return (
    <LogPanel
      logs={logs}
      loaded={loaded}
      look={look}
      onAll={all ? undefined : () => setAll(true)}
      onLink={onLink}
      onFile={({ path, ...place }) => host.do({ action: 'files', container: details.Id, path: resolvePath(details.Config.WorkingDir, path), ...place })}
    />
  );
}
