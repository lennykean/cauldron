// Session and restart policy below the container list.

import type { ContainerDetails, ContainerSummary } from '@cauldron/api-client';
import { messageOf, nameOf } from '@cauldron/shared';
import { useHost } from '../../host/host.ts';
import { afterClosing, isNews, stayingOff, type Read } from '../../model/after-closing.ts';
import { browser } from '../../model/computer.ts';
import { useEngine, useRuns } from '../../model/engine.ts';
import { Button, IconButton } from '../../ui/button.tsx';
import { FootLine } from './foot-line.tsx';

interface ClosingLineProps {
  containers: readonly ContainerSummary[];
  details: ReadonlyMap<string, ContainerDetails>;
  /** What somebody has read and put away. */
  read: Read | undefined;
  onRead(read: Read): void;
}

export function ClosingLine({ containers, details, read, onRead }: ClosingLineProps) {
  const host = useHost();
  const { docker } = useEngine();
  const runs = useRuns();
  // A real Docker does not depend on the page.
  if (!runs?.isSupported || host.home === undefined || !containers.some(({ State }) => State === 'running')) return null;
  const off = stayingOff(containers, details, runs.comingBack);
  if (!isNews(read, off)) return null;
  const status = afterClosing(host.home, off, browser);
  // One with `--rm` cannot have a restart policy.
  const changeable = off.filter(({ Id }) => !details.get(Id)?.HostConfig.AutoRemove);
  const policy = `${changeable.map(nameOf).join(', ')} · Unless stopped`;
  const enableAutoRestart = () => {
    Promise.all(changeable.map(({ Id }) => docker.containers.update(Id, { RestartPolicy: { Name: 'unless-stopped' } }))).catch((error: unknown) =>
      host.do({ action: 'notify', kind: 'error', text: `Cannot enable auto-restart (${messageOf(error)})` }),
    );
  };
  return (
    <FootLine label="Container lifecycle" icon="info" {...status} wrapAction={changeable.length > 0}>
      {changeable.length > 0 && (
        <Button link tip={policy} aria-description={policy} onClick={enableAutoRestart}>
          Enable auto-restart
        </Button>
      )}
      <IconButton icon="close" small label="Dismiss" onClick={() => onRead(off.length > 0 ? 'exceptions' : 'usual')} />
    </FootLine>
  );
}
